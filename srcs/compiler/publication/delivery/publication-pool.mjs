import { batchObservation } from "../../../platform/task-adapters.mjs";
import { deserializeError } from "../../execution/diagnostics.mjs";
import { Worker } from "node:worker_threads";
const MiB = 2 ** 20;
/** A small fixed-buffer writer heap; rendered documents are not loaded here. */
export const publicationWorkerBytes = 64 * MiB;
export function publicationWorkerCount(plan, items, requested = plan.io ?? plan.workers) {
  if (!Number.isSafeInteger(requested) || requested < 0) throw Error("invalid publication worker count");
  if (items < 512 || requested === 0) return 0;
  const capacity = Math.min(
    plan.workers - 1,
    plan.io ?? plan.workers,
    Math.floor((plan.memoryBytes - 128 * MiB) / publicationWorkerBytes),
  );
  return Math.max(0, Math.min(requested, capacity, Math.ceil(items / 128)));
}

/** Each admitted batch drains before rollback. Cancellation and worker failure
 * stop all further admission, including not-yet-started files inside a batch. */
export class PublicationPool {
  constructor({ workers, signal, workerURL = new URL("./publication-worker.mjs", import.meta.url) }) {
    if (!Number.isSafeInteger(workers) || workers < 1) throw Error("invalid publication workers");
    signal?.throwIfAborted();
    this.signal = signal;
    this.cancelled = new Int32Array(new SharedArrayBuffer(4));
    this.failure = null;
    this.closed = false;
    this.busy = false;
    this.sequence = 0;
    this.onAbort = () => this.fail(signal.reason ?? Error("publication cancelled"));
    signal?.addEventListener("abort", this.onAbort, { once: true });
    this.lanes = [];
    try {
      for (let i = 0; i < workers; i++) {
        const worker = new Worker(workerURL, {
          workerData: { cancelled: this.cancelled.buffer },
        });
        const lane = { worker, pending: null };
        this.lanes.push(lane);
        worker.on("message", (message) => {
          const pending = lane.pending;
          if (!pending || message.id !== pending.id) {
            const error = Error("unexpected publication worker response");
            this.fail(error);
            lane.pending = null;
            pending?.reject(error);
            return;
          }
          lane.pending = null;
          if (message.error) {
            const error = deserializeError(message.error);
            this.fail(error);
            pending.reject(error);
          } else {
            pending.resolve({
              completed: message.completed,
              observations: message.observations,
            });
          }
        });
        const failed = (error) => {
          this.fail(error);
          lane.pending?.reject(error);
          lane.pending = null;
        };
        worker.on("error", failed);
        worker.on("exit", (code) => {
          if (!this.closed) failed(Error("publication worker exited: " + code));
        });
      }
    } catch (error) {
      this.fail(error);
      this.signal?.removeEventListener("abort", this.onAbort);
      // No task was submitted during construction.
      for (const { worker } of this.lanes) worker.terminate();
      throw error;
    }
  }
  fail(error) {
    // A sibling may observe the shared cancellation flag and report before
    // the worker that found corrupt bytes. Drain all replies and retain the
    // actual failure, not whichever cancellation message won the race.
    if (
      !this.failure ||
      (this.failure.code === "PUBLICATION_CANCELLED" &&
        error.code !== "PUBLICATION_CANCELLED" &&
        !this.signal?.aborted)
    )
      this.failure = error;
    Atomics.store(this.cancelled, 0, 1);
  }
  send(lane, rows, operation) {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      lane.pending = { id, resolve, reject };
      try {
        lane.worker.postMessage({ id, rows, operation });
      } catch (error) {
        lane.pending = null;
        this.fail(error);
        reject(error);
      }
    });
  }
  async run(rows, onWritten = () => {}, { operation = "publish" } = {}) {
    if (this.closed || this.busy) throw Error("publication pool requires serial ownership");
    if (this.failure) throw this.failure;
    this.busy = true;
    const probe = batchObservation(rows.length, {
      action:
        operation === "inspect"
          ? "检查事务目标"
          : operation === "observe"
            ? "采集提交产物身份"
            : "复制并核验提交产物",
      unit: "产物",
      name: (row) => row.relative,
    });
    let next = 0;
    let completed = 0;
    this.draining = Promise.all(
      this.lanes.map(async (lane) => {
        while (!this.failure && next < rows.length) {
          const at = next;
          next = Math.min(next + 128, rows.length);
          const batch = rows.slice(at, next);
          try {
            const { completed: count, observations } = await this.send(lane, batch, operation);
            if (
              count !== batch.length ||
              ((operation !== "publish" || batch.some((row) => row.observe)) &&
                observations?.length !== count)
            )
              throw Error("invalid publication completion");
            for (let i = 0; i < batch.length; i++) {
              if (this.failure) throw this.failure;
              const finish = probe?.enter(batch[i], at + i);
              completed++;
              try {
                const result = onWritten(batch[i], at + i, observations?.[i]);
                if (result?.then) await result;
                finish?.();
              } catch (error) {
                finish?.(error);
                throw error;
              }
            }
          } catch (error) {
            this.fail(error);
          }
        }
      }),
    );
    try {
      await this.draining;
      if (this.failure) throw this.failure;
      this.signal?.throwIfAborted();
      return completed;
    } finally {
      probe?.end(this.failure);
      this.busy = false;
    }
  }
  async close() {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      await this.draining;
      this.closed = true;
      this.signal?.removeEventListener("abort", this.onAbort);
      await Promise.all(this.lanes.map(({ worker }) => worker.terminate()));
    })();
    return this.closing;
  }
}
