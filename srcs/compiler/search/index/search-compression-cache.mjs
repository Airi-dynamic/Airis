import { createHash } from "node:crypto";

/** Process-local, byte-bounded cache for immutable gzip inputs. It is an
 * accelerator, never a success receipt: every emitted pack is still hashed and
 * written through the ordinary content store. In-flight identical inputs share
 * one computation; failed work is removed before another generation can use it.
 */
export class SearchCompressionCache {
  constructor(maxBytes = 0) {
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.entries = new Map();
  }

  configure(maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw Error("invalid compression cache budget");
    this.maxBytes = maxBytes;
    this.evict();
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }

  evict() {
    // Never evict an unsettled computation: it might still be serving callers.
    for (const [key, entry] of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      if (!entry.settled) continue;
      this.entries.delete(key);
      this.bytes -= entry.bytes.length;
    }
  }

  async encode(raw, compute, identity, onHit = () => {}) {
    const key = identity ?? createHash("sha256").update(raw).digest("hex");
    if (this.maxBytes > 0) {
      const entry = this.entries.get(key);
      if (entry) {
        this.entries.delete(key);
        this.entries.set(key, entry);
        onHit();
        return entry.promise;
      }
    }
    const entry = { settled: false, bytes: null, promise: null };
    entry.promise = Promise.resolve()
      .then(compute)
      .then(
        (bytes) => {
          entry.settled = true;
          entry.bytes = bytes;
          if (this.entries.get(key) === entry) {
            this.bytes += bytes.length;
            this.evict();
          }
          return bytes;
        },
        (error) => {
          if (this.entries.get(key) === entry) this.entries.delete(key);
          throw error;
        },
      );
    if (this.maxBytes > 0) this.entries.set(key, entry);
    return entry.promise;
  }
}
