import { SEARCH_PROJECTION_VERSION, searchFoldProofValid } from "./search-projection.mjs";
export const SEARCH_SEED_TREE_ENCODING = "search-seed-tree-v1";
export const SEARCH_SEED_TREE_ROWS = 2048;
export const SEARCH_SEED_TREE_BYTES = 512 * 1024;
export const SEARCH_SEED_TREE_FANOUT = 16;
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const invalid = () => Error("invalid search seed tree");
const encoder = new TextEncoder();
export const seedTreeRow = (row) => JSON.stringify(row).replaceAll("<", "\\u003c");
// Validation visits every row on a cold page. Reuse a small UTF-8 destination
// instead of allocating one buffer per row; oversized rows keep the same path.
const rowBytesScratch = new Uint8Array(64 * 1024);
export const seedTreeRowBytes = (row) => {
  const text = seedTreeRow(row);
  return typeof encoder.encodeInto === "function" && text.length * 3 <= rowBytesScratch.length
    ? encoder.encodeInto(text, rowBytesScratch).written
    : encoder.encode(text).length;
};
export const seedTreeFile = (body) => {
  if (!hash(body)) throw invalid();
  return "search-seeds/" + body + ".bin";
};
export function checkSeedTreeReference(ref) {
  if (!hash(ref?.body) || !natural(ref.count) || !ref.count || !natural(ref.bytes) || !natural(ref.height))
    throw invalid();
  return ref;
}
export function checkSeedTree(header) {
  if (
    header?.version !== 1 ||
    header.kind !== "page-search-seed-tree" ||
    header.projection !== SEARCH_PROJECTION_VERSION ||
    !hash(header.metadata) ||
    !hash(header.sections) ||
    !natural(header.bytes) ||
    !header.bytes ||
    !natural(header.count) ||
    !header.count ||
    checkSeedTreeReference(header.root).count !== header.count
  )
    throw invalid();
  return header;
}
export function checkSeedTreeNode(node, ref, from) {
  checkSeedTreeReference(ref);
  if (node?.version !== 1 || node.from !== from || node.count !== ref.count) throw invalid();
  if (node.kind === "page-search-seed-rows") {
    if (
      ref.height !== 0 ||
      !Array.isArray(node.rows) ||
      node.rows.length !== ref.count ||
      node.rows.some(
        (row) =>
          typeof row?.id !== "string" ||
          typeof row.txt !== "string" ||
          (row.folds !== undefined && !searchFoldProofValid(row.folds)),
      ) ||
      node.rows.reduce((sum, row) => sum + seedTreeRowBytes(row), 0) !== ref.bytes
    )
      throw invalid();
  } else if (node.kind === "page-search-seed-branch") {
    if (
      !Array.isArray(node.children) ||
      node.children.length < 2 ||
      node.children.length > SEARCH_SEED_TREE_FANOUT
    )
      throw invalid();
    for (const child of node.children) checkSeedTreeReference(child);
    if (
      node.children.reduce((sum, child) => sum + child.count, 0) !== ref.count ||
      node.children.reduce((sum, child) => sum + child.bytes, 0) !== ref.bytes ||
      1 + Math.max(...node.children.map((child) => child.height)) !== ref.height
    )
      throw invalid();
  } else throw invalid();
  return node;
}
export function checkSeedTreeMetadata(metadata, header) {
  if (
    metadata?.version !== 1 ||
    metadata.kind !== "page-search-seed-metadata" ||
    metadata.seed?.v !== 2 ||
    metadata.seed.projection !== header.projection ||
    !Array.isArray(metadata.seed.sections) ||
    Object.hasOwn(metadata.seed, "b")
  )
    throw invalid();
  const prefix = JSON.stringify(metadata.seed).replaceAll("<", "\\u003c").slice(0, -1) + ',"b":[';
  if (encoder.encode(prefix).length + header.root.bytes + Math.max(0, header.count - 1) + 2 !== header.bytes)
    throw invalid();
  return metadata.seed;
}
function completeSeed(metadata, pages, header) {
  checkSeedTreeMetadata(metadata, header);
  const rows = [];
  let from = 0;
  for (const page of pages.sort((a, b) => a.from - b.from)) {
    if (page.from !== from) throw invalid();
    for (const row of page.rows) {
      if (!natural(row.s) || row.s >= metadata.seed.sections.length) throw invalid();
      rows.push(row);
    }
    from += page.rows.length;
  }
  if (from !== header.count) throw invalid();
  return { ...metadata.seed, b: rows };
}
export function readSearchSeedTree(header, read) {
  checkSeedTree(header);
  const pages = [];
  const visit = (ref, from) => {
    const node = checkSeedTreeNode(read(ref.body), ref, from);
    if (node.rows) pages.push({ from, rows: node.rows });
    else {
      let at = from;
      for (const child of node.children) {
        visit(child, at);
        at += child.count;
      }
    }
  };
  const metadata = read(header.metadata);
  visit(header.root, 0);
  return completeSeed(metadata, pages, header);
}
/** Ordered leaves share a bounded DFS frontier and up to eight reads by default.
 * Consumers can retire each page without materializing a whole tree of refs
 * or decoded rows. Returning early cancels and drains this iterator's reads.
 * @param {{ signal?: AbortSignal, readAhead?: number }} [options]
 */
export async function* readSearchSeedPagesAsync(header, read, options = {}) {
  const { signal, readAhead = 8 } = options;
  checkSeedTree(header);
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const lifetime = controller.signal;
  const settled = (task) =>
    Promise.resolve()
      .then(task)
      .then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error }),
      );
  const unwrap = (result) => {
    lifetime.throwIfAborted();
    if (!result.ok) throw result.error;
    return result.value;
  };
  const metadata = settled(async () => checkSeedTreeMetadata(await read(header.metadata, lifetime), header));
  const frontier = [{ ref: header.root, from: 0 }];
  const pending = [];
  let from = 0;
  try {
    while (frontier.length || pending.length) {
      while (frontier.length && pending.length < readAhead) {
        lifetime.throwIfAborted();
        const entry = frontier.pop();
        const load = () => read(entry.ref.body, lifetime);
        if (entry.ref.height === 0) {
          pending.push(settled(async () => checkSeedTreeNode(await load(), entry.ref, entry.from)));
        } else {
          const node = checkSeedTreeNode(await load(), entry.ref, entry.from);
          let at = entry.from + node.count;
          for (let i = node.children.length - 1; i >= 0; i--) {
            const ref = node.children[i];
            at -= ref.count;
            frontier.push({ ref, from: at });
          }
        }
      }
      const node = unwrap(await pending.shift());
      const seed = unwrap(await metadata);
      if (node.from !== from || node.rows.some((row) => !natural(row.s) || row.s >= seed.sections.length))
        throw invalid();
      from += node.count;
      yield { from: node.from, rows: node.rows, seed };
    }
    if (from !== header.count) throw invalid();
  } finally {
    controller.abort();
    signal?.removeEventListener("abort", abort);
    await Promise.all([metadata, ...pending]);
  }
}
