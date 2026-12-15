import { IndexTree } from "../../index/index-tree.mjs";
import { storageTreeParallelism } from "../../storage/storage-tree-work.mjs";
import { hashText } from "../../../src/shared/search/search-core.mjs";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { SortedIndexTreeWriter } from "../../storage/trees/sorted-index-tree.mjs";

const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const validKey = (value) =>
  typeof value === "string" &&
  /^[0-9a-z]{1,7}$/u.test(value) &&
  parseInt(value, 36) <= 0xffffffff &&
  parseInt(value, 36).toString(36) === value;
const invalid = () =>
  Object.assign(Error("invalid article search hash counts"), { code: "ARTICLE_SEARCH_HASH_COUNTS_INVALID" });
const unsupported = () =>
  Object.assign(Error("article search hash replacement is not local"), {
    code: "ARTICLE_SEARCH_HASH_REPLACEMENT_REQUIRED",
  });
const limits = Object.freeze({ maxEntries: 256, maxBytes: 64 * 1024, inlineBytes: 32 });
const treeFor = (store) => new IndexTree(store, limits, { concurrency: storageTreeParallelism(store) });
const check = (value) => {
  if (
    value?.version !== 1 ||
    value.kind !== "article-search-hash-counts" ||
    !natural(value.rows) ||
    (value.rows === 0 ? value.root !== null : !value.root) ||
    (value.root && (!natural(value.root.count) || value.root.count < 1 || value.root.count > value.rows))
  )
    throw invalid();
  return value;
};

