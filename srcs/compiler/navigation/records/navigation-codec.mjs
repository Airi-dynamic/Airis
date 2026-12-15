/** Immutable navigation byte codec and graph access. Deliberately independent
 * of language collection, normalized packing, display and incremental proofs. */
import { gzip, gunzip, gunzipSync } from "node:zlib";
import { promisify } from "node:util";
import path from "node:path";
import { digest } from "../../storage/content-identity.mjs";
import { canonicalRecord } from "./navigation-ordered-data.mjs";
import { ContentStore, atomicWrite } from "../../storage/storage-access.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { hash } from "../../symbols/symbols-contract.mjs";
import { recoverNavigationObject } from "../recovery/navigation-recovery-access.mjs";
import { ioConcurrency, mapPool, compilerResources } from "../../execution/execution-access.mjs";
import { ResidentCacheBudget } from "../../storage/cache/resident-cache-budget.mjs";
import {
  NAV_ABI,
  NAV_HOVER_ABI,
  NAV_SCOPE_ABI,
  NAV_FEATURE_ABI,
  NAV_LEGACY_HOVER_ABI,
  NAV_VARIANT_ABI,
  NAV_LIMIT,
  tableRefs,
  validateRef,
  navigationResourceRefs,
} from "../navigation-protocol.mjs";
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const compress = promisify(gzip);
const decompress = promisify(gunzip);
// Recursive table fan-out can enqueue thousands of gzip streams before any
// completes. Their buffers and native deflate states then dwarf the graph.
// Share one admission pool across graphs in this process, not one per branch.
const compressionAdmissions = new Map();
async function acquireCompression() {
  const resources = compilerResources();
  const limit = Math.max(
    1,
    Math.min(
      resources.compression,
      resources.workers,
      resources.io,
      Math.floor(resources.memoryBytes / (NAV_LIMIT + 512 * 1024)),
    ),
  );
  if (!Number.isSafeInteger(limit)) throw Error("invalid navigation compression lease");
  let pool = compressionAdmissions.get(limit);
  if (!pool) compressionAdmissions.set(limit, (pool = { active: 0, waiting: [] }));
  if (pool.active >= limit) await new Promise((resolve) => pool.waiting.push(resolve));
  else pool.active++;
  return () => {
    const next = pool.waiting.shift();
    if (next) next();
    else pool.active--;
  };
}
export class NavigationCodecGraph {
  #proofReaders = new Set();
  constructor(root, { dedicatedReader = false } = {}) {
    this.store = new ContentStore(root);
    this.dedicatedReader = dedicatedReader;
    const read = this.store.get.bind(this.store);
    // Published packs retain the original envelope bytes. Restore only an
    // actually requested missing object; unchanged graphs need no loose scan.
    this.store.get = async (hash) => {
      const bytes = await read(hash);
      if (bytes) return bytes;
      const recovered = await recoverNavigationObject(root, hash);
      if (!recovered) return null;
      if ((await this.store.put(recovered)) !== hash)
        throw Error("recovered navigation object identity mismatch");
      return recovered;
    };
    if (typeof this.store.getAuthenticated === "function") {
      const readAuthenticated = this.store.getAuthenticated.bind(this.store);
      this.store.getAuthenticated = async (hash) => {
        const bytes = await readAuthenticated(hash, { dedicatedReader });
        // Only an actual loose miss needs recovery. Resolve the current reader
        // here so a later owned-payload wrapper participates as well.
        return bytes || this.store.get(hash);
      };
    }
    this.pending = new Map();
    this.readCache = new Map();
    this.readPending = new Map();
    this.readResidency = new ResidentCacheBudget(Math.floor(compilerResources().memoryBytes / 32));
    this.activeEncodings = 0;
    this.counters = { encoded: 0, reads: 0, encodingPeak: 0 };
  }
  // The closure verifier consumes the exact gzip envelope, not the decoded
  // object. Hand it the bytes just published, using the existing read budget.
  // Eviction, prior generations and reads outside this scope use normal CAS.
  openProofReader() {
    const pending = new Map();
    const remember = (hash, payload) => {
      if (pending.has(hash)) return;
      const lease = this.readResidency.claim(payload.length + 384, () => pending.delete(hash));
      if (lease) pending.set(hash, { payload, lease });
    };
    this.#proofReaders.add(remember);
    return {
      load: ({ hash }) => {
        const entry = pending.get(hash);
        if (!entry) return this.store.get(hash);
        pending.delete(hash);
        entry.lease.release();
        this.counters.proofPayloadReuses = (this.counters.proofPayloadReuses ?? 0) + 1;
        return entry.payload;
      },
      close: () => {
        this.#proofReaders.delete(remember);
        for (const { lease } of pending.values()) lease.release();
        pending.clear();
      },
    };
  }
  async put(kind, value, refs = []) {
    const release = await acquireCompression();
    this.activeEncodings++;
    this.counters.encodingPeak = Math.max(this.counters.encodingPeak, this.activeEncodings);
    try {
      const ordered = [...new Map(refs.map((ref) => [validateRef(ref).hash, ref])).values()].sort((a, b) =>
        compare(a.hash, b.hash),
      );
      const bytes = Buffer.from(canonicalRecord({ ...value, version: 1, kind, refs: ordered }));
      if (bytes.length > NAV_LIMIT)
        throw Error(`${kind} exceeds navigation object budget; pagination is required`);
      const data = digest(bytes);
      if (this.pending.has(data)) return this.pending.get(data);
      const work = (async () => {
        this.counters.encoded++;
        const payload = wrapPayload(await compress(bytes, { level: 6, mtime: 0 }));
        const hash = await this.store.put(payload);
        for (const remember of this.#proofReaders) remember(hash, payload);
        return { hash, data, bytes: bytes.length };
      })();
      this.pending.set(data, work);
      try {
        return await work;
      } catch (error) {
        this.pending.delete(data);
        throw error;
      }
    } finally {
      this.activeEncodings--;
      release();
    }
  }
  async read(ref) {
    validateRef(ref);
    // Keep authenticated bytes, never decoded mutable records. Every caller
    // still receives a fresh JSON value, while repeated radix-path reads avoid
    // reopening and inflating the same immutable object for each location.
    // A forged size/data field cannot hit an earlier valid reference's memo.
    const key = ref.hash + ":" + ref.data + ":" + ref.bytes,
      known = this.readCache.get(key);
    let bytes;
    if (known) {
      known.lease.touch();
      bytes = known.bytes;
      this.counters.readCacheHits = (this.counters.readCacheHits ?? 0) + 1;
    } else {
      let pending = this.readPending.get(key);
      if (!pending) {
        pending = (async () => {
          const payload =
            this.dedicatedReader && this.store.getAuthenticated
              ? await this.store.getAuthenticated(ref.hash)
              : await this.store.get(ref.hash);
          if (!payload) throw Error(`missing/corrupt navigation object ${ref.hash}`);
          const compressed = unwrapPayload(payload);
          const bytes = this.dedicatedReader
            ? gunzipSync(compressed, { maxOutputLength: ref.bytes })
            : await decompress(compressed, { maxOutputLength: ref.bytes });
          if (bytes.length !== ref.bytes || digest(bytes) !== ref.data)
            throw Error("navigation payload digest mismatch");
          const lease = this.readResidency.claim(bytes.length + key.length * 2 + 128, () =>
            this.readCache.delete(key),
          );
          if (lease) this.readCache.set(key, { bytes, lease });
          return bytes;
        })();
        this.readPending.set(key, pending);
      }
      try {
        bytes = await pending;
      } finally {
        if (this.readPending.get(key) === pending) this.readPending.delete(key);
      }
    }
    this.counters.reads++;
    return this.decode(bytes);
  }
  decode(bytes) {
    const value = JSON.parse(bytes);
    if (value.version !== 1 || !Array.isArray(value.refs)) throw Error("incompatible navigation object");
    for (const child of value.refs) validateRef(child);
    return value;
  }
  async root(hashValue) {
    hash(hashValue);
    const payload = await this.store.get(hashValue);
    if (!payload) throw Error("missing/corrupt prebuilt navigation receipt");
    const bytes = await decompress(unwrapPayload(payload), { maxOutputLength: NAV_LIMIT });
    const ref = { hash: hashValue, data: digest(bytes), bytes: bytes.length };
    this.counters.reads++;
    const value = this.decode(bytes);
    if (
      value.kind !== "index" ||
      ![
        NAV_ABI,
        NAV_VARIANT_ABI,
        NAV_LEGACY_HOVER_ABI,
        NAV_HOVER_ABI,
        NAV_SCOPE_ABI,
        NAV_FEATURE_ABI,
      ].includes(value.abi)
    )
      throw Error("incompatible navigation index ABI");
    return { ref, value };
  }
  /** Canonical byte codec only. A caller may memoize completed subtrees without
   * making the codec depend on the semantic producer or its cache policy. */
  async table(entries, { resources = false, leafBytes = 32768, depth = 0, memo } = {}) {
    if (!Number.isSafeInteger(depth) || depth < 0 || depth > 64)
      throw Error("invalid navigation table depth");
    const sorted = [...entries].sort(([a], [b]) => compare(a, b));
    for (let i = 0; i < sorted.length; i++)
      if (typeof sorted[i][0] !== "string" || !sorted[i][0] || (i && sorted[i - 1][0] === sorted[i][0]))
        throw Error("invalid/duplicate navigation table key");
    const pack = async (items, depth) => {
      const compute = async () => {
        // Sorting JSON object keys changes their order, never their encoded size.
        // Canonicalize once when put() authenticates the completed table.
        let size = 2;
        for (let i = 0; i < items.length && size <= leafBytes; i++)
          size += Buffer.byteLength(JSON.stringify(items[i])) + (i ? 1 : 0);
        if (size <= leafBytes)
          return this.put("table", { entries: items, resources }, tableRefs(items, resources));
        if (depth === 64 || items.length === 1) throw Error("navigation table record requires pagination");
        const buckets = new Map();
        for (const entry of items) {
          const edge = digest(entry[0])[depth];
          if (!buckets.has(edge)) buckets.set(edge, []);
          buckets.get(edge).push(entry);
        }
        const children = Object.fromEntries(
          await mapPool(
            [...buckets].sort(([a], [b]) => compare(a, b)),
            ioConcurrency(),
            async ([edge, group]) => [edge, await pack(group, depth + 1)],
          ),
        );
        return this.put("table", { children }, Object.values(children));
      };
      return memo ? memo(items, depth, compute) : compute();
    };
    return pack(sorted, depth);
  }
  async lookup(root, key) {
    let ref = root,
      depth = 0;
    const route = digest(key);
    while (ref) {
      const node = await this.read(ref);
      if (node.kind !== "table") throw Error("expected navigation table");
      if (node.entries) return node.entries.find(([name]) => name === key)?.[1];
      if (++depth > 64) throw Error("invalid navigation table depth");
      ref = node.children[route[depth - 1]];
    }
    return undefined;
  }
  async readEdgesBatch(refs) {
    // Drain admitted reads before failure reaches cleanup, including parse and
    // typed-edge failures. Subclasses may execute this whole kernel in workers.
    const results = await Promise.allSettled(
      refs.map(async (ref) => navigationResourceRefs(await this.read(ref))),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    return results.map((result) => result.value);
  }
  closureBatchSize(concurrency) {
    return concurrency;
  }
  async closure(
    root,
    {
      concurrency = ioConcurrency(),
      signal,
      readEdges = (refs) => this.readEdgesBatch(refs, concurrency),
    } = {},
  ) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1)
      throw Error("invalid navigation closure concurrency");
    const visited = new Map(),
      queue = [];
    const enqueue = (ref) => {
      validateRef(ref);
      const previous = visited.get(ref.hash);
      if (previous) {
        if (previous.data !== ref.data || previous.bytes !== ref.bytes)
          throw Error("conflicting navigation resource identity");
        return;
      }
      visited.set(ref.hash, ref);
      queue.push(ref);
    };
    enqueue(root);
    for (let cursor = 0; cursor < queue.length;) {
      signal?.throwIfAborted();
      const batch = queue.slice(cursor, cursor + this.closureBatchSize(concurrency));
      cursor += batch.length;
      const results = await readEdges(batch);
      signal?.throwIfAborted();
      for (const refs of results) for (const ref of refs) enqueue(ref);
    }
    return [...visited.values()].sort((a, b) => compare(a.hash, b.hash));
  }
  async materialize(root, directory) {
    const outputs = {};
    await mapPool(await this.closure(root), ioConcurrency(), async (ref) => {
      const relative = `symbol-assets/${ref.hash}.js`;
      await atomicWrite(path.join(directory, relative), await this.store.get(ref.hash));
      outputs[relative] = ref.hash;
    });
    return outputs;
  }
}
