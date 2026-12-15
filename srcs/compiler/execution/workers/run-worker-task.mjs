import { createWorkerObservation } from "../../../platform/worker-observation.mjs";
import { Worker } from "node:worker_threads";

/** A one-shot result is complete only after worker exit, including cancellation.
 * Data before a later failure is not a success receipt. All callers that launch
 * a batch must settle the entire batch before releasing its files or buffers.
 */
export function runWorkerTask(
  file,
  workerData,
  { signal, transferList = [], observe = false, execArgv, env } = {},
) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const progress = observe ? createWorkerObservation() : null;
    const worker = new Worker(file, {
      workerData: progress ? { ...workerData, observation: progress.data } : workerData,
      ...(execArgv === undefined ? {} : { execArgv: [...execArgv] }),
      ...(env === undefined ? {} : { env: { ...env } }),
      transferList: [...transferList, ...(progress ? [progress.transfer] : [])],
    });
    let value,
      received = false,
      failure;
    const stop = (error) => {
      failure ??= error;
      void worker.terminate().catch((error) => {
        failure ??= error;
      });
    };
    const abort = () => stop(signal.reason ?? new DOMException("worker task aborted", "AbortError"));
    signal?.addEventListener("abort", abort, { once: true });
    worker.on("message", (message) => {
      progress?.final(message?.observationFinal);
      if (received) stop(Error("worker returned multiple results"));
      else {
        received = true;
        if (observe && message && typeof message === "object" && Object.hasOwn(message, "observationFinal")) {
          const { observationFinal, ...result } = message;
          value = result;
        } else value = message;
      }
    });
    worker.once("messageerror", stop);
    worker.once("error", (error) => {
      failure ??= error;
    });
    worker.once("exit", (code) => {
      progress?.close();
      signal?.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else if (code !== 0 || !received) reject(Error(`worker exited ${code} without a successful result`));
      else resolve(value);
    });
  });
}
