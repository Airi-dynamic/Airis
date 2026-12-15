/** Waiting is an observer lease, not ownership of the shared producer. */
export function observe(promise, signal) {
  if (!signal) return promise;
  let abort;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      abort = () => reject(signal.reason ?? new DOMException("Demand cancelled", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    }),
  ]).finally(() => signal.removeEventListener("abort", abort));
}

/** In-flight deduplication only. Accepted results belong to the owning compiler
 * state; failed promises are never a cache. A replacement waits for an aborted
 * producer to drain before admitting work under the same identity. */
export class ObservedJobs {
  #jobs = new Map();
  #closed = false;
  get size() {
    return this.#jobs.size;
  }
  async run(key, produce, { signal } = {}) {
    if (typeof key !== "string" || !key || typeof produce !== "function") throw Error("invalid observed job");
    signal?.throwIfAborted();
    if (this.#closed) throw Error("observed jobs are closed");
    let job = this.#jobs.get(key);
    if (job?.controller.signal.aborted) {
      await observe(
        job.promise.catch(() => {}),
        signal,
      );
      signal?.throwIfAborted();
      if (this.#closed) throw Error("observed jobs are closed");
      job = this.#jobs.get(key);
    }
    if (!job) {
      const controller = new AbortController();
      job = { controller, users: 0, finished: false };
      const own = job;
      job.promise = Promise.resolve()
        .then(() => {
          controller.signal.throwIfAborted();
          return produce(controller.signal);
        })
        .then((value) => {
          controller.signal.throwIfAborted();
          return value;
        })
        .finally(() => {
          own.finished = true;
          if (this.#jobs.get(key) === own) this.#jobs.delete(key);
        });
      job.promise.catch(() => {});
      this.#jobs.set(key, job);
    }
    job.users++;
    try {
      return await observe(job.promise, signal);
    } finally {
      if (--job.users === 0 && !job.finished)
        job.controller.abort(new DOMException("Demand has no observers", "AbortError"));
    }
  }
  async close() {
    this.#closed = true;
    const jobs = [...this.#jobs.values()];
    for (const job of jobs) job.controller.abort(new DOMException("Demand service closed", "AbortError"));
    await Promise.allSettled(jobs.map((job) => job.promise));
  }
}
