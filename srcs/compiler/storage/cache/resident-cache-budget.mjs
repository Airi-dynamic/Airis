/** Shared, conservatively charged acceleration residency, not a V8 heap limit.
 * Borrowed values remain valid after eviction; only their memo is retired.
 * Owners protect records whose eviction would invalidate an active trial. */
export class ResidentCacheBudget {
  constructor(maxBytes) {
    this.entries = new Map();
    this.bytes = 0;
    this.maxBytes = maxBytes;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw Error("invalid resident cache budget");
  }
  claim(bytes, evict, { protected: protectedEntry = () => false } = {}) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || typeof evict !== "function")
      throw Error("invalid resident cache charge");
    if (bytes > this.maxBytes) return null;
    const needed = this.bytes + bytes - this.maxBytes;
    if (needed > 0) {
      const candidates = [];
      let available = 0;
      for (const [key, row] of this.entries) {
        if (row.protectedEntry()) continue;
        candidates.push([key, row]);
        available += row.bytes;
        if (available >= needed) break;
      }
      // A protected baseline cannot be removed by a concurrent reader. Do not
      // discard unrelated caches when doing so still cannot admit this value.
      if (available < needed) return null;
      for (const [key, row] of candidates) {
        this.entries.delete(key);
        this.bytes -= row.bytes;
        row.evict();
      }
    }
    const key = {},
      row = { bytes, evict, protectedEntry };
    this.entries.set(key, row);
    this.bytes += bytes;
    return Object.freeze({
      touch: () => {
        if (this.entries.delete(key)) this.entries.set(key, row);
      },
      release: () => {
        if (this.entries.delete(key)) this.bytes -= bytes;
      },
    });
  }
  resize(maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw Error("invalid resident cache budget");
    // Called at an idle resource transition. Protected records require their
    // owner to finish before the reservation can be surrendered.
    if (this.bytes > maxBytes) {
      const needed = this.bytes - maxBytes;
      const candidates = [];
      let available = 0;
      for (const [key, row] of this.entries) {
        if (row.protectedEntry()) continue;
        candidates.push([key, row]);
        available += row.bytes;
        if (available >= needed) break;
      }
      if (available < needed) return false;
      for (const [key, row] of candidates) {
        this.entries.delete(key);
        this.bytes -= row.bytes;
        row.evict();
      }
    }
    this.maxBytes = maxBytes;
    return true;
  }
}
