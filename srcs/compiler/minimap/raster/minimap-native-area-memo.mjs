import { createNativePyramidReducer, nativePyramidPrefix } from "./minimap-native-area-pyramid.mjs";

/** Host memo only: immutable CAS pixels and the unchanged arithmetic prefix.
 * The byte-limited LRU is shared by neighbouring fine leaves and their levels;
 * fixed bounded callers also bound references temporarily held after eviction. */
export const nativePyramidMemoBytes = 32 * 1024 ** 2;
export function createNativePyramidMemo(pixels, { maximumBytes = nativePyramidMemoBytes } = {}) {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0)
    throw Error("Invalid native pyramid memo budget");
  const entries = new Map(),
    prefixes = new WeakMap(),
    pins = new Map();
  let residentBytes = 0;
  // This measures retained LRU entries, not in-flight references or process RSS.
  const metrics = { decodes: 0, prefixBuilds: 0, hits: 0, peakMemoBytes: 0, peakPinnedBytes: 0 };
  const trim = () => {
    for (const [key, value] of entries) {
      if (residentBytes <= maximumBytes) break;
      if (value.bytes && !pins.has(key)) {
        entries.delete(key);
        residentBytes -= value.bytes;
      }
    }
  };
  const observePins = () => {
    let bytes = 0;
    for (const key of pins.keys()) bytes += entries.get(key)?.bytes ?? 0;
    metrics.peakPinnedBytes = Math.max(metrics.peakPinnedBytes, bytes);
  };
  const reduce = createNativePyramidReducer((data, width, height) => {
    const entry = prefixes.get(data);
    if (!entry || entry.width !== width || entry.height !== height)
      throw Error("Native prefix does not own these decoded pixels");
    return entry;
  });
  const load = async (digest) => {
    let entry = entries.get(digest);
    if (entry) {
      metrics.hits++;
      entries.delete(digest);
      entries.set(digest, entry);
      return entry.pending;
    }
    entry = { bytes: 0 };
    entries.set(digest, entry);
    entry.pending = (async () => {
      const decoded = await pixels.load(digest);
      metrics.decodes++;
      const prefix = nativePyramidPrefix(decoded.data, decoded.width, decoded.height);
      metrics.prefixBuilds++;
      prefixes.set(decoded.data, prefix);
      entry.bytes = decoded.data.length + prefix.prefix.byteLength;
      residentBytes += entry.bytes;
      trim();
      observePins();
      metrics.peakMemoBytes = Math.max(metrics.peakMemoBytes, residentBytes);
      return decoded;
    })().catch((error) => {
      if (entries.get(digest) === entry) {
        entries.delete(digest);
        residentBytes -= entry.bytes;
      }
      throw error;
    });
    return entry.pending;
  };
  return {
    load,
    prefix(decoded) {
      const value = prefixes.get(decoded.data);
      if (!value) throw Error("Native memo prefix is unavailable");
      return value;
    },
    reduce,
    metrics,
    pin(digests) {
      const keys = [...new Set(digests)];
      for (const key of keys) pins.set(key, (pins.get(key) ?? 0) + 1);
      observePins();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        for (const key of keys) {
          const count = pins.get(key) ?? 0;
          if (count <= 1) pins.delete(key);
          else pins.set(key, count - 1);
        }
        trim();
      };
    },
    clear() {
      pins.clear();
      entries.clear();
      residentBytes = 0;
    },
  };
}
