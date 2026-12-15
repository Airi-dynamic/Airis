import { serialize } from "node:v8";

/** Queue entries borrow products covered by a live producer's full lease.
 * Only queued/held item count belongs here; descriptor size cannot reject an
 * otherwise admitted product. Pending publishers own no credit. */
export class BorrowedReferenceBudget {
  constructor(maxItems, { metrics } = {}) {
    if (!Number.isSafeInteger(maxItems) || maxItems < 1) throw Error("invalid borrowed reference capacity");
    this.limit = maxItems;
    this.used = 0;
    this.peak = 0;
    this.waiters = [];
    this.metrics = metrics;
  }
  acquire({ signal } = {}) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal };
      waiter.abort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index < 0) return;
        this.waiters.splice(index, 1);
        reject(signal.reason);
        this.pump();
      };
      signal?.addEventListener("abort", waiter.abort, { once: true });
      this.waiters.push(waiter);
      this.pump();
    });
  }
  pump() {
    while (this.used < this.limit && this.waiters.length) {
      const waiter = this.waiters.shift();
      waiter.signal?.removeEventListener("abort", waiter.abort);
      if (waiter.signal?.aborted) {
        waiter.reject(waiter.signal.reason);
        continue;
      }
      this.used++;
      this.peak = Math.max(this.peak, this.used);
      if (this.metrics) {
        this.metrics.used++;
        this.metrics.peak = Math.max(this.metrics.peak, this.metrics.used);
      }
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        this.used--;
        if (this.metrics) this.metrics.used--;
        this.pump();
      });
    }
  }
}
export class ReferenceStream {
  constructor(budget, { borrowed = false } = {}) {
    this.budget = budget;
    this.borrowed = borrowed;
    this.publishers = borrowed ? new AbortController() : null;
    this.queue = [];
    this.waiter = null;
    this.held = null;
    this.ended = false;
    this.failure = null;
  }
  async push(value) {
    if (this.ended) throw this.failure ?? Error("result stream closed");
    const release = this.borrowed
      ? await this.budget.acquire({ signal: this.publishers.signal })
      : await this.budget.acquire(serialize(value).byteLength);
    if (this.ended) {
      release();
      throw this.failure ?? Error("result stream closed");
    }
    this.queue.push({ value, release });
    this.wake();
  }
  wake() {
    this.waiter?.();
    this.waiter = null;
  }
  async next() {
    this.held?.();
    this.held = null;
    while (!this.queue.length && !this.ended)
      await new Promise((resolve) => {
        if (this.waiter) throw Error("concurrent stream consumers");
        this.waiter = resolve;
      });
    if (this.failure) throw this.failure;
    if (!this.queue.length) return { done: true };
    const item = this.queue.shift();
    this.held = item.release;
    return { done: false, value: item.value };
  }
  end(error) {
    this.ended = true;
    this.failure ??= error ?? null;
    if (error) this.dispose();
    this.wake();
  }
  dispose() {
    if (this.borrowed) {
      this.ended = true;
      this.publishers.abort(this.failure ?? Error("result stream closed"));
      this.wake();
    }
    this.held?.();
    this.held = null;
    for (const item of this.queue.splice(0)) item.release();
  }
}
