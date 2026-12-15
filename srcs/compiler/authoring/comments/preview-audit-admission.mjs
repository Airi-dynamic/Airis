/** Lifetime adapter for the compiler's existing deferred quality queue. */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { retainLiveAuditRuntime } from "./preview-audit-runtime.mjs";
import { pinPendingCommandInputs } from "../../command/inputs/command-pending-input-pins.mjs";
import { acquireHostMemory } from "../../execution/resources/host-memory-budget.mjs";

export function previewAuditAdmission({
  origin,
  scope,
  environment = process.env,
  pin = pinPendingCommandInputs,
  admit = acquireHostMemory,
  liveRuntime,
  retainRuntime = retainLiveAuditRuntime,
} = {}) {
  // Capture once. A resident host may accept another generation while this
  // queue still owns the previous generation's strings and source repositories.
  environment = { ...environment };
  const snapshot = environment.AIRI_COMMAND_INPUT_SNAPSHOT;
  const manifestPath = environment.AIRI_COMMAND_INPUT_MANIFEST;
  const frozen = Boolean(snapshot && manifestPath);
  let owned,
    users = 0;
  const runtimeMetrics = {};
  const retainInput = async ({ signal } = {}) => {
    signal?.throwIfAborted();
    users++;
    owned ??= frozen
      ? pin({
          root: origin,
          directory: path.dirname(path.dirname(manifestPath)),
          capture: { identity: snapshot, manifestPath },
        })
      : retainRuntime({ ...liveRuntime, root: origin, signal, metrics: runtimeMetrics });
    let lease;
    try {
      lease = await owned;
      signal?.throwIfAborted();
    } catch (error) {
      if (!--users) {
        const pending = owned;
        owned = undefined;
        await (await pending.catch(() => null))?.release?.();
      }
      throw error;
    }
    if (lease?.status === "pending") {
      if (!--users) owned = undefined;
      return lease;
    }
    let released = false;
    return {
      ...lease,
      release: async () => {
        if (released) return;
        released = true;
        if (!--users) {
          const pending = owned;
          owned = undefined;
          await (await pending).release();
        }
      },
    };
  };
  return {
    frozen,
    deferred: {
      maxPending: 128,
      maxBytes: 64 * 2 ** 20,
      executionDeferred: !frozen,
      runtimeMetrics,
      async retain(input) {
        if (!frozen) throw Error("background source audit requires a frozen command input");
        return retainInput(input);
      },
      async retainExecution(input) {
        const lease = await retainInput(input);
        if (lease?.status === "pending") return lease;
        const capture = lease.capture ?? { identity: snapshot, manifestPath };
        const env = {
          ...environment,
          AIRI_COMMAND_INPUT_ROOT: lease.root,
          AIRI_COMMAND_INPUT_SNAPSHOT: capture.identity,
          AIRI_COMMAND_INPUT_MANIFEST: capture.manifestPath,
          AIRI_COMMAND_ORIGIN: origin,
        };
        for (const name of ["AIRI_COMPILER_SOURCE_ROOT", "AIRI_COMPILER_SYMBOL_ROOT"]) delete env[name];
        return {
          worker: pathToFileURL(
            path.join(
              lease.root,
              "srcs/compiler",
              input.key?.startsWith("author-")
                ? "authoring/comments/authored-code-worker.mjs"
                : "source-document-worker.mjs",
            ),
          ),
          options: {
            env,
            execArgv: [
              "--preserve-symlinks",
              "--preserve-symlinks-main",
              "--import",
              path.join(lease.root, "srcs/compiler/frozen-package-imports.mjs"),
            ],
          },
          release: lease.release,
        };
      },
      async admit(bytes, { signal }) {
        signal?.throwIfAborted();
        const lease = await admit({
          requestedBytes: bytes,
          minimumBytes: bytes,
          purpose: "preview-quality",
          scope,
        });
        if (signal?.aborted) {
          await lease.release();
          signal.throwIfAborted();
        }
        return () => lease.release();
      },
    },
  };
}
