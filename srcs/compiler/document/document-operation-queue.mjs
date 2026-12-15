import { AsyncLocalStorage } from "node:async_hooks";
import { observe } from "../execution/observed-jobs.mjs";

/** One admitted document owns mutable parser/catalogue and assembly state.
 * Serialize its transactions, not their parallel unit producers or other
 * documents. Nested demand calls borrow the transaction instead of deadlocking.
 * Cancelled waiters release their slot without overtaking the running owner. */
export class DocumentOperationQueue {
  #tails = new WeakMap();
  #pending = new WeakMap();
  #context = new AsyncLocalStorage();
  constructor({ maxPending = 64 } = {}) {
    if (!Number.isSafeInteger(maxPending) || maxPending < 1)
      throw Error("invalid document transaction queue budget");
    this.maxPending = maxPending;
  }
  async run(owner, operation, { signal } = {}) {
    signal?.throwIfAborted();
    const active = this.#context.getStore();
    if (active?.owner === owner && active.live) return operation();
    const count = this.#pending.get(owner) ?? 0;
    if (count >= this.maxPending)
      throw Object.assign(Error("document demand queue is full; retry after pending work completes"), {
        code: "DOCUMENT_TRANSACTION_BACKPRESSURE",
        statusCode: 503,
      });
    this.#pending.set(owner, count + 1);
    const previous = this.#tails.get(owner) ?? Promise.resolve();
    let release;
    const slot = new Promise((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => slot);
    this.#tails.set(owner, tail);
    tail.then(() => {
      if (this.#tails.get(owner) === tail) this.#tails.delete(owner);
    });
    const context = { owner, live: true };
    try {
      await observe(previous, signal);
      signal?.throwIfAborted();
      return await this.#context.run(context, operation);
    } finally {
      context.live = false;
      const remaining = this.#pending.get(owner) - 1;
      if (remaining) this.#pending.set(owner, remaining);
      else this.#pending.delete(owner);
      release();
    }
  }
}
