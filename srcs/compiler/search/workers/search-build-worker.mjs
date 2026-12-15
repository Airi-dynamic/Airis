import "../../storage/store.mjs";
import { withWorkerObservation, workerObservationFinal } from "../../../platform/worker-observation.mjs";
import { withTask } from "../../../platform/task-progress.mjs";
import { composeOutputManifests } from "../../output/output-manifest.mjs";
import { parentPort, workerData } from "node:worker_threads";
import { serializeError, deserializeError } from "../../execution/diagnostics.mjs";
import { buildSearchWithOverlays } from "../index/search-overlay.mjs";
process.env.AIRI_COMPILER_RESOURCES = JSON.stringify(workerData.plan);
let current,
  nextRecovery = 0;
const recoveries = new Map();
parentPort.on("message", async (message) => {
  if (
    message.type === "recover-result" ||
    message.type === "lease-result" ||
    message.type === "versions-result"
  ) {
    const pending = recoveries.get(message.request);
    if (!pending || message.ticket !== current?.ticket) return;
    recoveries.delete(message.request);
    if (message.error) pending.reject(deserializeError(message.error));
    else pending.resolve(message.value);
    return;
  }
  if (message.type === "cancel") {
    if (message.ticket === current?.ticket) current.control.abort(deserializeError(message.error));
    return;
  }
  if (message.type !== "build" || current) throw Error("invalid search worker admission");
  const control = new AbortController(),
    ticket = message.ticket;
  current = { ticket, control };
  try {
    const value = await withWorkerObservation(message.observation, () =>
      withTask(
        {
          action: "生成集合索引",
          object: message.input.collection ?? message.input.indexFile ?? "集合搜索",
          capability: "aggregate",
        },
        async (_observation) => {
          const previous = message.input.previous;
          if (previous) {
            previous.outputs = composeOutputManifests(...previous.outputParts);
            delete previous.outputParts;
          }
          let leaseWaitMs = 0,
            leaseChanges = 0;
          const changeCpu = message.manageCpu
            ? async (cpu) => {
                control.signal.throwIfAborted();
                const started = performance.now(),
                  request = nextRecovery++,
                  pending = Promise.withResolvers();
                recoveries.set(request, pending);
                parentPort.postMessage({ type: "lease", ticket, request, cpu });
                await pending.promise;
                leaseWaitMs += performance.now() - started;
                leaseChanges++;
              }
            : undefined;
          // A previous receipt does not imply posting work: an unchanged/full
          // release can reuse its body and needs only its publication compressor.
          // The kernel reserves a whole-task lease only for actual overlay work.
          const value = await buildSearchWithOverlays({
            ...message.input,
            signal: control.signal,
            onPhase: changeCpu,
            resolveVersions: message.manageVersions
              ? () => {
                  control.signal.throwIfAborted();
                  const request = nextRecovery++,
                    pending = Promise.withResolvers();
                  recoveries.set(request, pending);
                  parentPort.postMessage({ type: "versions", ticket, request });
                  return pending.promise;
                }
              : undefined,
            recoverProjection: (reference) => {
              const request = nextRecovery++,
                pending = Promise.withResolvers();
              recoveries.set(request, pending);
              parentPort.postMessage({ type: "recover", ticket, request, reference });
              return pending.promise;
            },
          });
          if (changeCpu)
            Object.assign(value.counts, { searchLeaseWaitMs: leaseWaitMs, searchLeaseChanges: leaseChanges });
          return value;
        },
      ),
    );
    parentPort.postMessage({
      type: "result",
      ticket,
      value,
      observationFinal: workerObservationFinal(message.observation),
    });
  } catch (error) {
    parentPort.postMessage({
      type: "result",
      ticket,
      error: serializeError(error),
      observationFinal: workerObservationFinal(message.observation),
    });
  } finally {
    current = null;
  }
});
