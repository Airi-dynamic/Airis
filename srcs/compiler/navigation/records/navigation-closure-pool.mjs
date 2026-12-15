import { deserializeError } from "../../execution/diagnostics.mjs";
/** Complete navigation read/parse/proof kernels, with bounded CPU and memory.
 * The setup phase closes this pool before document/index workers begin. */
import { Worker } from "node:worker_threads";
import path from "node:path";
import { NavigationGraph } from "../../symbols/symbols-graph.mjs";
import { ContentStore } from "../../storage/store.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { NavigationSourceCapture } from "../inputs/navigation-source-capture.mjs";
import { currentNavigationRecoveryReference } from "../recovery/navigation-recovery.mjs";
export const NAVIGATION_WORKER_BYTES = 512 * 2 ** 20;
export function navigationWorkerCount({ workers, memoryBytes, io = workers, limit = workers }) {
  if (![workers, memoryBytes, io, limit].every((value) => Number.isSafeInteger(value) && value >= 1))
    throw Error("invalid navigation resource budget");
  return Math.max(
    1,
    Math.min(workers, io, limit, Math.floor((memoryBytes - 2 ** 30) / NAVIGATION_WORKER_BYTES)),
  );
}
export class ParallelNavigationGraph extends NavigationGraph {
  constructor(
    root,
    {
      workers = 1,
      workerURL = new URL("./navigation-closure-worker.mjs", import.meta.url),
      captureBytes = 0,
      runCpu,
      signal,
    } = {},
  ) {
    super(root);
    if (!Number.isSafeInteger(workers) || workers < 1) throw Error("invalid navigation worker count");
    if (
      !Number.isSafeInteger(captureBytes) ||
      captureBytes < 0 ||
      captureBytes >= 2 ** 31 ||
      captureBytes % 8
    )
      throw Error("invalid navigation capture capacity");
    if (runCpu !== undefined && typeof runCpu !== "function") throw Error("invalid navigation CPU executor");
    this.runCpu = workers > 1 ? runCpu : undefined;
    this.cpuTasks = new Set();
    this.signal = this.runCpu ? signal : undefined;
    this.root = root;
    this.lanes = workers;
    this.workerURL = workerURL;
    this.workers = [];
    this.sequence = 0;
    this.tail = Promise.resolve();
    this.failure = null;
    this.closed = false;
    this.captureBytes = captureBytes;
    this.capture = null;
    this.captureMetrics = null;
    this.captureReleased = false;
    this.maxPayloadBytes = 0;
    if (workers === 1) {
      const read = this.store.get.bind(this.store);
      this.store.get = async (hash) => {
        const payload = await read(hash);
        this.maxPayloadBytes = Math.max(this.maxPayloadBytes, payload?.byteLength ?? 0);
        return payload;
      };
    }
    this.stats = {
      workersStarted: 0,
      workerMessages: 0,
      workerElapsedMs: 0,
      peakReservedBytes: 0,
      adoptionMessages: 0,
      adoptionElapsedMs: 0,
    };
    this.abort = () => {
      const error = this.signal.reason ?? new DOMException("navigation canceled", "AbortError");
      this.failure ??= error;
      for (const lane of this.workers) this.failLane(lane, error);
    };
    this.signal?.throwIfAborted();
    this.signal?.addEventListener("abort", this.abort, { once: true });
  }
  trackCpu(execute, operation) {
    const work = Promise.resolve().then(() => this.runCpu(execute, operation));
    this.cpuTasks.add(work);
    work.then(
      () => this.cpuTasks.delete(work),
      () => this.cpuTasks.delete(work),
    );
    return work;
  }
  stopLane(lane) {
    if (lane.stopping) return lane.stopping;
    if (!lane.worker || lane.exited) return Promise.resolve();
    const stopping = Promise.resolve().then(() => lane.worker.terminate());
    lane.stopping = stopping;
    stopping.catch((error) => {
      lane.stopErrors.add(error);
      if (lane.stopping === stopping) lane.stopping = null;
    });
    return stopping;
  }
  async joinWorkers() {
    // One failed termination request cannot skip any other requested stop.
    await Promise.allSettled(this.workers.map((lane) => this.stopLane(lane)));
    // A rejected terminate promise is not evidence that its isolate exited.
    // Keep the CPU/parent owner live until this actual exit notification.
    await Promise.allSettled(this.workers.filter((lane) => lane.worker).map((lane) => lane.exit.promise));
    return [...new Set(this.workers.flatMap((lane) => [...lane.stopErrors]))];
  }
  async drainCpuTasks() {
    const failures = [];
    while (this.cpuTasks.size) {
      const outcomes = await Promise.allSettled([...this.cpuTasks]);
      for (const outcome of outcomes)
        if (outcome.status === "rejected" && outcome.reason !== this.failure) failures.push(outcome.reason);
    }
    return [...new Set(failures)];
  }
  failLane(lane, error) {
    lane.failure ??= error;
    this.failure ??= error;
    lane.ready.reject(error);
    for (const item of lane.pending.values()) item.reject(error);
    lane.pending.clear();
    // An active CPU ticket is released by the real exit event, not merely
    // because its consumer failed. That also unblocks graph-first cleanup.
    void this.stopLane(lane);
  }
  requestCpu(lane, message) {
    const item = lane.pending.get(message.id);
    if (!item) return;
    if (
      !this.runCpu ||
      item.cpu ||
      !Number.isSafeInteger(message.window) ||
      message.window <= item.lastWindow
    ) {
      this.failLane(lane, Error("invalid navigation CPU request"));
      return;
    }
    const done = Promise.withResolvers();
    const window = { token: message.window, done, granted: false };
    item.lastWindow = window.token;
    item.cpu = window;
    lane.cpuWindows.add(window);
    const work = this.trackCpu(
      async () => {
        // A canceled/failed request can still have been queued at admission.
        // Only this exact live job/window may receive the grant.
        if (lane.failure || lane.pending.get(message.id) !== item || item.cpu !== window) return;
        window.granted = true;
        try {
          lane.worker.postMessage({ type: "cpu-grant", id: message.id, window: window.token });
        } catch (error) {
          this.failLane(lane, error);
        }
        await done.promise;
      },
      { kind: item.method === "adopt" ? "adopt" : "edges", lane: lane.index },
    );
    work.catch((error) => this.failLane(lane, error)).finally(() => lane.cpuWindows.delete(window));
  }
  workerMessage(lane, message) {
    if (message.type === "ready") {
      if (lane.failure) return;
      lane.ready.resolve();
      return;
    }
    if (message.type === "cpu-request") {
      this.requestCpu(lane, message);
      return;
    }
    if (message.type === "cpu-release") {
      const item = lane.pending.get(message.id),
        window = item?.cpu;
      if (!item) return;
      if (!window || window.token !== message.window || !window.granted) {
        this.failLane(lane, Error("invalid navigation CPU release"));
        return;
      }
      item.cpu = null;
      window.done.resolve();
      return;
    }
    const item = lane.pending.get(message.id);
    if (!item) return;
    if (item.cpu) {
      this.failLane(lane, Error("navigation result precedes CPU release"));
      return;
    }
    lane.pending.delete(message.id);
    this.counters.reads += message.reads ?? 0;
    this.maxPayloadBytes = Math.max(this.maxPayloadBytes, message.maxPayloadBytes ?? 0);
    if (item.method === "adopt") this.stats.adoptionElapsedMs += message.elapsedMs ?? 0;
    else this.stats.workerElapsedMs += message.elapsedMs ?? 0;
    if (message.error) {
      const error = deserializeError(message.error);
      this.failure ??= error;
      item.reject(error);
    } else item.resolve(message.edges);
  }
  async initialize(wanted = this.lanes) {
    if (!Number.isSafeInteger(wanted) || wanted < 0 || wanted > this.lanes)
      throw Error("invalid navigation batch worker count");
    if (this.workers.length >= wanted || this.lanes === 1) return;
    if (this.captureBytes && !this.capture) this.capture = new NavigationSourceCapture(this.captureBytes);
    const bootstraps = [];
    let stoppingBootstraps = false;
    for (let i = this.workers.length; i < wanted; i++) {
      const lane = {
        index: i,
        worker: null,
        pending: new Map(),
        failure: null,
        ready: Promise.withResolvers(),
        cpuWindows: new Set(),
        exited: false,
        exit: Promise.withResolvers(),
        stopErrors: new Set(),
      };
      lane.ready.promise.catch(() => {});
      this.workers.push(lane);
      const start = async () => {
        if (this.failure) throw this.failure;
        try {
          lane.worker = new Worker(this.workerURL, {
            workerData: {
              root: this.root,
              cpuWindows: Boolean(this.runCpu),
              navigationRecovery: currentNavigationRecoveryReference(),
              ...(this.capture ? { captureArena: this.capture.buffer } : {}),
            },
            resourceLimits: { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32 },
          });
          const worker = lane.worker;
          worker.on("error", (error) => this.failLane(lane, error));
          worker.on("exit", (code) => {
            lane.exited = true;
            lane.exit.resolve();
            for (const window of lane.cpuWindows) window.done.resolve();
            if (!this.closed || lane.pending.size)
              this.failLane(lane, Error("navigation worker exited " + code));
          });
          worker.on("message", (message) => this.workerMessage(lane, message));
          this.stats.workersStarted++;
          this.stats.peakReservedBytes = Math.max(
            this.stats.peakReservedBytes,
            this.stats.workersStarted * NAVIGATION_WORKER_BYTES,
          );
          // Module imports and graph construction are actual worker CPU work.
          // The legacy executor keeps its existing outer CPU reservation.
          if (this.runCpu) await lane.ready.promise;
        } catch (error) {
          if (!stoppingBootstraps) {
            stoppingBootstraps = true;
            for (const other of this.workers) this.failLane(other, error);
          }
          await Promise.allSettled([this.stopLane(lane)]);
          // Bootstrap CPU cannot retire on a rejected terminate request.
          if (lane.worker) await lane.exit.promise;
          if (lane.stopErrors.size)
            throw new AggregateError([error, ...lane.stopErrors], error.message, { cause: error });
          throw error;
        }
      };
      bootstraps.push(this.runCpu ? this.trackCpu(start, { kind: "bootstrap", lane: i }) : start());
    }
    const outcomes = await Promise.allSettled(bootstraps);
    const failed = outcomes.find((result) => result.status === "rejected");
    if (failed) {
      this.failure ??= failed.reason;
      const cleanup = [...(await this.joinWorkers()), ...(await this.drainCpuTasks())];
      if (cleanup.length) throw new AggregateError([failed.reason, ...cleanup], failed.reason.message);
      throw failed.reason;
    }
  }
  send(lane, refs, concurrency = 1, method = "edges", targetRoot) {
    if (lane.failure) return Promise.reject(lane.failure);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      lane.pending.set(id, { resolve, reject, method, cpu: null, lastWindow: 0 });
      if (method === "adopt") this.stats.adoptionMessages++;
      else this.stats.workerMessages++;
      try {
        lane.worker.postMessage({ id, refs, concurrency, method, targetRoot });
      } catch (error) {
        lane.pending.delete(id);
        reject(error);
      }
    });
  }
  closureBatchSize(concurrency) {
    // Give each active lane a complete decode window. A fixed 512-ref wave
    // let a 44-lane host handle only 11 or 12 refs per worker round trip.
    // The global IO limit still bounds reads, and workers keep one raw window.
    return this.lanes === 1 ? concurrency : Math.min(4096, Math.min(this.lanes, concurrency) * 64);
  }
  readEdgesBatch(refs, concurrency = refs.length) {
    return this.queueKernel(async () => {
      if (this.lanes === 1) return super.readEdgesBatch(refs);
      // Every newly started lane receives real work in this batch. Starting
      // the entire machine quota for one root wastes memory and leaves idle
      // workers importing async modules when close() terminates the pool.
      await this.initialize(Math.min(this.lanes, concurrency, refs.length));
      return this.distribute(refs, concurrency);
    });
  }
  async distribute(refs, concurrency, method = "edges", targetRoot) {
    if (this.failure) throw this.failure;
    const active = Math.min(this.lanes, concurrency, refs.length);
    if (!active) return [];
    const lanes = this.workers.slice(0, active);
    const groups = lanes.map(() => []);
    for (let index = 0; index < refs.length; index++) groups[index % active].push(refs[index]);
    const results = await Promise.allSettled(
      lanes.map((lane, index) =>
        this.send(
          lane,
          groups[index],
          Math.floor(concurrency / active) + Number(index < concurrency % active),
          method,
          targetRoot,
        ),
      ),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed) {
      this.failure ??= failed.reason;
      throw failed.reason;
    }
    return refs.map((_, index) => results[index % active].value[Math.floor(index / active)]);
  }
  authenticatePackBatch(packs) {
    return this.queueKernel(async () => {
      if (this.lanes === 1) return packs.map(() => []);
      await this.initialize(Math.min(this.lanes, packs.length));
      return this.distribute(packs, this.lanes, "authenticatePacks");
    });
  }
  /** Read loose envelope bytes once in each dedicated lane. A null result
   * leaves recovery to the caller's concrete store and its active delivery. */
  authenticateBatch(hashes) {
    return this.queueKernel(async () => {
      if (this.lanes === 1)
        return mapBoundedIO(
          hashes,
          1,
          async (hash) => (await this.store.getAuthenticated(hash))?.length ?? null,
        );
      await this.initialize(Math.min(this.lanes, hashes.length));
      return this.distribute(hashes, this.lanes, "authenticate");
    });
  }
  adoptResources(hashes, targetRoot, { concurrency = this.lanes, signal } = {}) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1)
      return Promise.reject(Error("invalid navigation adoption concurrency"));
    if (typeof targetRoot !== "string" || !path.isAbsolute(targetRoot))
      return Promise.reject(Error("invalid navigation CAS target"));
    hashes = [...hashes];
    return this.queueKernel(async () => {
      signal?.throwIfAborted();
      const target = new ContentStore(targetRoot);
      if (this.lanes === 1 || hashes.length < 4096) {
        const results = await mapBoundedIO(
          hashes,
          concurrency,
          async (hash) => {
            if (await target.get(hash)) return false;
            await target.adopt(hash, this.store.file(hash));
            return true;
          },
          { signal },
        );
        return results.filter(Boolean).length;
      }
      await this.initialize(Math.min(this.lanes, concurrency, hashes.length, 4096));
      let materialized = 0;
      // Reuse the existing setup worker lease. No additional worker pool or
      // memory reservation; at most 4096 hashes/results cross the boundary.
      for (let at = 0; at < hashes.length; at += 4096) {
        signal?.throwIfAborted();
        const results = await this.distribute(hashes.slice(at, at + 4096), concurrency, "adopt", targetRoot);
        materialized += results.filter(Boolean).length;
      }
      signal?.throwIfAborted();
      return materialized;
    });
  }
  queueKernel(execute) {
    if (this.closed) return Promise.reject(Error("navigation worker pool is closed"));
    const work = this.tail.then(async () => {
      if (this.closed) throw Error("navigation worker pool is closed");
      if (this.failure) throw this.failure;
      return execute();
    });
    const checked = work.catch((error) => {
      this.failure ??= error;
      throw error;
    });
    // Serialize callers, and do not leave an unobserved rejecting tail.
    this.tail = checked.catch(() => {});
    return checked;
  }
  async recordSource() {
    if (this.captureReleased) throw Error("navigation record source is closed");
    if (!this.capture) return this.store;
    await this.close();
    if (this.failure) throw this.failure;
    // Successful closure is necessary in addition to authenticated file bytes:
    // codec digest/byte/schema/typed-edge checks must all have completed.
    this.capture.seal();
    return this.capture.source(this.store);
  }
  async releaseRecordSource() {
    try {
      await this.close();
    } finally {
      if (this.capture) {
        this.capture.dispose();
        this.captureMetrics = this.capture.metrics();
        this.capture = null;
      }
      this.captureReleased = true;
    }
  }
  async close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      await this.tail;
      const cleanup = [...(await this.joinWorkers()), ...(await this.drainCpuTasks())];
      // No queued bootstrap/grant can outlive its parent memory owner.
      this.workers.length = 0;
      if (cleanup.length) throw new AggregateError(cleanup, "navigation worker cleanup failed");
    })().finally(() => this.signal?.removeEventListener("abort", this.abort));
    return this.closing;
  }
}
