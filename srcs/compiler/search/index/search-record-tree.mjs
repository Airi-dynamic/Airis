import { canonical, digest } from "../../storage/content-identity.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { ioConcurrency } from "../../execution/execution-access.mjs";
import { nativeSearchProjectionPlan } from "../projection/search-projection-plan.mjs";
import { compactSearchBlock } from "../projection/page-search-record.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";

// A deterministic Cartesian sequence: row order is semantic; a digest of the
// public occurrence ID only determines tree shape. Thus an independent clean
// capture/recovery has the same CAS root as an edited native contribution tree.
// Small subtrees are packed together at persistence, not one file per row.
const MAX_ROWS = 128,
  MAX_BYTES = 128 * 1024,
  MAX_DEPTH = 256;
const nativeRoots = new WeakMap(),
  persisted = new WeakMap(),
  EMPTY = Object.freeze([]);
const count = (node) => node?.count ?? 0;
const sourcesOf = (row) => (typeof row.source === "string" && row.source ? [row.source] : []);
const sourcesUnion = (a, b) => {
  if (!a.length) return b;
  if (!b.length) return a;
  const out = [];
  let i = 0,
    j = 0;
  while (i < a.length || j < b.length) {
    const x = i < a.length && (j === b.length || a[i] < b[j]) ? a[i++] : b[j++];
    if (out.at(-1) !== x) out.push(x);
  }
  return Object.freeze(out);
};
function node(row, left = null, right = null, entry = null) {
  entry ??= Object.freeze({
    row,
    priority: digest(row.id),
    bytes: Buffer.byteLength(canonical(row)),
    sources: Object.freeze(sourcesOf(row)),
  });
  return Object.freeze({
    entry,
    left,
    right,
    count: count(left) + 1 + count(right),
    bytes: (left?.bytes ?? 0) + entry.bytes + (right?.bytes ?? 0),
    sources: sourcesUnion(sourcesUnion(left?.sources ?? EMPTY, entry.sources), right?.sources ?? EMPTY),
  });
}
function merge(left, right, depth = 0) {
  if (!left) return right;
  if (!right) return left;
  if (depth > MAX_DEPTH) throw Error("search sequence depth exceeds supported bound");
  const a = left.entry,
    b = right.entry;
  return a.priority < b.priority || (a.priority === b.priority && a.row.id < b.row.id)
    ? node(a.row, left.left, merge(left.right, right, depth + 1), a)
    : node(b.row, merge(left, right.left, depth + 1), right.right, b);
}
function fromRows(rows, work) {
  let root = null;
  const ids = new Set();
  for (const row of rows) {
    if (typeof row.id !== "string" || !row.id || ids.has(row.id) || typeof row.txt !== "string")
      throw Error("invalid search tree row");
    ids.add(row.id);
    // Own the JSON value before any asynchronous publication. Recovery may be
    // supplied a mutable plain projection, unlike the immutable native input.
    const encoded = canonical(row),
      owned = immutable(JSON.parse(encoded));
    const entry = Object.freeze({
      row: owned,
      priority: digest(owned.id),
      bytes: Buffer.byteLength(encoded),
      sources: Object.freeze(sourcesOf(owned)),
    });
    root = merge(root, node(owned, null, null, entry));
    work.searchTreeRowsCaptured++;
  }
  return root;
}
export function searchRecordTree(page, work) {
  const plan = nativeSearchProjectionPlan(page);
  if (!plan) return fromRows(page.blocks, work);
  const visit = (current) => {
    if (!current) return null;
    work.searchTreePlanNodesVisited++;
    const old = nativeRoots.get(current.indexIdentity);
    if (old !== undefined) {
      work.searchTreePlanNodesReused++;
      return old;
    }
    const value = current.left
      ? merge(visit(current.left), visit(current.right))
      : fromRows(current.value.projected.map(compactSearchBlock), work);
    nativeRoots.set(current.indexIdentity, value);
    return value;
  };
  return visit(plan.compactRoot ?? plan.root);
}
function* rows(root) {
  if (!root) return;
  yield* rows(root.left);
  yield root.entry.row;
  yield* rows(root.right);
}
export const newSearchTreeWork = () => ({
  searchTreePlanNodesVisited: 0,
  searchTreePlanNodesReused: 0,
  searchTreeRowsCaptured: 0,
  searchTreeNodesWritten: 0,
  searchTreeNodesReused: 0,
  searchTreeEncodedBytes: 0,
});
export async function persistSearchRecordTree(store, root, work, { force = false, signal } = {}) {
  const pending = new Map(),
    publications = [],
    staged = new WeakMap();
  const destination = store.root ?? store;
  const save = (current) => {
    signal?.throwIfAborted();
    if (!current) return null;
    // Each wrapper for the same CAS destination shares native witnesses.
    const saved = !force && (persisted.get(current)?.get(destination) ?? staged.get(current));
    if (saved) {
      work.searchTreeNodesReused++;
      return saved;
    }
    const value =
      (current.count <= MAX_ROWS && current.bytes <= MAX_BYTES) || current.count === 1
        ? { version: 1, kind: "search-record-leaf", rows: [...rows(current)] }
        : {
            version: 1,
            kind: "search-record-node",
            left: save(current.left),
            row: current.entry.row,
            right: save(current.right),
          };
    const bytes = canonical(value);
    const reference = Object.freeze({ body: digest(bytes), count: current.count });
    if (!pending.has(reference.body)) pending.set(reference.body, bytes);
    publications.push({ current, reference, bytes: Buffer.byteLength(bytes) });
    staged.set(current, reference);
    return reference;
  };
  // Child addresses depend on immutable bytes, not filesystem completion.
  // Keep publication bounded and drain every started write before returning.
  const reference = save(root);
  if (pending.size)
    await mapBoundedIO(
      [...pending.values()],
      ioConcurrency(pending.size),
      async (bytes) => {
        signal?.throwIfAborted();
        await store.put(bytes);
        signal?.throwIfAborted();
      },
      { signal },
    );
  signal?.throwIfAborted();
  for (const publication of publications) {
    let stores = persisted.get(publication.current);
    if (!stores) {
      stores = new Map();
      persisted.set(publication.current, stores);
    }
    if (stores.size >= 4) stores.delete(stores.keys().next().value);
    stores.set(destination, publication.reference);
    work.searchTreeNodesWritten++;
    work.searchTreeEncodedBytes += publication.bytes;
  }
  return reference;
}
const hash = /^[a-f0-9]{64}$/u;
const validRef = (ref) =>
  ref === null || (ref && hash.test(ref.body) && Number.isSafeInteger(ref.count) && ref.count > 0);
