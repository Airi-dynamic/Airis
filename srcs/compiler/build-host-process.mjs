import { withProgressSink } from "../platform/task-progress.mjs";
import { reportCompilerFailure } from "./execution/diagnostics.mjs";
import { serializeTransportError } from "./execution/workers/transport-error.mjs";
import { configurePublicationTransport } from "./publication/local-publication-pipeline.mjs";
/** Private IPC host. Module lifetime is one declared runtime/configuration epoch. */
const entry = new URL(process.argv[2]);
if (entry.protocol !== "file:") throw Error("compiler host entry must be local");
const compiler = import(entry.href);
let publicationSequence = 0;
const publicationRequests = new Map();
configurePublicationTransport(
  (operation, payload) =>
    new Promise((resolve, reject) => {
      if (!active || !process.connected) return reject(Error("publication host has no active command"));
      const requestId = ++publicationSequence;
      publicationRequests.set(requestId, { resolve, reject });
      process.send({ type: "publication", id: active.id, requestId, operation, payload }, (error) => {
        if (error) {
          publicationRequests.delete(requestId);
          reject(error);
        }
      });
    }),
);
let active = null,
  closing = false,
  finishing;
const finish = () => {
  if (closing && !active && !finishing)
    finishing = (async () => {
      try {
        const module = await compiler;
        await module.closeCompiler?.();
      } catch (error) {
        await reportCompilerFailure(error, { stage: "cleanup" });
        process.exitCode = 1;
      } finally {
        if (process.connected) process.disconnect();
      }
    })();
};
process.on("message", async (message) => {
  if (message?.type === "publication-result") {
    const pending = publicationRequests.get(message.requestId);
    if (!pending) return;
    publicationRequests.delete(message.requestId);
    if (message.error) pending.reject(Object.assign(Error(message.error.message), message.error));
    else pending.resolve(message.value);
    return;
  }
  if (message?.type === "abort" && active?.id === message.id) {
    active.controller.abort(new DOMException("compiler generation superseded", "AbortError"));
    return;
  }
  if (message?.type === "close") {
    closing = true;
    active?.controller.abort(new DOMException("compiler host closed", "AbortError"));
    finish();
    return;
  }
  if (message?.type !== "build" || closing || active) throw Error("invalid compiler host dispatch");
  const current = { id: message.id, controller: new AbortController() };
  active = current;
  try {
    const usageBefore = process.resourceUsage();
    const { buildProject, configureFrozenCommand } = await compiler;
    const { frozenCommand, ...request } = message.request;
    if (frozenCommand) {
      if (!configureFrozenCommand) throw Error("compiler does not accept frozen command generations");
      configureFrozenCommand(frozenCommand);
    }
    current.controller.signal.throwIfAborted();
    const result = await withProgressSink(
      (event) => {
        if (process.connected) process.send({ type: "progress", id: current.id, event });
      },
      message.progressParent,
      () => buildProject({ ...request, signal: current.controller.signal }),
    );
    // A committed receipt's output map (about 10^5 entries for the site) is
    // immutable. Serializing it again for a parent that already holds it cost
    // more than a whole no-op build's validation.
    // A new receipt goes as a delta from the one the parent holds.
    const { outputsDelta, ...complete } = result;
    const usageAfter = process.resourceUsage();
    complete.nodeResourceUsage = Object.fromEntries(
      Object.entries(usageAfter).map(([key, value]) => [
        key,
        key === "maxRSS" ? value : value - usageBefore[key],
      ]),
    );
    complete.nodeResourceUsageScope = "request delta; maxRSS is process lifetime high-water KiB";
    const reply =
      result.receipt && result.receipt === message.outputsReceipt
        ? { ...complete, outputs: undefined, outputsOmitted: true }
        : result.receipt && outputsDelta && outputsDelta.from === message.outputsReceipt
          ? { ...complete, outputs: undefined, outputsDelta }
          : complete;
    if (process.connected) process.send({ type: "result", id: current.id, result: reply });
  } catch (error) {
    if (process.connected)
      process.send({
        type: "result",
        id: current.id,
        error: serializeTransportError(error),
      });
  } finally {
    active = null;
    finish();
  }
});
process.on("disconnect", () => {
  closing = true;
  for (const pending of publicationRequests.values())
    pending.reject(Error("publication coordinator disconnected"));
  publicationRequests.clear();
  active?.controller.abort(new DOMException("compiler host disconnected", "AbortError"));
  finish();
});
// Surface a failed import through the request response rather than an unrelated
// unhandled rejection before the first IPC message arrives.
compiler.catch(() => {});
