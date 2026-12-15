/** Parent-owned cold record workers. The caller reserves every isolate and
 * bounded slice in its existing graph lease before constructing this pool. */
import { Worker } from "node:worker_threads";
import { serializeError, deserializeError } from "../../execution/diagnostics.mjs";
import { navigationRecordWorkerURL } from "./navigation-record-worker.mjs";
import { admitSemanticWrite, recordSemanticObject } from "../../storage/storage-observation.mjs";
import path from "node:path";
import { NAVIGATION_RECORD_MAX_WIRE_BYTES } from "../../../src/shared/navigation/navigation-record-codec.mjs";
export const NAVIGATION_RECORD_WORKER_BYTES = 320 * 2 ** 20;
export const NAVIGATION_RECORD_BATCH_BYTES = 8 * 2 ** 20;
export const NAVIGATION_RECORD_BATCH_MEMBERS = 2048;
export class NavigationRecordWorkers {
  constructor({ source, store, workers, runCpu, signal, onClosed }) {
    this.source = source;
    this.store = store;
    this.workers = workers;
    this.runCpu = runCpu;
    this.signal = signal;
    this.lanes = [];
    this.active = new Set();
    this.reads = new Set();
    this.sequence = 0;
    this.failure = null;
    this.running = 0;
    this.onClosed = onClosed;
    this.closing = null;
    this.work = {
      recordWorkersStarted: 0,
      recordWorkerBatches: 0,
      recordWorkerPeakActive: 0,
      recordWorkerPeakPending: 0,
      recordWorkerRanks: 0,
    };
    this.abort = () => this.fail(signal.reason ?? new DOMException("navigation cancelled", "AbortError"));
    signal?.throwIfAborted();
    signal?.addEventListener("abort", this.abort, { once: true });
  }
  fail(error) {
    this.failure ??= error;
    for (const lane of this.lanes)
      if (!lane.exited) lane.worker.postMessage({ type: "cancel", error: serializeError(this.failure) });
  }
  lane() {
    let lane = this.lanes.find((row) => !row.busy && !row.exited);
    if (lane) {
      lane.busy = true;
      return lane;
    }
    if (this.lanes.length >= this.workers) throw Error("navigation record worker capacity exceeded");
    const worker = new Worker(navigationRecordWorkerURL, {
      workerData: { kind: "navigation-record", capture: this.source.capture, target: this.store.root },
      // The 320 MiB reservation models one bounded slice, temporary packs and
      // the observed isolate/native working set. SAB storage is parent-owned.
      // Process-wide V8 flags can override these requested limits; they are
      // startup hints, not a hard heap or RSS bound for this reservation.
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 16,
        codeRangeSizeMb: 16,
        stackSizeMb: 4,
      },
    });
    lane = {
      worker,
      busy: true,
      ready: Promise.withResolvers(),
      exit: Promise.withResolvers(),
      pending: null,
      exited: false,
    };
    worker.on("message", (message) => {
      if (message.type === "ready") lane.ready.resolve();
      else if (message.type === "source" || message.type === "admit") {
        const job = Promise.resolve()
          .then(() => {
            if (message.type === "source") return this.source.getAuthenticated(message.hash);
            if (
              this.store.file(path.basename(message.file)) !== message.file ||
              !Number.isSafeInteger(message.bytes) ||
              message.bytes < 1 ||
              message.bytes > NAVIGATION_RECORD_MAX_WIRE_BYTES
            )
              throw Error("invalid navigation record write admission");
            return admitSemanticWrite(message.file, message.bytes);
          })
          .then(
            (bytes) => {
              if (message.type === "source" && !bytes)
                throw Error("Missing/corrupt navigation record source: " + message.hash);
              if (!lane.exited) worker.postMessage({ type: "source", id: message.id, bytes });
            },
            (error) => {
              throw error;
            },
          )
          .catch((error) => {
            this.fail(error);
            if (!lane.exited)
              worker.postMessage({ type: "source", id: message.id, error: serializeError(error) });
          })
          .finally(() => this.reads.delete(job));
        this.reads.add(job);
      } else if (message.type === "result") {
        if (!lane.pending) {
          this.fail(Error("unexpected navigation record result"));
          return;
        }
        if (message.error) lane.pending.reject(deserializeError(message.error));
        else lane.pending.resolve(message.result);
        lane.pending = null;
      }
    });
    worker.on("error", (error) => {
      lane.failure = error;
      lane.ready.reject(error);
      lane.pending?.reject(error);
      lane.pending = null;
      this.fail(error);
      // A fatal isolate error still owns its CPU window until real exit.
      lane.stop = worker.terminate();
      lane.stop.catch(() => {});
    });
    worker.on("exit", (code) => {
      lane.exited = true;
      lane.exit.resolve();
      if (!lane.closing) {
        const error = Error("navigation record worker exited " + code);
        lane.ready.reject(error);
        lane.pending?.reject(error);
        lane.pending = null;
        this.fail(error);
      }
    });
    lane.ready.promise.catch(() => {});
    this.lanes.push(lane);
    this.work.recordWorkersStarted++;
    return lane;
  }
  run(rows) {
    if (this.closing) return Promise.reject(Error("navigation record workers already closed"));
    if (this.failure) return Promise.reject(this.failure);
    this.signal?.throwIfAborted();
    const sequence = this.sequence++;
    const execute = async () => {
      if (this.failure) throw this.failure;
      this.signal?.throwIfAborted();
      const lane = this.lane();
      this.running++;
      this.work.recordWorkerPeakActive = Math.max(this.work.recordWorkerPeakActive, this.running);
      try {
        await lane.ready.promise;
        if (this.failure) throw this.failure;
        lane.pending = Promise.withResolvers();
        const completion = lane.pending.promise;
        lane.worker.postMessage({ type: "batch", rows });
        const result = await completion;
        for (const [hash] of result.packs) recordSemanticObject(this.store.root, hash, true);
        this.source.recordCaptureWork?.(result.work);
        this.work.recordWorkerBatches++;
        return result;
      } catch (error) {
        if (lane.failure) await lane.exit.promise;
        throw error;
      } finally {
        lane.busy = false;
        this.running--;
      }
    };
    const job = Promise.resolve()
      .then(() => this.runCpu(execute, sequence))
      .catch((error) => {
        this.fail(error);
        throw error;
      })
      .finally(() => this.active.delete(job));
    this.active.add(job);
    this.work.recordWorkerPeakPending = Math.max(this.work.recordWorkerPeakPending, this.active.size);
    return job;
  }
  close() {
    return (this.closing ??= this.#retire());
  }
  async #retire() {
    this.signal?.removeEventListener("abort", this.abort);
    await Promise.allSettled([...this.active]);
    await Promise.allSettled([...this.reads]);
    for (const lane of this.lanes) lane.closing = true;
    const outcomes = await Promise.allSettled(
      this.lanes.map((lane) => (lane.exited ? Promise.resolve() : (lane.stop ?? lane.worker.terminate()))),
    );
    // Even a rejected termination request cannot certify isolate retirement.
    await Promise.allSettled(this.lanes.map((lane) => lane.exit.promise));
    // Reclaim the caller's isolate allowance only after every real exit.
    // Repeated close calls join this same retirement, including its failure.
    this.onClosed?.();
    const rejected = outcomes.find((row) => row.status === "rejected");
    if (rejected) throw rejected.reason;
    if (this.failure) throw this.failure;
  }
}
