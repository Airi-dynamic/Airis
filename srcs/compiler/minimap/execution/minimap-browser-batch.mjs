/** One existing bounded source wave. Flush after every remaining producer is
 * either waiting for the browser/shared result or has completed. Cache lookup
 * timing must not split a 32-row sidebar wave into many tiny CDP calls. */
export function createMinimapBrowserCohort(count) {
  let remaining = count,
    waiting = 0;
  const ready = new Set();
  const notify = () => {
    if (waiting === remaining) for (const flush of ready) flush();
  };
  const enter = (flush) => {
    if (flush) ready.add(flush);
    waiting++;
    notify();
    let released = false;
    return () => {
      if (!released) {
        released = true;
        waiting--;
      }
    };
  };
  return {
    enter,
    async waitForShared(promise) {
      const release = enter();
      try {
        return await promise;
      } finally {
        release();
      }
    },
    complete() {
      remaining--;
      notify();
      if (!remaining) ready.clear();
    },
  };
}

/** Coalesce cache misses discovered by concurrent CAS lookups into one browser
 * request. Browser jobs remain ordered: a native measurement owns the stage
 * until its font/image work has completed. */
export function createMinimapBrowserBatch(run, signal) {
  let pending = [],
    scheduled = false,
    tail = Promise.resolve();
  const schedule = () => {
    if (pending.length && !scheduled) {
      scheduled = true;
      setImmediate(flush);
    }
  };
  const flush = () => {
    scheduled = false;
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    const next = tail.then(async () => {
      signal?.throwIfAborted();
      const values = await run(batch.map((item) => item.input));
      if (values.length !== batch.length) throw Error("Native measurement batch length differs");
      batch.forEach((item, index) => item.finish(item.resolve, values[index]));
    });
    next.catch((error) => {
      for (const item of batch) item.finish(item.reject, error);
    });
    tail = next.catch(() => {});
  };
  return (input, cohort) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const item = { input, resolve, reject };
      let settled = false,
        release;
      item.finish = (operation, value) => {
        if (settled) return;
        settled = true;
        release?.();
        operation(value);
      };
      pending.push(item);
      if (cohort) release = cohort.enter(schedule);
      else schedule();
    });
}
