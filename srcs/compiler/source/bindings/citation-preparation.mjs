import { currentTaskResources } from "../../execution/resources/task-resources.mjs";
import { Worker } from "node:worker_threads";
import { deserializeError } from "../../execution/diagnostics.mjs";
/** Independent frozen-source resolution starts before synchronous Markdown
 * parsing. The producer owns the worker until success/failure is drained. */
export function startCitationPreparation(sourceChunks, symbols, sourcePath) {
  // Keep scanning in the worker, overlapping synchronous Markdown work. Moving
  // it to the caller shrinks transfer bytes but extends the render critical path.
  const task = { kind: "citations", ordinal: 0, sourceChunks, symbols, sourcePath };
  const resources = currentTaskResources();
  if (resources) return resources.spawn(task);
  const worker = new Worker(new URL("../../article/blocks/block-render-worker.mjs", import.meta.url));
  let settled = false,
    closing = false;
  const result = new Promise((resolve, reject) => {
    const fail = (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    worker.on("error", fail);
    worker.on("exit", (code) => {
      if (!settled) fail(Error("citation preparation worker exited " + code));
    });
    worker.once("message", (message) => {
      if (message.ordinal !== 0) return fail(Error("citation result identity mismatch"));
      if (message.error) return fail(deserializeError(message.error));
      settled = true;
      resolve(message.value);
    });
    worker.postMessage(task);
  });
  void result.catch(() => {});
  return {
    result,
    async close() {
      if (closing) return;
      closing = true;
      await worker.terminate();
      await result.catch(() => {});
    },
  };
}
