export const OUTPUT_SNAPSHOT = Symbol("compiler output snapshot");
const persistedParts = new WeakMap();
const SHARDS = 256;
function shardOf(key) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
  return (hash >>> 0) % SHARDS;
}
function validateDescriptor(descriptor) {
  if (
    descriptor?.version !== 1 ||
    !Array.isArray(descriptor.shards) ||
    descriptor.shards.length !== SHARDS ||
    descriptor.shards.some(
      (part) => !/^[a-f0-9]{64}$/.test(part?.hash) || !Number.isSafeInteger(part.bytes) || part.bytes < 2,
    )
  )
    throw Error("invalid output snapshot descriptor");
}
async function readPart(store, ref, index) {
  const bytes = await store.get(ref.hash);
  if (!bytes || bytes.length !== ref.bytes) throw Error("missing/corrupt output snapshot part");
  const value = JSON.parse(bytes);
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => shardOf(key) !== index || typeof value[key] !== "string")
  )
    throw Error("invalid output snapshot part");
  const part = Object.freeze(Object.assign(Object.create(null), value));
  persistedParts.set(part, new Map([[store.root, ref]]));
  return part;
}

const own = (target, key, value) =>
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });

/** Immutable output lookups. A delta copies only affected hash shards; callers
 * that explicitly enumerate outputs still receive an ordinary frozen record. */
export class OutputSnapshot {
  #shards;
  #record;
  constructor(record, shards) {
    this.#record = record && Object.freeze(record);
    this.#shards = shards;
  }
  get(key) {
    return this.#record
      ? Object.hasOwn(this.#record, key)
        ? this.#record[key]
        : undefined
      : this.#shards[shardOf(key)][key];
  }
  #partition() {
    if (this.#shards) return this.#shards;
    const shards = Array.from({ length: SHARDS }, () => Object.create(null));
    for (const key of Object.keys(this.#record)) shards[shardOf(key)][key] = this.#record[key];
    this.#shards = Object.freeze(shards.map(Object.freeze));
    return this.#shards;
  }
  patch(set, removed) {
    const shards = [...this.#partition()],
      changed = new Map();
    const writable = (key) => {
      const id = shardOf(key);
      if (!changed.has(id)) {
        shards[id] = Object.assign(Object.create(null), shards[id]);
        changed.set(id, shards[id]);
      }
      return shards[id];
    };
    const deleted = new Set(removed);
    for (const key of deleted) if (this.get(key) !== undefined) delete writable(key)[key];
    for (const key of Object.keys(set))
      if (this.get(key) !== set[key] || deleted.has(key)) writable(key)[key] = set[key];
    for (const part of changed.values()) Object.freeze(part);
    return changed.size ? new OutputSnapshot(null, Object.freeze(shards)) : this;
  }

  async persist(store) {
    const shards = this.#partition(),
      refs = [];
    for (let at = 0; at < shards.length; at += 32) {
      const batch = await Promise.allSettled(
        shards.slice(at, at + 32).map(async (part) => {
          let known = persistedParts.get(part);
          if (!known) persistedParts.set(part, (known = new Map()));
          if (!known.has(store.root)) {
            const bytes = Buffer.from(JSON.stringify(part));
            const hash = await store.put(bytes);
            known.set(store.root, { hash, bytes: bytes.length });
          }
          return known.get(store.root);
        }),
      );
      const failure = batch.find((row) => row.status === "rejected");
      if (failure) throw failure.reason;
      refs.push(...batch.map((row) => row.value));
    }
    return { version: 1, shards: refs };
  }
  static async lookup(store, descriptor, key) {
    validateDescriptor(descriptor);
    const index = shardOf(key);
    return (await readPart(store, descriptor.shards[index], index))[key];
  }
  static async read(store, descriptor) {
    validateDescriptor(descriptor);
    const parts = [];
    for (let at = 0; at < SHARDS; at += 32) {
      const batch = await Promise.allSettled(
        descriptor.shards.slice(at, at + 32).map(async (ref, offset) => {
          return readPart(store, ref, at + offset);
        }),
      );
      const failure = batch.find((row) => row.status === "rejected");
      if (failure) throw failure.reason;
      parts.push(...batch.map((row) => row.value));
    }
    return new OutputSnapshot(null, Object.freeze(parts));
  }

  record() {
    if (!this.#record) {
      const record = {};
      for (const part of this.#shards) for (const key of Object.keys(part)) own(record, key, part[key]);
      this.#record = Object.freeze(record);
    }
    return this.#record;
  }
}
