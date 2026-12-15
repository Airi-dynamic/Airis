type ReadJob<T> = {
  controller: AbortController;
  consumers: Set<object>;
  done: boolean;
  promise: Promise<T>;
};

/** Share preparation, not its caller's lifetime. The last departing reader
 * cancels the underlying work; completed values belong to the caller's cache. */
export class SharedReads<T> {
  private jobs = new Map<string, ReadJob<T>>();
  private disposed = false;
  hasPending(key: string): boolean {
    const job = this.jobs.get(key);
    return !!job && !job.controller.signal.aborted;
  }
  read(key: string, signal: AbortSignal, load: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.disposed) throw Error("Shared reads disposed");
    let job = this.jobs.get(key);
    if (!job || job.controller.signal.aborted) {
      const created: ReadJob<T> = {
        controller: new AbortController(),
        consumers: new Set(),
        done: false,
        promise: Promise.resolve(undefined as T),
      };
      created.promise = Promise.resolve()
        .then(() => {
          created.controller.signal.throwIfAborted();
          return load(created.controller.signal);
        })
        .finally(() => {
          created.done = true;
          if (this.jobs.get(key) === created) this.jobs.delete(key);
        });
      this.jobs.set(key, created);
      job = created;
    }
    const current = job,
      consumer = {};
    current.consumers.add(consumer);
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (deliver: () => void) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", abort);
        current.consumers.delete(consumer);
        if (signal.aborted) reject(signal.reason);
        else deliver();
      };
      const abort = () => {
        finish(() => reject(signal.reason));
        // A replacement reader can arrive during the same navigation turn.
        // Do not tear down preparation between its old and new subscriptions.
        queueMicrotask(() => {
          if (!current.done && !current.consumers.size) current.controller.abort(signal.reason);
        });
      };
      signal.addEventListener("abort", abort, { once: true });
      current.promise.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
    });
  }
  dispose() {
    this.disposed = true;
    for (const job of this.jobs.values()) job.controller.abort();
    this.jobs.clear();
  }
}
