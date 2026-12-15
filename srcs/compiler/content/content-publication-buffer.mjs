import { digest } from "../storage/content-identity.mjs";
import { mapBoundedIO } from "../execution/resources/bounded-io.mjs";

/** Publish an already bounded frontier, draining started writes on failure. */
export async function publishContentBatch(store, entries, signal) {
  signal?.throwIfAborted();
  if (store.putMany) await store.putMany(entries);
  else
    await mapBoundedIO(
      [...entries],
      Math.min(8, store.writeConcurrency ?? 8),
      async ([hash, bytes]) => {
        if ((await store.put(bytes)) !== hash) throw Error("Content publication changed");
      },
      { signal },
    );
  signal?.throwIfAborted();
}

/** A producer's publication frontier, independent of the completed tree size.
 * Only completed batches grant receipts. The caller publishes its root after
 * finish; an interrupted batch can leave reusable CAS children, never a root.
 * One indivisible object can exceed the buffer budget and is flushed alone. */
export class ContentPublicationBuffer {
  #pending = new Map();
  #receipts = [];
  #bytes = 0;
  #published;
  constructor(store, { signal, onPublished, reusePublished = false } = {}) {
    this.store = store;
    this.signal = signal;
    this.onPublished = onPublished;
    this.#published = reusePublished ? new Set() : null;
  }
  async append(bytes, receipt) {
    this.signal?.throwIfAborted();
    const hash = digest(bytes),
      length = Buffer.byteLength(bytes);
    if (
      this.#pending.size &&
      (this.#receipts.length >= 1024 ||
        (!this.#pending.has(hash) && (this.#pending.size >= 1024 || this.#bytes + length > 1024 ** 2)))
    )
      await this.flush();
    if (!this.#pending.has(hash)) {
      this.#pending.set(hash, bytes);
      this.#bytes += length;
    }
    if (receipt !== undefined) this.#receipts.push({ receipt, hash, bytes: length });
    if (this.#bytes >= 1024 ** 2) await this.flush();
    return hash;
  }
  async flush() {
    this.signal?.throwIfAborted();
    if (!this.#pending.size) return;
    // The caller keeps its store lease for this buffer's entire lifetime.
    if (this.#published)
      for (const [hash, bytes] of this.#pending)
        if (this.#published.has(hash)) {
          this.#pending.delete(hash);
          this.#bytes -= Buffer.byteLength(bytes);
        }
    if (this.#pending.size) await publishContentBatch(this.store, this.#pending, this.signal);
    if (this.#published)
      for (const hash of this.#pending.keys()) {
        if (this.#published.size >= 4096) this.#published.delete(this.#published.values().next().value);
        this.#published.add(hash);
      }
    this.onPublished?.(this.#pending, this.#receipts, this.#bytes);
    this.#pending.clear();
    this.#receipts.length = 0;
    this.#bytes = 0;
  }
}