async function saveCounts(store, entries, rows, { signal, aggregate = false } = {}) {
  if (!natural(rows)) throw invalid();
  const counts = new Map();
  let total = 0,
    database,
    directory,
    insert;
  const spill = () => {
    const root = typeof store.root === "string" && path.isAbsolute(store.root) ? store.root : tmpdir();
    mkdirSync(root, { recursive: true });
    directory = mkdtempSync(path.join(root, "article-search-counts-"));
    signal?.throwIfAborted();
    database = new DatabaseSync(path.join(directory, "counts.sqlite"));
    database.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE counts(key TEXT PRIMARY KEY,value INTEGER NOT NULL) WITHOUT ROWID; BEGIN",
    );
    insert = database.prepare(
      aggregate
        ? "INSERT INTO counts VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=counts.value+excluded.value"
        : "INSERT OR IGNORE INTO counts VALUES(?,?)",
    );
    for (const [key, count] of counts) insert.run(key, count);
    counts.clear();
  };
  try {
    for (const [key, count] of entries) {
      signal?.throwIfAborted();
      if (!validKey(key) || !natural(count) || count < 1) throw invalid();
      total += count;
      if (!natural(total)) throw invalid();
      // Capture caller-owned iterables before the first await, as the existing
      // mutation producer does. The spill changes residency, not that boundary.
      if (!database && !counts.has(key) && counts.size >= 4096) spill();
      if (database) {
        if (insert.run(key, count).changes !== 1) throw invalid();
      } else {
        if (!aggregate && counts.has(key)) throw invalid();
        counts.set(key, (counts.get(key) ?? 0) + count);
      }
    }
    if (total !== rows) throw invalid();
    signal?.throwIfAborted();
    const sorted = database
      ? (function* () {
          for (const row of database.prepare("SELECT key,value FROM counts ORDER BY key").iterate()) {
            signal?.throwIfAborted();
            yield [row.key, row.value];
          }
        })()
      : [...counts].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const result = await new SortedIndexTreeWriter(store, limits, { signal }).write(sorted);
    signal?.throwIfAborted();
    return { version: 1, kind: "article-search-hash-counts", rows, root: result.root };
  } finally {
    try {
      database?.close();
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
}

/** Undefined returned by the checked key-range lookup is an absence witness.
 * The caller must distinguish a missing count directory from an absent key. */
export async function readArticleSearchHashCounts(store, state, keys, { signal } = {}) {
  check(state);
  keys = [...keys];
  if (keys.some((key) => !validKey(key))) throw invalid();
  signal?.throwIfAborted();
  const counts = await treeFor(store).getMany(state.root, keys);
  signal?.throwIfAborted();
  for (const count of counts.values())
    if (count !== undefined && (!natural(count) || count < 1 || count > state.rows)) throw invalid();
  return counts;
}

/** Only a unique old hash and an absent new hash leave every other public ID
 * unchanged. Same-hash spelling changes also preserve that unique ID. Hash
 * collisions count as duplicates; exact-text absence cannot replace this check. */
export async function replaceUniqueArticleSearchHash(store, state, before, after, { signal } = {}) {
  check(state);
  const counts = await readArticleSearchHashCounts(store, state, [before, after], { signal });
  if (counts.get(before) !== 1 || (before !== after && counts.get(after) !== undefined)) throw unsupported();
  if (before === after) return state;
  signal?.throwIfAborted();
  const result = await treeFor(store).apply(state.root, [[before], [after, 1]]);
  signal?.throwIfAborted();
  return { ...state, root: result.root };
}

/** This is a closed one-row scope. A caller still has to authenticate/produce
 * the actual unit and its owner placement; this check grants no page authority. */
export function uniqueArticleSearchRowHash(row) {
  if (!row || typeof row.txt !== "string" || typeof row.id !== "string") throw invalid();
  const key = hashText(row.txt);
  if (row.id !== key + "-0") throw unsupported();
  return key;
}

/** Cache retention/audit uses the same codec to consume every count leaf and
 * value, including nodes that a normal two-key absence proof never reads. */
export async function authenticateArticleSearchHashCounts(store, state, { signal } = {}) {
  check(state);
  signal?.throwIfAborted();
  const tree = treeFor(store);
  let total = 0,
    after;
  do {
    signal?.throwIfAborted();
    const page = await tree.range(state.root, { after, limit: 256 });
    signal?.throwIfAborted();
    for (const [key, count] of page.entries) {
      if (!validKey(key) || !natural(count) || count < 1) throw invalid();
      total += count;
      if (!natural(total)) throw invalid();
    }
    after = page.next ?? undefined;
  } while (after !== undefined);
  if (total !== state.rows) throw invalid();
  return state;
}

// A producer snapshot keeps at most four accepted roots from its immediately
// preceding projection. It never retains a chain of old projections or closes
// over the mutable ArticleSearchPlan.#hashes map. Unaccepted/new-store cases
// derive counts from the already owned immutable projection root once.
const snapshots = new WeakMap();
export function captureArticleSearchHashCounts(previous, root, changes, { complete = false } = {}) {
  const before = snapshots.get(previous),
    token = Object.freeze({});
  const values = Object.freeze([...changes].map(([key, count]) => Object.freeze([key, count])));
  snapshots.set(token, {
    root,
    rows: root?.indexRows ?? 0,
    complete,
    changes: values,
    bases: new Map(complete ? [] : (before?.accepted ?? [])),
    accepted: new Map(),
  });
  return token;
}
const remember = (snapshot, key, value) => {
  if (snapshot.accepted.size >= 4) snapshot.accepted.delete(snapshot.accepted.keys().next().value);
  snapshot.accepted.set(key, value);
  // The accepted CAS root replaces this producer's transient capture. A future
  // new destination can derive from its existing immutable owner tree, instead
  // of retaining every full count array/delta for the native page lifetime.
  snapshot.changes = Object.freeze([]);
  snapshot.bases.clear();
  snapshot.complete = false;
  return value;
};
function* projectionGroups(root) {
  if (!root) return;
  if (root.left) {
    yield* projectionGroups(root.left);
    yield* projectionGroups(root.right);
  } else yield root.value;
}
export async function saveProjectionArticleSearchHashCounts(store, token, { signal } = {}) {
  const snapshot = snapshots.get(token);
  if (!snapshot) throw invalid();
  const key = store.root,
    known = snapshot.accepted.get(key);
  if (known) return known;
  signal?.throwIfAborted();
  let result;
  const base = snapshot.bases.get(key);
  if (base) {
    const changes = snapshot.changes.map(([hash, count]) => (count === 0 ? [hash] : [hash, count]));
    const updated = await treeFor(store).apply(base.root, changes);
    result = { version: 1, kind: "article-search-hash-counts", rows: snapshot.rows, root: updated.root };
  } else {
    const entries = snapshot.complete
      ? snapshot.changes
      : (function* () {
          for (const group of projectionGroups(snapshot.root))
            for (const entry of group.raw) yield [entry.hash, 1];
        })();
    result = await saveCounts(store, entries, snapshot.rows, { signal, aggregate: !snapshot.complete });
  }
  signal?.throwIfAborted();
  return remember(snapshot, key, check(result));
}
