/** Offline auditing revisits the same target/table through many source files.
 * Keep a bounded decoded cache without enlarging the browser reader's cache.
 * Decoding stays the browser's decodeNavigation; only repeated work is shared:
 * a decoded node already proven for an identical ref is reused synchronously
 * (no promise per hit), route keys use native SHA-256 (same hex as the
 * browser's navigationHash), and leaf route order/lookup maps are kept per node. */
import { gunzipSync } from "node:zlib";
import { navigationRef } from "../../../src/shared/navigation/navigation-identity.mjs";
import { digest } from "../../storage/cache/native-digest.mjs";

const utf8 = new TextDecoder("utf-8", { fatal: true });
/** decodeNavigation's checks with native zlib/SHA-256: bounded inflation,
 * exact decoded length and digest, strict UTF-8, protocol version and refs. */
export function decodeAuditNavigation(packed, ref) {
  navigationRef(ref);
  let bytes;
  try {
    bytes = gunzipSync(packed, { maxOutputLength: ref.bytes });
  } catch (error) {
    if (error.code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError)
      throw Error("Navigation decompression exceeds budget", { cause: error });
    throw error;
  }
  if (bytes.length !== ref.bytes || digest(bytes) !== ref.data)
    throw Error("Navigation content digest mismatch");
  const value = JSON.parse(utf8.decode(bytes));
  if (value.version !== 1 || !Array.isArray(value.refs)) throw Error("Navigation protocol mismatch");
  value.refs.forEach(navigationRef);
  return value;
}

/** Release-wide cache of target source bytes already reassembled and proven
 * against one file identity. It saves reads, never the per-case work count. */
export class SourceBytesCache {
  constructor({ maxBytes = 512 * 1024 * 1024 } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw Error("invalid source bytes cache budget");
    this.entries = new Map();
    this.bytes = 0;
    this.maxBytes = maxBytes;
    this.metrics = { hits: 0, misses: 0, evictions: 0, peakBytes: 0 };
  }
  // The descriptor is re-read through the authenticated index by every case;
  // only bytes already proven equal to that exact hash/length are shared.
  static key(index, name, file) {
    // The source window tree, not the aggregate index or project alias, is
    // the authenticated dependency of byte reconstruction. Retain the old
    // conservative key for legacy descriptors without a window reference.
    if (file.windows) {
      navigationRef(file.windows);
      return [
        "windows",
        file.hash,
        file.bytes,
        file.windows.hash,
        file.windows.data,
        file.windows.bytes,
      ].join("\0");
    }
    return [index.hash, name, file.hash, file.bytes].join("\0");
  }
  get(index, name, file) {
    const key = SourceBytesCache.key(index, name, file),
      prior = this.entries.get(key);
    if (!prior) {
      this.metrics.misses++;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, prior);
    this.metrics.hits++;
    return prior;
  }
  set(index, name, file, value) {
    const key = SourceBytesCache.key(index, name, file);
    if (this.entries.has(key) || value.bytes.length > this.maxBytes) return;
    this.entries.set(key, value);
    this.bytes += value.bytes.length;
    while (this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      this.bytes -= this.entries.get(oldest).bytes.length;
      this.entries.delete(oldest);
      this.metrics.evictions++;
    }
    this.metrics.peakBytes = Math.max(this.metrics.peakBytes, this.bytes);
  }
}
