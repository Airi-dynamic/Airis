/** Serial lifecycle around the single build core.
 * A newer request cancels work, not filesystem cleanup: no next generation is
 * started until its predecessor has settled and drained. Pending requests are
 * coalesced before they incur any work. The compiler owns commit admission;
 * a receipt already admitted before invalidation remains a real commit, but is
 * labelled superseded so the dev server never advertises it as latest.
 * Index commands opt into finish-active: new observations coalesce only work
 * not yet started, never invalidate already admitted frozen input. Explicit
 * close still aborts active work and drains cleanup under either policy.
 */
import { mergeGenerationChangeSets } from "../output/generation-change-set.mjs";

export class BuildSession {
  #pending = null;
  #active = null;
  #pumping = null;
  #closed = false;
  #sequence = 0;
  #activePolicy;
  constructor(build, { activePolicy = "supersede" } = {}) {
    if (typeof build !== "function") throw Error("build session requires a compiler");
    if (!["supersede", "finish-active"].includes(activePolicy)) throw Error("invalid active build policy");
    this.#activePolicy = activePolicy;
    this.build = build;
    this.counters = { requested: 0, started: 0, coalesced: 0, cancelled: 0, committed: 0, failed: 0 };
  }
  request(input = {}) {
    if (this.#closed) return Promise.reject(Error("build session is closed"));
    if (input.signal !== undefined) return Promise.reject(Error("session owns its generation signal"));
    const request = structuredClone(input);
    const inheritedChanges = mergeGenerationChangeSets(
      this.#active?.request.changeSet,
      this.#pending?.request.changeSet,
    );
    const changeSet = mergeGenerationChangeSets(inheritedChanges, request.changeSet);
    if (changeSet) request.changeSet = changeSet;
    const id = ++this.#sequence;
    this.counters.requested++;
    let resolve, reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    if (this.#pending) {
      this.counters.coalesced++;
      this.#pending.reject(new DOMException("build request superseded before start", "AbortError"));
    }
    this.#pending = { id, request, resolve, reject, controller: new AbortController() };
    if (this.#activePolicy === "supersede")
      this.#active?.controller.abort(new DOMException("build request superseded", "AbortError"));
    this.#start();
    return promise;
  }
  #start() {
    if (!this.#pumping)
      this.#pumping = Promise.resolve()
        .then(() => this.#pump())
        .finally(() => {
          this.#pumping = null;
          // A receipt consumer can enqueue in the microtask between #pump's last
          // iteration and this finalizer. Never strand that newly pending request.
          if (this.#pending && !this.#closed) this.#start();
        });
  }
  async #pump() {
    while (this.#pending && !this.#closed) {
      const job = this.#pending;
      this.#pending = null;
      this.#active = job;
      this.counters.started++;
      try {
        const result = await this.build({ ...job.request, signal: job.controller.signal });
        this.counters.committed++;
        // Preserve lazy immutable outputs instead of expanding the full map
        // before the notification consumer can inspect the receipt delta.
        job.resolve(
          Object.defineProperties(
            {},
            {
              ...Object.getOwnPropertyDescriptors(result),
              requestId: { value: job.id, enumerable: true, writable: true, configurable: true },
              superseded: {
                value: job.id !== this.#sequence || this.#closed,
                enumerable: true,
                writable: true,
                configurable: true,
              },
            },
          ),
        );
      } catch (error) {
        this.counters[job.controller.signal.aborted ? "cancelled" : "failed"]++;
        job.reject(job.controller.signal.aborted ? job.controller.signal.reason : error);
      } finally {
        this.#active = null;
      }
    }
  }
  async close() {
    this.#closed = true;
    const error = new DOMException("build session closed", "AbortError");
    if (this.#pending) {
      this.#pending.reject(error);
      this.#pending = null;
    }
    this.#active?.controller.abort(error);
    await this.#pumping;
  }
}
