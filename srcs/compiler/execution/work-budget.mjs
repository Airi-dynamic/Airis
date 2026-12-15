import { BudgetObservation } from "../../platform/budget-observation.mjs";
export class WorkBudget {
  constructor({ workers, memoryBytes, observe = true }) {
    if (
      !Number.isSafeInteger(workers) ||
      workers < 1 ||
      !Number.isSafeInteger(memoryBytes) ||
      memoryBytes < 1
    )
      throw Error("invalid work budget");
    this.workers = workers;
    this.memoryBytes = memoryBytes;
    this.queue = [];
    this.head = 0;
    this.active = 0;
    this.reserved = 0;
    this.observation = observe ? new BudgetObservation() : null;
    this.stats = { tasks: 0, peakActive: 0, peakReservedBytes: 0 };
  }
  run(bytes, compute, options = {}) {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > this.memoryBytes)
      return Promise.reject(Error(`task working set ${bytes} exceeds memory budget ${this.memoryBytes}`));
    return new Promise((resolve, reject) => {
      const observation = this.observation?.queued(this, bytes, options);
      this.queue.push({
        bytes,
        compute,
        resolve,
        reject,
        observation,
        object: options.object,
        missCodes: options.missCodes,
      });
      this.pump();
    });
  }
  pump() {
    while (this.head < this.queue.length && this.active < this.workers) {
      const task = this.queue[this.head];
      if (this.reserved + task.bytes > this.memoryBytes) {
        this.observation?.blocked(task.observation, this, "等待内存配额");
        return;
      }
      this.queue[this.head++] = null;
      if (this.head === this.queue.length) {
        this.queue = [];
        this.head = 0;
      }
      this.observation?.admitted(task.observation, this, task.object);
      this.active++;
      this.reserved += task.bytes;
      this.stats.tasks++;
      this.stats.peakActive = Math.max(this.stats.peakActive, this.active);
      this.stats.peakReservedBytes = Math.max(this.stats.peakReservedBytes, this.reserved);
      const release = (error) => {
        this.active--;
        this.reserved -= task.bytes;
        this.observation?.settled(task.observation, this, error, task.missCodes);
        this.pump();
      };
      Promise.resolve()
        .then(task.compute)
        .then(
          (value) => {
            release();
            task.resolve(value);
          },
          (error) => {
            release(error);
            task.reject(error);
          },
        );
    }
  }
}

/** Failure must wait for already scheduled writers before staging cleanup. */
export async function settledResults(jobs) {
  const results = await Promise.allSettled(jobs);
  const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, failures[0].message);
  return results.map((result) => result.value);
}
