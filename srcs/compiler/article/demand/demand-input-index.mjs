/** Producer routing is an authenticated keyed view of the same contribution
 * tree. Routing never grants membership: requested occurrences are proved by
 * their actual graph paths before any producer is read. */
import { IndexTree } from "../../index/index-tree.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
const limits = Object.freeze({ maxEntries: 32, maxBytes: 16384, inlineBytes: 4096 });
const hash = /^[a-f0-9]{64}$/u,
  integer = (value) => Number.isSafeInteger(value) && value >= 0;
const invalid = (message, cause) =>
  Object.assign(Error(message, { cause }), { code: "DEVELOPMENT_DEMAND_INVALID" });
const directories = new Map();
let residentBytes = 0;
const groups = (rows) => {
  const values = new Map();
  for (const [ordinal, input] of rows) {
    const found = values.get(input) ?? [];
    found.push(ordinal);
    values.set(input, found);
  }
  return values;
};
export async function saveDemandInputIndex(store, rows, work, { identity } = {}) {
  const values = groups(rows);
  work.demandInputIndexOccurrencesVisited = (work.demandInputIndexOccurrencesVisited ?? 0) + rows.length;
  const key = identity && store.root + "\0" + identity,
    before = key && directories.get(key),
    edits = [];
  for (const [input, ordinals] of values) {
    const old = before?.rows.get(input);
    work.demandInputIndexRowsCompared = (work.demandInputIndexRowsCompared ?? 0) + 1;
    if (!old || old.length !== ordinals.length || old.some((at, i) => at !== ordinals[i]))
      edits.push([input, ordinals]);
  }
  if (before)
    for (const input of before.rows.keys()) {
      work.demandInputIndexRowsCompared++;
      if (!values.has(input)) edits.push([input]);
    }
  const tracked = {
    get: async (name) => {
      const bytes = await store.get(name);
      if (!bytes)
        throw Object.assign(Error("missing input index object"), { code: "DEMAND_INPUT_INDEX_MISSING" });
      work.demandInputIndexNodesRead = (work.demandInputIndexNodesRead ?? 0) + 1;
      work.demandInputIndexBytesRead = (work.demandInputIndexBytesRead ?? 0) + bytes.length;
      return bytes;
    },
    put: async (bytes) => {
      const body = await store.put(bytes);
      work.demandInputIndexNodesWritten = (work.demandInputIndexNodesWritten ?? 0) + 1;
      work.demandInputIndexBytesWritten = (work.demandInputIndexBytesWritten ?? 0) + Buffer.byteLength(bytes);
      return body;
    },
  };
  const tree = new IndexTree(tracked, limits);
  let root;
  if (before && !edits.length) root = before.reference.root;
  else
    try {
      ({ root } = await tree.apply(before?.reference.root ?? null, edits));
    } catch (error) {
      if (error.code !== "DEMAND_INPUT_INDEX_MISSING") throw error;
      // The current capture supplies all rows, so missing derived index bytes can
      // be rebuilt without trusting the missing predecessor or inventing inputs.
      work.demandInputIndexRepairs = (work.demandInputIndexRepairs ?? 0) + 1;
      ({ root } = await tree.apply(null, [...values]));
    }
  const reference = { version: 1, root, count: values.size, occurrences: rows.length };
  const charge = values.size * 256 + rows.length * 8;
  if (key && charge <= 64 * 2 ** 20) {
    if (before) {
      residentBytes -= before.charge;
      directories.delete(key);
    }
    while (directories.size && (directories.size >= 8 || residentBytes + charge > 64 * 2 ** 20)) {
      const first = directories.keys().next().value;
      residentBytes -= directories.get(first).charge;
      directories.delete(first);
    }
    directories.set(key, { rows: values, reference, charge });
    residentBytes += charge;
  }
  return reference;
}
export async function openDemandInputIndex(store, reference, total, work, { signal } = {}) {
  if (
    reference?.version !== 1 ||
    !integer(reference.count) ||
    !integer(reference.occurrences) ||
    reference.occurrences < reference.count ||
    reference.occurrences > total ||
    (reference.count === 0 ? reference.root !== null : reference.root?.count !== reference.count)
  )
    throw invalid("invalid draft input index");
  const tracked = {
    get: async (name) => {
      const bytes = await store.get(name);
      work.demandInputIndexNodesRead = (work.demandInputIndexNodesRead ?? 0) + 1;
      work.demandInputIndexBytesRead = (work.demandInputIndexBytesRead ?? 0) + (bytes?.length ?? 0);
      return bytes;
    },
  };
  const tree = new IndexTree(tracked, limits),
    cache = new Map(),
    knownInputs = new Set();
  let retained = 0;
  const check = (input, ordinals) => {
    if (
      !hash.test(input) ||
      !Array.isArray(ordinals) ||
      !ordinals.length ||
      ordinals.some((at, i) => !integer(at) || at >= total || (i > 0 && at <= ordinals[i - 1]))
    )
      throw invalid("invalid draft producer occurrences");
    return immutable(ordinals);
  };
  const run = async (operation, signal) => {
    signal?.throwIfAborted();
    try {
      const result = await operation();
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code) throw error;
      throw invalid("invalid draft input index: " + error.message, error);
    }
  };
  await run(() => tree.inspect(reference.root), signal);
  const get = async (input, { signal } = {}) => {
    signal?.throwIfAborted();
    if (!hash.test(input)) return undefined;
    const known = cache.get(input);
    if (known) {
      cache.delete(input);
      cache.set(input, known);
      return known.value;
    }
    const rows = await run(() => tree.getMany(reference.root, [input]), signal),
      value = rows.get(input);
    if (value === undefined) return undefined;
    const captured = check(input, value),
      charge = 128 + captured.length * 8;
    knownInputs.add(input);
    if (charge <= 512 * 2 ** 10) {
      const raced = cache.get(input);
      if (raced) {
        retained -= raced.charge;
        cache.delete(input);
      }
      while (cache.size && (cache.size >= 128 || retained + charge > 512 * 2 ** 10)) {
        const first = cache.keys().next().value;
        retained -= cache.get(first).charge;
        cache.delete(first);
      }
      cache.set(input, { value: captured, charge });
      retained += charge;
    }
    return captured;
  };
  const entries = async ({ signal } = {}) => {
    const rows = await run(() => tree.entries(reference.root), signal);
    if (rows.length !== reference.count) throw invalid("draft input index count differs");
    let occurrences = 0;
    for (const [input, ordinals] of rows) {
      check(input, ordinals);
      occurrences += ordinals.length;
    }
    if (occurrences !== reference.occurrences) throw invalid("draft input occurrence count differs");
    return rows;
  };
  return Object.freeze({
    size: reference.count,
    get,
    known: (input) => knownInputs.has(input),
    has: async (input, options) => Boolean(await get(input, options)),
    keys: async (options) =>
      (await entries(options)).sort((a, b) => a[1][0] - b[1][0]).map(([input]) => input),
    async verify(rows, options) {
      const actual = await entries(options),
        expected = [...groups(rows)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw invalid("draft pending directory mismatch");
    },
  });
}

/** Accepted results retire inputs locally; the immutable routing index stays
 * available for repeated demand and late/cancelled-result validation. */
export class PendingDemandInputs {
  constructor(directory) {
    this.directory = directory;
    this.retired = new Set();
  }
  get size() {
    return this.directory.size - this.retired.size;
  }
  delete(input) {
    if (!this.directory.known(input) || this.retired.has(input)) return false;
    this.retired.add(input);
    return true;
  }
  async keys(options) {
    return (await this.directory.keys(options)).filter((input) => !this.retired.has(input));
  }
}
