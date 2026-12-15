/** Closed-paragraph wire edit: caller has already completed the
 * directory's unique old-hash/new-absence replacement proof. This does not mint
 * a native search/article certificate or accept arbitrary ID collisions. */
import { canonical, digest } from "../../storage/content-identity.mjs";
const MAX_ROWS = 128,
  MAX_BYTES = 128 * 1024,
  MAX_DEPTH = 256,
  hash = /^[a-f0-9]{64}$/u;
const invalid = () => Error("missing/corrupt search projection tree");
const validRef = (ref) =>
  ref === null || (ref && hash.test(ref.body) && Number.isSafeInteger(ref.count) && ref.count > 0);
const count = (root) => root?.count ?? 0;
const rowValid = (row) => row && typeof row.id === "string" && row.id && typeof row.txt === "string";
export async function spliceStoredParagraphSearch({
  store,
  projection,
  index,
  before,
  after,
  sections,
  expectedCount,
  signal,
  onWork,
}) {
  const { id: _oldId, txt: _oldText, ...oldFacts } = before,
    { id: _newId, txt: _newText, ...newFacts } = after;
  if (canonical(oldFacts) !== canonical(newFacts)) throw invalid();
  return spliceStoredSearchRange({
    store,
    projection,
    index,
    before: [before],
    after: [after],
    sections,
    expectedCount,
    signal,
    onWork,
  });
}
export async function spliceStoredSearchRange({
  store,
  projection,
  index,
  before,
  after,
  sections,
  expectedCount,
  signal,
  onWork,
}) {
  const work = {
    cowReads: 0,
    cowReadBytes: 0,
    cowRowsDecoded: 0,
    cowRowsEncoded: 0,
    cowWrites: 0,
    cowWriteBytes: 0,
  };
  const get = async (body) => {
    signal?.throwIfAborted();
    const b = await store.get(body);
    if (!b) throw invalid();
    work.cowReads++;
    work.cowReadBytes += b.length;
    return b;
  };
  if (
    projection.storage !== 2 ||
    !hash.test(projection.body) ||
    !Array.isArray(before) ||
    !Array.isArray(after) ||
    !before.every(rowValid) ||
    !after.every(rowValid)
  )
    throw invalid();
  before = JSON.parse(canonical(before));
  after = JSON.parse(canonical(after));
  const header = JSON.parse(await get(projection.body));
  if (
    header.format !== 2 ||
    !Number.isSafeInteger(header.count) ||
    header.count < 1 ||
    !validRef(header.root) ||
    count(header.root) !== header.count ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index + before.length > header.count
  )
    throw invalid();
  if (header.count !== expectedCount || canonical(header.sections) !== canonical(sections)) throw invalid();
  const cached = new Map(),
    pending = new Map();
  const lazy = (ref) => (ref ? { reference: ref, count: ref.count } : null);
  const entry = (row) => {
    if (!rowValid(row)) throw invalid();
    return { row, priority: digest(row.id) };
  };
  const node = (e, left = null, right = null) => ({
    entry: e,
    left,
    right,
    count: count(left) + 1 + count(right),
  });
  const earlier = (a, b) => a.priority < b.priority || (a.priority === b.priority && a.row.id < b.row.id);
  const mergeDecoded = (a, b) =>
    !a
      ? b
      : !b
        ? a
        : earlier(a.entry, b.entry)
          ? node(a.entry, a.left, mergeDecoded(a.right, b))
          : node(b.entry, mergeDecoded(a, b.left), b.right);
  const load = async (root) => {
    if (!root?.reference) return root;
    if (cached.has(root.reference.body)) {
      const known = cached.get(root.reference.body);
      if (known.count !== root.count) throw invalid();
      return known;
    }
    const value = JSON.parse(await get(root.reference.body));
    let decoded;
    if (value?.version !== 1) throw invalid();
    if (value.kind === "search-record-leaf") {
      if (!Array.isArray(value.rows) || value.rows.length !== root.count || root.count > MAX_ROWS)
        throw invalid();
      const ids = new Set();
      decoded = null;
      for (const row of value.rows) {
        if (ids.has(row.id)) throw invalid();
        ids.add(row.id);
        decoded = mergeDecoded(decoded, node(entry(row)));
        work.cowRowsDecoded++;
      }
    } else if (value.kind === "search-record-node") {
      if (
        !validRef(value.left) ||
        !validRef(value.right) ||
        count(value.left) + 1 + count(value.right) !== root.count
      )
        throw invalid();
      decoded = node(entry(value.row), lazy(value.left), lazy(value.right));
      work.cowRowsDecoded++;
    } else throw invalid();
    cached.set(root.reference.body, decoded);
    return decoded;
  };
  const split = async (root, n, depth = 0) => {
    if (!root) return [null, null];
    if (depth > MAX_DEPTH) throw invalid();
    if (n === 0) return [null, root];
    if (n === root.count) return [root, null];
    root = await load(root);
    const left = count(root.left);
    if (n <= left) {
      const [a, b] = await split(root.left, n, depth + 1);
      return [a, node(root.entry, b, root.right)];
    }
    const [a, b] = await split(root.right, n - left - 1, depth + 1);
    return [node(root.entry, root.left, a), b];
  };
  const merge = async (a, b, depth = 0) => {
    if (!a) return b;
    if (!b) return a;
    if (depth > MAX_DEPTH) throw invalid();
    const left = await load(a),
      right = await load(b);
    return earlier(left.entry, right.entry)
      ? node(left.entry, left.left, await merge(left.right, b, depth + 1))
      : node(right.entry, await merge(a, right.left, depth + 1), right.right);
  };
  const rows = async (root, out, depth = 0) => {
    if (!root) return;
    if (depth > MAX_DEPTH) throw invalid();
    root = await load(root);
    await rows(root.left, out, depth + 1);
    out.push(root.entry.row);
    await rows(root.right, out, depth + 1);
  };
  const persist = async (root, depth = 0) => {
    if (!root) return null;
    if (depth > MAX_DEPTH) throw invalid();
    if (root.reference) return root.reference;
    let value;
    if (root.count <= MAX_ROWS) {
      const values = [];
      await rows(root, values);
      const bytes = values.reduce((n, row) => n + Buffer.byteLength(canonical(row)), 0);
      if (bytes <= MAX_BYTES || values.length === 1)
        value = { version: 1, kind: "search-record-leaf", rows: values };
    }
    if (!value)
      value = {
        version: 1,
        kind: "search-record-node",
        left: await persist(root.left, depth + 1),
        row: root.entry.row,
        right: await persist(root.right, depth + 1),
      };
    const raw = canonical(value),
      body = digest(raw);
    pending.set(body, raw);
    work.cowRowsEncoded += value.rows?.length ?? 1;
    return { body, count: root.count };
  };
  const [left, tail] = await split(lazy(header.root), index),
    [selected, right] = await split(tail, before.length);
  const values = [];
  await rows(selected, values);
  if (canonical(values) !== canonical(before)) throw invalid();
  let inserted = null;
  for (const row of after) inserted = mergeDecoded(inserted, node(entry(row)));
  const root = await merge(await merge(left, inserted), right),
    nextCount = header.count - before.length + after.length;
  const reference = await persist(root),
    raw = canonical({ ...header, count: nextCount, root: reference }),
    body = digest(raw);
  pending.set(body, raw);
  for (const [expected, value] of pending) {
    signal?.throwIfAborted();
    if ((await store.put(value)) !== expected) throw Error("search projection CAS mismatch");
    work.cowWrites++;
    work.cowWriteBytes += Buffer.byteLength(value);
  }
  signal?.throwIfAborted();
  onWork?.(work);
  return {
    relative: projection.relative,
    version: undefined,
    body,
    storage: 2,
    title: nextCount ? (header.t ?? projection.relative) : null,
    sources: projection.sources,
    indexed: Boolean(nextCount),
    blockCount: nextCount,
  };
}