const invalid = () => Error("missing/corrupt search projection tree");
// One process-wide read frontier covers concurrent projections and stores.
// A node operation never holds its IO slot while awaiting a child or repair.
const treeReads = new Set();
let activeTreeReads = 0;
const earlier = (a, b) => !b || a.from < b.from || (a.from === b.from && a.depth < b.depth);
function finishTreeRead(job) {
  if (job.pending.length || job.active) return;
  treeReads.delete(job);
  job.signal?.removeEventListener("abort", job.abort);
  try {
    job.signal?.throwIfAborted();
    if (job.failure) throw job.failure.error;
    if (job.filled !== job.expectedCount) throw invalid();
    const out = [];
    // Pages are allocated only for rows actually received, never count-sized
    // or huge-ordinal-sized storage nominated by an untrusted root descriptor.
    for (let from = 0; from < job.filled; from += MAX_ROWS) {
      const key = from / MAX_ROWS,
        page = job.pages.get(key),
        size = Math.min(MAX_ROWS, job.filled - from);
      if (!page || page.length !== size) throw invalid();
      for (let at = 0; at < size; at++) {
        if (page[at] === undefined) throw invalid();
        out.push(page[at]);
      }
      job.pages.delete(key);
    }
    job.resolve(out);
  } catch (error) {
    job.reject(error);
  } finally {
    job.pages.clear();
    job.ids.clear();
    job.pending.length = 0;
  }
}
function failTreeRead(job, position, error) {
  if (earlier(position, job.failure)) job.failure = { ...position, error };
}
function addTreeRow(job, row, at) {
  const position = { from: at, depth: Infinity };
  if (
    !row ||
    typeof row.id !== "string" ||
    !row.id ||
    typeof row.txt !== "string" ||
    at >= job.expectedCount
  ) {
    failTreeRead(job, position, invalid());
    return;
  }
  const prior = job.ids.get(row.id);
  if (prior !== undefined) {
    // In-order authority belongs to the second occurrence, irrespective of
    // which read completed first. Retain the smallest ordinal for later hits.
    failTreeRead(job, { from: Math.max(prior, at), depth: Infinity }, invalid());
    if (at < prior) job.ids.set(row.id, at);
  } else job.ids.set(row.id, at);
  if (!earlier(position, job.failure)) return;
  const key = Math.floor(at / MAX_ROWS),
    offset = at % MAX_ROWS;
  let page = job.pages.get(key);
  if (!page) {
    page = [];
    job.pages.set(key, page);
  }
  if (page[offset] !== undefined) {
    failTreeRead(job, position, invalid());
    return;
  }
  page[offset] = row;
  job.filled++;
}
async function readTreeNode(job, task) {
  job.signal?.throwIfAborted();
  const { ref, from, depth, ancestors } = task;
  if (depth > MAX_DEPTH) throw invalid();
  for (let parent = ancestors; parent; parent = parent.parent) if (parent.body === ref.body) throw invalid();
  const bytes = await job.store.get(ref.body);
  job.signal?.throwIfAborted();
  if (!bytes) throw Object.assign(invalid(), { code: "SEARCH_PROJECTION_UNAVAILABLE" });
  let value;
  try {
    value = JSON.parse(bytes);
  } catch {
    throw invalid();
  }
  if (value?.version !== 1) throw invalid();
  if (value.kind === "search-record-leaf") {
    if (!Array.isArray(value.rows) || value.rows.length !== ref.count || ref.count > MAX_ROWS)
      throw invalid();
    for (let at = 0; at < value.rows.length; at++) addTreeRow(job, value.rows[at], from + at);
  } else if (value.kind === "search-record-node") {
    if (
      !validRef(value.left) ||
      !validRef(value.right) ||
      (value.left?.count ?? 0) + 1 + (value.right?.count ?? 0) !== ref.count
    )
      throw invalid();
    const middle = from + (value.left?.count ?? 0),
      parent = { body: ref.body, parent: ancestors };
    addTreeRow(job, value.row, middle);
    // DFS stack, not a breadth-sized list or an unbounded recursive Promise
    // fanout. Existing path/count bounds remain the exact format contract.
    if (value.right)
      job.pending.push({ ref: value.right, from: middle + 1, depth: depth + 1, ancestors: parent });
    if (value.left) job.pending.push({ ref: value.left, from, depth: depth + 1, ancestors: parent });
  } else throw invalid();
}
function pumpTreeReads() {
  const limit = ioConcurrency();
  while (activeTreeReads < limit) {
    let chosen, task;
    // Rotate tree owners so another document does not multiply the process
    // IO bound or inherit this tree's cancellation/failure.
    for (let remaining = treeReads.size; remaining && treeReads.size; remaining--) {
      const job = treeReads.values().next().value;
      treeReads.delete(job);
      treeReads.add(job);
      if (job.signal?.aborted) job.pending.length = 0;
      if (job.active >= job.limit) continue;
      while (job.pending.length) {
        const candidate = job.pending.pop();
        // Structural errors precede rows at the same ordinal; shallower
        // ancestors precede descendants. This is original DFS error order.
        if (earlier(candidate, job.failure)) {
          chosen = job;
          task = candidate;
          break;
        }
      }
      if (chosen) break;
      finishTreeRead(job);
    }
    if (!chosen) break;
    const job = chosen;
    activeTreeReads++;
    job.active++;
    Promise.resolve()
      .then(() => readTreeNode(job, task))
      .catch((error) => {
        failTreeRead(job, task, error);
      })
      .finally(() => {
        activeTreeReads--;
        job.active--;
        // Drop only descriptors that cannot precede an already known error.
        // Earlier subtrees may still identify the original missing/error cause.
        if (job.failure) job.pending = job.pending.filter((candidate) => earlier(candidate, job.failure));
        finishTreeRead(job);
        pumpTreeReads();
      });
  }
}
export async function readSearchRecordTree(store, root, expectedCount, { signal } = {}) {
  if (
    !Number.isSafeInteger(expectedCount) ||
    expectedCount < 0 ||
    !validRef(root) ||
    (root?.count ?? 0) !== expectedCount
  )
    throw invalid();
  signal?.throwIfAborted();
  if (!root) return [];
  return new Promise((resolve, reject) => {
    const job = {
      store,
      expectedCount,
      signal,
      resolve,
      reject,
      limit: ioConcurrency(),
      active: 0,
      pending: [{ ref: root, from: 0, depth: 0, ancestors: null }],
      pages: new Map(),
      ids: new Map(),
      filled: 0,
      failure: null,
    };
    job.abort = () => {
      job.pending.length = 0;
      finishTreeRead(job);
      pumpTreeReads();
    };
    signal?.addEventListener("abort", job.abort, { once: true });
    treeReads.add(job);
    pumpTreeReads();
  });
}
