import { gzip as gzipCallback, gunzipSync } from "node:zlib";
import { promisify } from "node:util";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { decodeSeedFrame, SEED_FRAME_ENCODING } from "../../../src/shared/search/seed-frame.mjs";
import { SEARCH_PROJECTION_VERSION } from "../../../src/shared/search/search-projection.mjs";
import {
  SEARCH_SEED_TREE_ENCODING,
  SEARCH_SEED_TREE_ROWS,
  SEARCH_SEED_TREE_BYTES,
  SEARCH_SEED_TREE_FANOUT,
  seedTreeFile,
  seedTreeRowBytes,
  checkSeedTree,
  checkSeedTreeNode,
} from "../../../src/shared/search/search-seed-tree.mjs";
const gzip = promisify(gzipCallback);
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const invalid = () =>
  Object.assign(Error("invalid stored search seed tree"), { code: "SEARCH_SEED_TREE_INVALID" });

/** Current-only public row blocks. An old complete seed is consumed once at
 * conversion and then retired; no old paragraph bytes survive in the newly
 * required public closure. Subsequent replacement reads one authenticated leaf
 * and its count path, preserving every unchanged sibling as an opaque CAS ref. */
export async function spliceSearchSeedTree(options) {
  try {
    return await spliceOwnedSearchSeedTree(options);
  } catch (error) {
    // A damaged derived tree is a normal page-cache miss. Preserve unrelated
    // filesystem, capacity and cancellation failures rather than hiding them.
    if (
      error.message === "invalid search seed tree" ||
      error instanceof SyntaxError ||
      error.code === "Z_DATA_ERROR" ||
      error.code === "Z_BUF_ERROR"
    )
      throw Object.assign(invalid(), { cause: error });
    throw error;
  }
}
async function spliceOwnedSearchSeedTree({
  store,
  previous,
  file,
  encoding,
  bytes,
  index,
  before,
  after,
  sections,
  count,
  signal,
  work = {},
}) {
  if (!file || !natural(index) || index >= count || !natural(bytes) || !bytes) return null;
  before = JSON.parse(canonical(before));
  after = JSON.parse(canonical(after));
  const sectionIdentity = digest(canonical(sections));
  const body = previous.payloads[file];
  if (!hash(body) || seedTreeFile(body) !== file) throw invalid();
  const { txt: _beforeText, ...beforeFacts } = before,
    { txt: _afterText, ...afterFacts } = after;
  if (canonical(beforeFacts) !== canonical(afterFacts)) throw invalid();
  const removed = new Set([body]),
    added = new Map(),
    cache = new Map(),
    lengths = new Map();
  const concurrency = store.writeConcurrency ?? 8;
  const read = async (body) => {
    signal?.throwIfAborted();
    const file = seedTreeFile(body);
    if (previous.payloads[file] !== body && added.get(file) !== body) throw invalid();
    const packed = await store.get(body);
    if (!packed) throw invalid();
    signal?.throwIfAborted();
    work.seedTreeReadBytes = (work.seedTreeReadBytes ?? 0) + packed.length;
    work.seedTreeNodesRead = (work.seedTreeNodesRead ?? 0) + 1;
    return packed;
  };
  const publish = async (value) => {
    signal?.throwIfAborted();
    const packed = wrapPayload(await gzip(JSON.stringify(value), { level: 6 })),
      body = digest(packed);
    signal?.throwIfAborted();
    if ((await store.put(packed)) !== body) throw invalid();
    added.set(seedTreeFile(body), body);
    cache.set(body, value);
    lengths.set(body, packed.length);
    work.seedTreeNodesWritten = (work.seedTreeNodesWritten ?? 0) + 1;
    work.seedTreeWriteBytes = (work.seedTreeWriteBytes ?? 0) + packed.length;
    return body;
  };
  const leaf = async (rows, from) => {
    const value = { version: 1, kind: "page-search-seed-rows", from, count: rows.length, rows };
    const bytes = rows.reduce((sum, row) => sum + seedTreeRowBytes(row), 0);
    work.seedTreeRowsEncoded = (work.seedTreeRowsEncoded ?? 0) + rows.length;
    return { body: await publish(value), count: rows.length, bytes, height: 0 };
  };
  const branch = async (children, from) => ({
    body: await publish({
      version: 1,
      kind: "page-search-seed-branch",
      from,
      count: children.reduce((sum, child) => sum + child.count, 0),
      children,
    }),
    count: children.reduce((sum, child) => sum + child.count, 0),
    bytes: children.reduce((sum, child) => sum + child.bytes, 0),
    height: 1 + Math.max(...children.map((child) => child.height)),
  });
  const load = async (ref, from) => {
    let node = cache.get(ref.body);
    if (!node) {
      node = JSON.parse(gunzipSync(unwrapPayload(await read(ref.body))));
      cache.set(ref.body, node);
    }
    return checkSeedTreeNode(node, ref, from);
  };
  const retire = (ref) => {
    if (previous.payloads[seedTreeFile(ref.body)] === ref.body) removed.add(ref.body);
    added.delete(seedTreeFile(ref.body));
  };
  const collect = async (ref, from, out) => {
    const node = await load(ref, from);
    retire(ref);
    if (node.rows) for (const row of node.rows) out.push(row);
    else {
      let at = from;
      for (const child of node.children) {
        await collect(child, at, out);
        at += child.count;
      }
    }
  };
  // A growing paragraph can split its bounded physical leaf. Equal halves keep
  // selected-path depth logarithmic in that leaf's row count. A single legal
  // large row remains legal; these are packing quanta, not rejection limits.
  const packChanged = async (rows, from) => {
    const size = rows.reduce((sum, row) => sum + seedTreeRowBytes(row), 0);
    if (rows.length === 1 || (rows.length <= SEARCH_SEED_TREE_ROWS && size <= SEARCH_SEED_TREE_BYTES))
      return leaf(rows, from);
    const middle = Math.ceil(rows.length / 2);
    const settled = await Promise.allSettled([
      packChanged(rows.slice(0, middle), from),
      packChanged(rows.slice(middle), from + middle),
    ]);
    const children = settled.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    return branch(children, from);
  };
  let header, root;
  const difference = seedTreeRowBytes(after) - seedTreeRowBytes(before);
  if (encoding === SEARCH_SEED_TREE_ENCODING) {
    header = checkSeedTree(JSON.parse(gunzipSync(unwrapPayload(await read(body)))));
    if (header.count !== count || header.bytes !== bytes || header.sections !== sectionIdentity)
      throw invalid();
    const update = async (ref, from) => {
      const node = await load(ref, from);
      retire(ref);
      if (node.rows) {
        const rows = [...node.rows],
          local = index - from;
        if (canonical(rows[local]) !== canonical(before)) throw invalid();
        rows[local] = JSON.parse(JSON.stringify(after));
        return packChanged(rows, from);
      }
      let at = from,
        selected = -1,
        selectedFrom;
      for (const [slot, child] of node.children.entries()) {
        if (index >= at && index < at + child.count) {
          selected = slot;
          selectedFrom = at;
          break;
        }
        at += child.count;
      }
      if (selected < 0) throw invalid();
      const children = [...node.children];
      children[selected] = await update(children[selected], selectedFrom);
      const size = children.reduce((sum, child) => sum + child.bytes, 0);
      if (ref.count <= SEARCH_SEED_TREE_ROWS && size <= SEARCH_SEED_TREE_BYTES) {
        const rows = [];
        let at = from;
        for (const child of children) {
          await collect(child, at, rows);
          at += child.count;
        }
        return leaf(rows, from);
      }
      return branch(children, from);
    };
    root = await update(header.root, 0);
    if (root.bytes !== header.root.bytes + difference) throw invalid();
  } else {
    if (encoding !== undefined && encoding !== SEED_FRAME_ENCODING) return null;
    const payload = unwrapPayload(await read(body));
    const raw = encoding === SEED_FRAME_ENCODING ? decodeSeedFrame(payload, gunzipSync) : gunzipSync(payload);
    if (raw.length !== bytes) throw invalid();
    const seed = JSON.parse(Buffer.from(raw).toString("utf8"));
    if (
      seed?.v !== 2 ||
      seed.projection !== SEARCH_PROJECTION_VERSION ||
      !Array.isArray(seed.b) ||
      seed.b.length !== count ||
      digest(canonical(seed.sections)) !== sectionIdentity ||
      canonical(seed.b[index]) !== canonical(before)
    )
      throw invalid();
    if (Object.hasOwn(seed, "lexicon")) return null;
    const { b: rows, ...metadata } = seed;
    rows[index] = JSON.parse(JSON.stringify(after));
    const jobs = [];
    let current = [],
      currentBytes = 0,
      from = 0;
    for (const row of rows) {
      const size = seedTreeRowBytes(row);
      if (
        current.length &&
        (current.length >= SEARCH_SEED_TREE_ROWS || currentBytes + size > SEARCH_SEED_TREE_BYTES)
      ) {
        jobs.push({ rows: current, from });
        from += current.length;
        current = [];
        currentBytes = 0;
      }
      current.push(row);
      currentBytes += size;
    }
    if (current.length) jobs.push({ rows: current, from });
    let level = await mapBoundedIO(
      jobs,
      concurrency,
      async (job) => ({ ref: await leaf(job.rows, job.from), from: job.from }),
      { signal },
    );
    while (level.length > 1) {
      const groups = [];
      for (let at = 0; at < level.length; at += SEARCH_SEED_TREE_FANOUT)
        groups.push(level.slice(at, at + SEARCH_SEED_TREE_FANOUT));
      level = await mapBoundedIO(
        groups,
        concurrency,
        async (group) => ({
          from: group[0].from,
          ref:
            group.length === 1
              ? group[0].ref
              : await branch(
                  group.map((row) => row.ref),
                  group[0].from,
                ),
        }),
        { signal },
      );
    }
    root = level[0].ref;
    const metadataBody = await publish({ version: 1, kind: "page-search-seed-metadata", seed: metadata });
    header = {
      version: 1,
      kind: "page-search-seed-tree",
      metadata: metadataBody,
      projection: SEARCH_PROJECTION_VERSION,
      count,
      bytes,
      root,
      sections: sectionIdentity,
    };
    for (const file of Object.keys(previous.payloads))
      if (file.startsWith("search-seeds/")) removed.add(previous.payloads[file]);
    work.seedTreeRowsConverted = count;
  }
  const nextHeader = checkSeedTree({ ...header, root, bytes: bytes + difference });
  const result = await publish(nextHeader);
  signal?.throwIfAborted();
  return {
    file: seedTreeFile(result),
    body: result,
    bytes: nextHeader.bytes,
    encoding: SEARCH_SEED_TREE_ENCODING,
    added,
    removed,
    packedBytes: lengths.get(result),
  };
}
