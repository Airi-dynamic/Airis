import { Worker } from "node:worker_threads";
/** Bounded resident metadata workers. No watcher may substitute for input
 * checks: every invocation still checks every file with nanosecond precision. */
export class InputWitnessPool {
  constructor(capture, { workers = 2 } = {}) {
    this.capture = capture;
    this.lanes = [];
    this.active = false;
    this.closed = false;
    const count = Math.min(workers, capture.manifest.files.length),
      members = Array.from({ length: count }, () => []);
    for (const [index, file] of capture.manifest.files.entries())
      members[index % count].push({ ...file, index });
    for (const files of members) {
      const worker = new Worker(new URL("./command-input-witness-worker.mjs", import.meta.url), {
        workerData: { origin: capture.manifest.origin, root: capture.root, files },
      });
      const state = { worker, pending: null, failure: null };
      worker.on("message", (value) => {
        if (value.completed) {
          state.pending?.progress(value);
          return;
        }
        state.pending?.resolve(value);
        state.pending = null;
      });
      const failed = (error) => {
        state.failure = error;
        state.pending?.reject(error);
        state.pending = null;
      };
      worker.on("error", failed);
      worker.on("exit", (code) => {
        if (!this.closed) failed(Error("input witness worker exited " + code));
      });
      worker.unref();
      this.lanes.push(state);
    }
  }
  async validate({ full = false, report } = {}) {
    if (this.closed || this.active) throw Error("input witness pool is unavailable");
    this.active = true;
    let completed = 0;
    try {
      const results = await Promise.all(
        this.lanes.map(
          (state) =>
            new Promise((resolve, reject) => {
              if (state.failure) return reject(state.failure);
              state.pending = {
                resolve,
                reject,
                progress(value) {
                  completed += value.completed;
                  report?.({ detail: "逐文件核验冻结依赖", completed, object: value.object });
                },
              };
              state.worker.ref();
              state.worker.postMessage(full ? "full" : "validate");
            }),
        ),
      );
      if (results.some((result) => result.error)) throw Error(results.find((result) => result.error).error);
      if (results.some((result) => !result.valid)) return false;
      for (const result of results)
        for (const [index, value] of result.updated) this.capture.manifest.files[index].cachedStamp = value;
      return true;
    } finally {
      this.active = false;
      for (const state of this.lanes) state.worker.unref();
    }
  }
  async close() {
    this.closed = true;
    await Promise.all(this.lanes.map((state) => state.worker.terminate()));
    for (const state of this.lanes) state.pending?.reject(Error("input witness pool closed"));
  }
}
