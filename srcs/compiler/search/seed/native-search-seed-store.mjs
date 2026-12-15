/** Public seed blocks follow the current native contribution tree. Unchanged
 * immutable subtrees reuse their physical closure; no whole-seed JSON or frame
 * is assembled for a local edit. These are derived bytes, not native authority. */
import { gzip as gzipCallback } from "node:zlib";
import { promisify } from "node:util";
import { digest, canonical } from "../../storage/content-identity.mjs";
import { encodeSearchSeedPlan, collectEncodedSearchRows } from "./search-seed-plan.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";
import {
  SEARCH_SEED_TREE_ENCODING,
  SEARCH_SEED_TREE_ROWS,
  SEARCH_SEED_TREE_BYTES,
  seedTreeFile,
  seedTreeRowBytes,
  checkSeedTree,
} from "../../../src/shared/search/search-seed-tree.mjs";
import { storageTreeParallelism, storageTreeChildren } from "../../storage/storage-tree-work.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { searchFoldProofValid } from "../../../src/shared/search/search-projection.mjs";
const gzip = promisify(gzipCallback),
  memo = new WeakMap();

export async function storeNativeSearchSeed({ store, projection, minBytes, signal, work = {} }) {
  const encoded = encodeSearchSeedPlan(projection, (event) => Object.assign(work, event));
  if (!encoded || !encoded.root.rows || encoded.bytes <= minBytes) return null;
  return storeEncodedSearchSeed({ store, encoded, signal, work });
}

/** A completed individual contribution may already own its local row array.
 * It uses the same wire producer without inventing a native tree witness. */
export async function storeSearchSeedRows({ store, projection, signal, work = {} }) {
  if (!projection.b.length) return null;
  let metadata = { v: 2, projection: projection.projection, sections: projection.sections },
    body = JSON.stringify(projection.b);
  const proofs = [],
    slots = new Map(),
    shared = projection.b.map(({ folds, ...row }) => {
      if (folds === undefined) return row;
      if (!searchFoldProofValid(folds)) throw Error("Invalid native search disclosure proof");
      const key = JSON.stringify(folds);
      let slot = slots.get(key);
      if (slot === undefined) {
        slot = proofs.length;
        slots.set(key, slot);
        proofs.push(folds);
      }
      return { ...row, foldProof: slot };
    });
  const table = { version: 1, values: proofs },
    compact = proofs.length ? JSON.stringify(shared) : null;
  // References belong to this existing contribution's metadata, which every
  // leaf reader already needs. Old consumers safely retain exact owner-state
  // fallback when an additive reference replaces an inline proof.
  if (compact !== null && compact.length + JSON.stringify(table).length + 14 < body.length) {
    body = compact;
    metadata = { ...metadata, foldProofs: table };
  }
  body = body.replaceAll("<", "\\u003c").slice(1, -1);
  const root = Object.freeze({ rows: projection.b.length, bytes: Buffer.byteLength(body), body }),
    prefix = JSON.stringify(metadata).replaceAll("<", "\\u003c").slice(0, -1) + ',"b":[';
  return storeEncodedSearchSeed({
    store,
    encoded: { root, metadata, bytes: Buffer.byteLength(prefix) + root.bytes + 2 },
    signal,
    work,
  });
}

