import { AsyncLocalStorage } from "node:async_hooks";
/** A renderer lease may retain values it just published, independently of
 * ContentStore instances. These owned bytes never prove pathname membership. */
const MAX_BYTES = 4 * 2 ** 20,
  MAX_OBJECT_BYTES = MAX_BYTES / 4,
  MAX_ENTRIES = 1024;
export function createRendererProducedBytes() {
  const entries = new Map();
  let bytes = 0;
  const keyOf = (root, hash) => root + ":" + hash;
  const remove = (key) => {
    const value = entries.get(key);
    if (value !== undefined) {
      bytes -= value.length;
      entries.delete(key);
    }
  };
  return Object.freeze({
    read(root, hash) {
      const key = keyOf(root, hash),
        value = entries.get(key);
      if (value === undefined) return undefined;
      entries.delete(key);
      entries.set(key, value);
      // Consumers own their bytes; neither mutation nor a subarray can expose
      // the private producer snapshot to another ContentStore instance.
      return Buffer.from(value);
    },
    remember(root, hash, value) {
      if (value.length > MAX_OBJECT_BYTES) return;
      const key = keyOf(root, hash);
      remove(key);
      while (entries.size && (entries.size >= MAX_ENTRIES || bytes + value.length > MAX_BYTES))
        remove(entries.keys().next().value);
      // A small Buffer.from/subarray may retain a much larger slab/ArrayBuffer.
      // Keep exactly the charged byte range in an independent allocation.
      const snapshot = Buffer.allocUnsafeSlow(value.length);
      value.copy(snapshot);
      entries.set(key, snapshot);
      bytes += snapshot.length;
    },
    clear() {
      entries.clear();
      bytes = 0;
    },
  });
}

// Lifetime belongs to the existing renderer reader lease. Fresh bytes are
// invocation-owned observations, never pathname/existence or GC authority.
const scopes = new AsyncLocalStorage();
export function createRendererProducedByteScope() {
  const state = { live: true, pending: new Set(), produced: createRendererProducedBytes() };
  return Object.freeze({
    run(operation) {
      if (!state.live) throw Error("renderer produced byte scope has finished");
      return scopes.run(state, operation);
    },
    async close() {
      state.live = false;
      await Promise.allSettled([...state.pending]);
      state.produced.clear();
    },
  });
}
export function withRendererProducedBytes(operation) {
  const state = scopes.getStore();
  if (!state) return operation(null);
  if (!state.live) throw Error("renderer produced byte scope has finished");
  const produced = {
    read: (root, hash) => (state.live ? state.produced.read(root, hash) : undefined),
    remember: (root, hash, bytes) => {
      if (state.live) state.produced.remember(root, hash, bytes);
    },
  };
  const pending = operation(produced);
  state.pending.add(pending);
  pending.then(
    () => state.pending.delete(pending),
    () => state.pending.delete(pending),
  );
  return pending;
}
