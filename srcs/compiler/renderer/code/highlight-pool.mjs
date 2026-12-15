import { deserializeError } from "../../execution/diagnostics.mjs";
import { Worker } from "node:worker_threads";

/** A bounded, fail-closed Shiki pool. Callers retain result order themselves. */
export class HighlightPool {
  constructor({ workers }) {
    if (!Number.isSafeInteger(workers) || workers < 1) throw Error("invalid highlight worker count");
    this.concurrency = workers;
    this.workers = [];
    this.queue = [];
    this.nextId = 0;
    this.failure = null;
    this.closed = false;
    for (let i = 0; i < workers; i++) {
      const worker = new Worker(new URL("./highlight-worker.mjs", import.meta.url));
      const lane = { worker, active: null };
      worker.on("message", (message) => {
        const task = lane.active;
        if (!task || message.id !== task.id) return this.fail(Error("highlight reply id mismatch"));
        lane.active = null;
        if (message.error) task.reject(deserializeError(message.error));
        else task.resolve(message.value);
        this.dispatch();
      });
      worker.on("error", (error) => this.fail(error));
      worker.on("exit", (code) => {
        if (!this.closed && !this.failure) this.fail(Error(`highlight worker exited ${code}`));
      });
      this.workers.push(lane);
    }
  }

  highlight(node) {
    if (this.closed) return Promise.reject(Error("highlight pool is closed"));
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, node, resolve, reject });
      this.dispatch();
    });
  }

  dispatch() {
    if (this.failure || this.closed) return;
    for (const lane of this.workers) {
      if (lane.active || !this.queue.length) continue;
      const task = this.queue.shift();
      lane.active = task;
      try {
        lane.worker.postMessage({ id: task.id, node: task.node });
      } catch (error) {
        this.fail(error);
        return;
      }
    }
  }

  fail(error) {
    if (this.failure || this.closed) return;
    this.failure = error instanceof Error ? error : Error(String(error));
    for (const task of this.queue.splice(0)) task.reject(this.failure);
    for (const lane of this.workers) {
      if (lane.active) lane.active.reject(this.failure);
      lane.active = null;
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const error = Error("highlight pool closed with unfinished tasks");
    for (const task of this.queue.splice(0)) task.reject(error);
    await Promise.all(this.workers.map(({ worker }) => worker.terminate()));
    for (const lane of this.workers) {
      if (lane.active) lane.active.reject(error);
      lane.active = null;
    }
  }
}

/** A compatible document delegates only its highlight leaves. It owns no
 * nested worker budget and holds no CPU while waiting for a leaf result. */
export function sharedHighlightPool(resources, { concurrency = 4 } = {}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw Error("invalid shared highlight concurrency");
  let next = 0,
    active = null,
    failure = null,
    closed = false;
  const queued = [];
  const pump = () => {
    if (active || failure || closed || !queued.length) return;
    const batch = queued.splice(0, concurrency);
    active = Promise.resolve().then(() =>
      resources.batch(
        batch.map((item) => ({ kind: "highlight-block", ordinal: next++, node: item.node })),
        {},
      ),
    );
    active
      .then((values) => {
        if (!Array.isArray(values) || values.length !== batch.length)
          throw Error("highlight batch identity mismatch");
        for (let index = 0; index < batch.length; index++) batch[index].resolve(values[index]);
      })
      .catch((error) => {
        failure = error;
        for (const item of [...batch, ...queued.splice(0)]) item.reject(error);
      })
      .finally(() => {
        active = null;
        pump();
      });
  };
  return {
    concurrency,
    highlight(node) {
      if (closed || failure) return Promise.reject(failure ?? Error("highlight pool is closed"));
      const completion = Promise.withResolvers();
      queued.push({ node, ...completion });
      queueMicrotask(pump);
      return completion.promise;
    },
    async close() {
      closed = true;
      for (const item of queued.splice(0)) item.reject(Error("highlight pool closed with unfinished tasks"));
      await active?.catch(() => {});
    },
  };
}