async function storeEncodedSearchSeed({ store, encoded, signal, work }) {
  const concurrency = store.writeConcurrency ?? 8;
  const publish = async (value) => {
    signal?.throwIfAborted();
    const bytes = wrapPayload(
      await gzip(typeof value === "string" ? value : JSON.stringify(value), { level: 6 }),
    );
    signal?.throwIfAborted();
    const body = await store.put(bytes);
    work.seedTreeNodesWritten = (work.seedTreeNodesWritten ?? 0) + 1;
    work.seedTreeWriteBytes = (work.seedTreeWriteBytes ?? 0) + bytes.length;
    return { body, outputs: new Map([[seedTreeFile(body), body]]) };
  };
  const leaf = async (parts, count, bytes, from) => {
    const value =
      '{"version":1,"kind":"page-search-seed-rows","from":' +
      from +
      ',"count":' +
      count +
      ',"rows":[' +
      parts.join(",") +
      "]}";
    const result = await publish(value);
    work.seedTreeRowsEncoded = (work.seedTreeRowsEncoded ?? 0) + count;
    return { ...result, ref: { body: result.body, count, bytes, height: 0 } };
  };
  const branch = async (children, from) => {
    children = children.filter(Boolean);
    if (children.length === 1) return children[0];
    const count = children.reduce((sum, child) => sum + child.ref.count, 0);
    const result = await publish({
      version: 1,
      kind: "page-search-seed-branch",
      from,
      count,
      children: children.map((child) => child.ref),
    });
    for (const child of children) for (const [file, body] of child.outputs) result.outputs.set(file, body);
    return {
      ...result,
      ref: {
        body: result.body,
        count,
        bytes: children.reduce((sum, child) => sum + child.ref.bytes, 0),
        height: 1 + Math.max(...children.map((child) => child.ref.height)),
      },
    };
  };
  const splitRows = async (rows, from, budget) => {
    const bytes = rows.reduce((sum, row) => sum + seedTreeRowBytes(row), 0);
    if (rows.length === 1 || (rows.length <= SEARCH_SEED_TREE_ROWS && bytes <= SEARCH_SEED_TREE_BYTES))
      return leaf(
        rows.map((row) => JSON.stringify(row).replaceAll("<", "\\u003c")),
        rows.length,
        bytes,
        from,
      );
    const middle = Math.ceil(rows.length / 2);
    const results = await storageTreeChildren(
      budget,
      (next) => splitRows(rows.slice(0, middle), from, next),
      (next) => splitRows(rows.slice(middle), from + middle, next),
    );
    return branch(results, from);
  };
  const visit = async (node, from, budget) => {
    signal?.throwIfAborted();
    if (!node.rows) return null;
    const key = store.root + "\0" + from,
      known = memo.get(node)?.get(key);
    if (known) {
      const present = await mapBoundedIO(
        [...known.outputs.values()],
        concurrency,
        (body) => store.has(body),
        { signal },
      );
      if (present.every(Boolean)) {
        work.seedTreeNodesReused = (work.seedTreeNodesReused ?? 0) + known.outputs.size;
        return known;
      }
    }
    let result;
    const bytes = node.bytes - Math.max(0, node.rows - 1);
    if (node.rows <= SEARCH_SEED_TREE_ROWS && bytes <= SEARCH_SEED_TREE_BYTES) {
      const parts = [];
      collectEncodedSearchRows(node, parts);
      result = await leaf(parts, node.rows, bytes, from);
    } else if (node.left) {
      // The binary dependency frontier is bounded by the native tree. Gzip and
      // storage admissions overlap across children, and every owner drains.
      const values = await storageTreeChildren(
        budget,
        (next) => visit(node.left, from, next),
        (next) => visit(node.right, from + node.left.rows, next),
      );
      result = await branch(values, from);
    } else result = await splitRows(JSON.parse("[" + node.body + "]"), from, budget);
    let entries = memo.get(node);
    if (!entries) {
      entries = new Map();
      memo.set(node, entries);
    }
    if (entries.size >= 4) entries.delete(entries.keys().next().value);
    entries.set(key, result);
    return result;
  };
  const root = await visit(encoded.root, 0, storageTreeParallelism(store)),
    metadata = await publish({ version: 1, kind: "page-search-seed-metadata", seed: encoded.metadata });
  const header = checkSeedTree({
    version: 1,
    kind: "page-search-seed-tree",
    metadata: metadata.body,
    projection: encoded.metadata.projection,
    count: encoded.root.rows,
    bytes: encoded.bytes,
    root: root.ref,
    sections: digest(canonical(encoded.metadata.sections)),
  });
  const result = await publish(header);
  for (const owner of [root, metadata])
    for (const [file, body] of owner.outputs) result.outputs.set(file, body);
  return {
    ...result,
    file: seedTreeFile(result.body),
    encoding: SEARCH_SEED_TREE_ENCODING,
    bytes: encoded.bytes,
  };
}
