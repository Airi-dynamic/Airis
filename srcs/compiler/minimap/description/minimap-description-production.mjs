/** One pinned source page owns these actual producer results. Profile-local
 * consumers use the same complete bound input/producer key, including its
 * placement bindings. Persisted hints never enter this table as produced data.
 * The LRU bounds live objects; immutable spilled descriptions let a later
 * profile restore the same producer result without re-expanding source DOM. */
export function createMinimapDescriptionProduction({ maximumBytes = 32 * 1024 ** 2, store } = {}) {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0)
    throw Error("Invalid native description retention budget");
  const entries = new Map(),
    spilled = new Map();
  let retained = 0;
  const metrics = {
    produced: 0,
    shared: 0,
    reused: 0,
    restored: 0,
    spilled: 0,
    spillFailures: 0,
    peakRetainedBytes: 0,
  };
  const freeze = (value) => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  };
  const retain = async (key, entry, value) => {
    freeze(value);
    if (entries.get(key) !== entry) return value;
    entry.bytes = Buffer.byteLength(JSON.stringify(value));
    entry.value = value;
    retained += entry.bytes;
    const writes = [];
    for (const [id, row] of entries) {
      if (retained <= maximumBytes) break;
      if (row.bytes !== undefined) {
        entries.delete(id);
        retained -= row.bytes;
        if (store && !spilled.has(id)) {
          // The reference is visible before its write completes: another profile
          // joins this exact spill instead of producing the descriptor again.
          const saved = store.put(JSON.stringify(row.value)).catch(() => {
            if (spilled.get(id) === saved) spilled.delete(id);
            metrics.spillFailures++;
            return null;
          });
          spilled.set(id, saved);
          writes.push(saved);
          metrics.spilled++;
        }
        delete row.value;
      }
    }
    metrics.peakRetainedBytes = Math.max(metrics.peakRetainedBytes, retained);
    await Promise.all(writes);
    return value;
  };
  return {
    metrics,
    get(key, produce, owner) {
      let entry = entries.get(key);
      if (entry) {
        metrics[entry.bytes === undefined ? "shared" : "reused"]++;
        entries.delete(key);
        entries.set(key, entry);
        return entry.pending.then((value) => ({ value, local: entry.local && entry.owner === owner }));
      }
      const saved = spilled.get(key);
      entry = { owner, local: !saved };
      entries.set(key, entry);
      if (saved) metrics.restored++;
      else metrics.produced++;
      entry.pending = (
        saved
          ? Promise.resolve(saved).then(async (digest) => {
              const bytes = digest ? await store.get(digest).catch(() => null) : null;
              if (bytes) {
                try {
                  return JSON.parse(bytes);
                } catch {}
              }
              // This spill is a performance hint scoped to the current page. If it
              // becomes unavailable, use the ordinary producer and its usual checks.
              if (spilled.get(key) === saved) spilled.delete(key);
              metrics.produced++;
              entry.local = true;
              return produce();
            })
          : Promise.resolve().then(produce)
      )
        .then((value) => retain(key, entry, value))
        .catch((error) => {
          if (entries.get(key) === entry) {
            entries.delete(key);
            retained -= entry.bytes ?? 0;
          }
          throw error;
        });
      return entry.pending.then((value) => ({ value, local: entry.local && entry.owner === owner }));
    },
    clear() {
      entries.clear();
      spilled.clear();
      retained = 0;
    },
  };
}
