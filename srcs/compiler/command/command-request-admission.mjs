/** Capture accepted inputs before waiting for the compiler. Failed acquisition
 * cannot let a later compilation overtake an earlier still-running command. */
export class CommandRequestAdmission {
  constructor() {
    this.acquisitions = Promise.resolve();
    this.compilations = Promise.resolve();
    this.jobs = new Set();
    this.size = 0;
  }
  enqueue(run) {
    const previous = this.compilations;
    let captured, compiled;
    const ready = new Promise((resolve) => {
      captured = resolve;
    });
    this.size++;
    const local = new Promise((resolve) => {
      compiled = resolve;
    });
    let released = false;
    const onCompiled = () => {
      if (released) return;
      released = true;
      this.size--;
      compiled();
    };
    const job = this.acquisitions.then(() =>
      run({ onCaptured: captured, onCompiled, waitForCompile: () => previous }),
    );
    this.acquisitions = Promise.race([ready, job]).then(
      () => {},
      () => {},
    );
    this.compilations = Promise.allSettled([previous, Promise.race([local, job])]).then(() => {});
    this.jobs.add(job);
    job.then(
      () => {
        onCompiled();
        this.jobs.delete(job);
      },
      () => {
        onCompiled();
        this.jobs.delete(job);
      },
    );
    return job;
  }
  get settled() {
    return Promise.allSettled([...this.jobs]).then(() => {});
  }
}
export async function waitForCommandTurn(turn, signal) {
  signal?.throwIfAborted();
  if (!signal) return turn;
  let abort;
  const cancelled = new Promise((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([turn, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
