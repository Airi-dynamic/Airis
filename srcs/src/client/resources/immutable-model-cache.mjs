/** One immutable file resource shared by native resolution and source readers.
 * Active leases and editor-attached models are never LRU eviction candidates. */
export function createImmutableModelCache({
  load,
  maxEntries = 8,
  maxBytes = 32 * 1024 * 1024,
  isPinned = () => false,
}) {
  if (typeof load !== "function" || ![maxEntries, maxBytes].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("invalid immutable model cache");
  const entries = new Map();
  let disposed = false,
    bytes = 0;
  const remove = (entry) => {
    if (entry.removed) return;
    entry.removed = true;
    entry.controller.abort();
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    if (entry.value) {
      bytes -= entry.value.bytes;
      entry.value.dispose();
      entry.value = null;
    }
  };
  const trim = (keep) => {
    for (const entry of entries.values()) {
      if (entries.size <= maxEntries && bytes <= maxBytes) break;
      if (entry !== keep && entry.value && !entry.refs && !isPinned(entry.value)) remove(entry);
    }
  };
  const entryFor = (key, input) => {
    if (disposed) throw Error("immutable model cache disposed");
    let entry = entries.get(key);
    if (entry) {
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    }
    entry = { key, refs: 0, value: null, removed: false, controller: new AbortController() };
    entries.set(key, entry);
    entry.pending = Promise.resolve()
      .then(() => {
        entry.controller.signal.throwIfAborted();
        return load(input, entry.controller.signal);
      })
      .then((value) => {
        if (
          !value ||
          typeof value.dispose !== "function" ||
          !Number.isSafeInteger(value.bytes) ||
          value.bytes < 0
        ) {
          value?.dispose?.();
          throw Error("invalid immutable model resource");
        }
        if (disposed || entry.removed) {
          value.dispose();
          throw Error("immutable model cache disposed during load");
        }
        entry.value = value;
        bytes += value.bytes;
        trim(entry);
        return value;
      })
      .catch((error) => {
        remove(entry);
        throw error;
      });
    return entry;
  };
  return {
    async get(key, input) {
      return entryFor(key, input).pending;
    },
    async acquire(key, input, signal) {
      signal?.throwIfAborted();
      const entry = entryFor(key, input);
      entry.refs++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        entry.refs--;
        if (!entry.refs && (!entry.value || disposed)) remove(entry);
        else trim();
      };
      try {
        const value = await (signal
          ? new Promise((resolve, reject) => {
              const abort = () => {
                release();
                reject(signal.reason);
              };
              signal.addEventListener("abort", abort, { once: true });
              const done = () => signal.removeEventListener("abort", abort);
              entry.pending.then(
                (value) => {
                  done();
                  resolve(value);
                },
                (error) => {
                  done();
                  reject(error);
                },
              );
              if (signal.aborted) abort();
            })
          : entry.pending);
        signal?.throwIfAborted();
        return {
          ...value,
          dispose: release,
        };
      } catch (error) {
        release();
        throw error;
      }
    },
    stats() {
      return {
        entries: entries.size,
        bytes,
        leases: [...entries.values()].reduce((n, e) => n + e.refs, 0),
        pending: [...entries.values()].filter((e) => !e.value).length,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const entry of [...entries.values()]) if (!entry.refs) remove(entry);
    },
  };
}
