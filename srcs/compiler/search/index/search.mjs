import {
  adoptPreparedSearchDocument,
  isPreparedSearchDocument,
} from "../../../scripts/search/search-document.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { withTask } from "../../../platform/task-progress.mjs";
import { CompilerSession, atomicWrite } from "../../storage/storage-access.mjs";
import { buildSearchBody, publishSearchBody } from "../../../scripts/search/build-search-index.mjs";
import { saveSearchProjection, readStoredSearchProjection } from "../projection/search-projection.mjs";

/** One current document and one lookahead, including completed reads. Keep
 * catalog order and drain every recovery writer before failure or cancellation
 * releases staging. This bounds the lookahead, not the retained search IR. */
async function* prefetchedProjections(store, references, recover, { signal, onWait, prepared } = {}) {
  const pending = new Map();
  let next = 0,
    failed = false;
  const admit = () => {
    while (!failed && next < references.length && pending.size < 2) {
      signal?.throwIfAborted();
      const index = next++;
      pending.set(
        index,
        Promise.resolve()
          .then(() => {
            signal?.throwIfAborted();
            const candidate = prepared?.get(references[index].relative);
            if (candidate) {
              prepared.delete(references[index].relative);
              return adoptPreparedSearchDocument(candidate);
            }
            return readStoredSearchProjection(store, references[index], recover, { signal });
          })
          .then(
            (value) => ({ value }),
            (error) => {
              failed = true;
              return { error };
            },
          ),
      );
    }
  };
  try {
    admit();
    for (let index = 0; index < references.length; index++) {
      const began = performance.now(),
        result = await pending.get(index);
      onWait?.(performance.now() - began);
      if (Object.hasOwn(result, "error")) throw result.error;
      signal?.throwIfAborted();
      yield { reference: references[index], projection: result.value };
      // Retain this slot through yield, so a slow consumer cannot grow the
      // reorder window while it processes the current large document.
      pending.delete(index);
      admit();
    }
  } finally {
    await Promise.allSettled(pending.values());
  }
}

export function assetsOf(value, result = new Map()) {
  if (!value || typeof value !== "object") return result;
  if (typeof value.file === "string" && value.file.startsWith("search-assets/")) {
    if (!/^search-assets\/[a-f0-9]{64}\.bin$/.test(value.file)) throw Error("invalid search asset path");
    result.set(value.file, value.digest);
  }
  for (const child of Object.values(value)) assetsOf(child, result);
  return result;
}

/** A body projection is independent of CSS, scripts and page freshness tokens.
 * Every referenced immutable pack is verified before a cache hit is accepted.
 */
export function buildCachedSearch(options) {
  return withTask("构建集合搜索", (observation) => buildCachedSearchCore(options, observation), {
    action: "建立搜索投影与资源",
    actionId: "search.build",
    object: options.collection,
    capability: "aggregate",
  });
}

async function buildCachedSearchCore(
  {
    collection,
    directory,
    indexFile,
    pages,
    pageRefs,
    recoverProjection,
    cacheRoot,
    algorithmKey,
    force = false,
    materialize = true,
    gramFilter = false,
    compressionCache,
    signal,
    onPhase,
    resolveVersions,
    preparedDocuments,
  },
  observation,
) {
  signal?.throwIfAborted();
  if (onPhase) await onPhase(1);
  const started = performance.now();
  const session = new CompilerSession(cacheRoot, { force });
  const references =
    pageRefs ?? (await Promise.all(pages.map((page) => saveSearchProjection(session.store, page))));
  const prepared = new Map();
  for (const candidate of preparedDocuments ?? []) {
    const reference = references.find((ref) => ref.relative === candidate.reference.relative);
    if (
      !reference ||
      candidate.algorithmKey !== algorithmKey ||
      candidate.reference.body !== reference.body ||
      candidate.reference.storage !== reference.storage
    )
      throw Error("prepared search document binding mismatch");
    if (prepared.has(reference.relative)) throw Error("duplicate prepared search document");
    // Keep the transfer packet compact until the existing two-document reader
    // reaches it. Eagerly expanding every prepared record graph would defeat
    // the bounded projection-reader contract.
    prepared.set(reference.relative, candidate.value);
    // The map is the final worker's sole retained owner after receipt.
    candidate.value = null;
  }
  const projectionsMeter = observation.meter("projections", { unit: "文档投影", total: references.length });
  const packedBytes = observation.meter("packs", { unit: "字节", primary: false });
  const verifiedBytes = observation.meter("verified", { unit: "校验字节", primary: false });
  let reused = false;
  let projectionParses = 0;
  const packingWork = {};
  const onWork = (delta) => {
    for (const [key, value] of Object.entries(delta)) packingWork[key] = (packingWork[key] ?? 0) + value;
    if (delta.searchPackBytesToCache) packedBytes.add(delta.searchPackBytesToCache);
    if (delta.searchCachedPackBytesRead) verifiedBytes.add(delta.searchCachedPackBytesRead);
  };
  const verified = new Map(),
    persisted = new Map();
  // Formal builds commit verified CAS outputs directly. Directory consumers
  // retain their existing materialization contract without a second compiler.
  const writeResource = materialize
    ? undefined
    : async ({ file, digest, bytes }) => {
        signal?.throwIfAborted();
        const actual = await session.store.put(bytes);
        if (actual !== digest) throw Error(`search pack digest mismatch: ${file}`);
        persisted.set(file, actual);
        onWork({ searchPacksToCache: 1, searchPackBytesToCache: bytes.length });
      };
  const node = await session.node(
    "search-body",
    2,
    {
      collection,
      documents: references.map((ref) => ref.relative),
      ...(gramFilter ? { gramFilter: true } : {}),
    },
    [algorithmKey, ...references.map((ref) => ref.body)],
    async () => {
      signal?.throwIfAborted();
      // These consumers need every owned byte, not a witness for a mutable
      // pathname. Keep dynamic method lookup and the same repair destination;
      // stores without this capability retain their ordinary reader.
      const projectionStore =
        typeof session.store.getAuthenticated === "function"
          ? {
              root: session.store.root,
              get: (hash) => session.store.getAuthenticated(hash),
              put: (bytes) => session.store.put(bytes),
            }
          : session.store;
      async function* projections() {
        for await (const { reference, projection } of prefetchedProjections(
          projectionStore,
          references,
          recoverProjection,
          {
            signal,
            prepared,
            onWait: (elapsed) => onWork({ searchProjectionPrefetchWaitMs: elapsed }),
          },
        )) {
          signal?.throwIfAborted();
          if (isPreparedSearchDocument(projection)) onWork({ searchDocumentPreparedUsed: 1 });
          else projectionParses++;
          observation.current(reference.relative, "读取搜索文档投影");
          projectionsMeter.add();
          yield projection;
          prepared.delete(reference.relative);
        }
      }
      // Packing contains indivisible native compression/sort operations. Their
      // existing onWork callbacks report bytes without inventing a percentage.
      observation.opaque("倒排合并、排序与原生压缩只在现有检查点报告", collection);
      const body = await buildSearchBody(collection, directory, projections(), {
        onWork,
        writeResource,
        signal,
        gramFilter,
        compressionCache,
        onPhase,
        documentPipeline: prepared.size > 0,
      });
      signal?.throwIfAborted();
      const assets = Object.fromEntries(assetsOf(JSON.parse(body.manifest)));
      for (const [file, expected] of Object.entries(assets)) {
        const actual = materialize
          ? await session.store.put(await readFile(path.join(directory, file)))
          : persisted.get(file);
        if (actual !== expected) throw Error(`search pack digest mismatch: ${file}`);
      }
      return { ...body, assets };
    },
    {
      verify: (body) =>
        Boolean(
          typeof body?.manifest === "string" &&
          body.assets &&
          typeof body.assets === "object" &&
          !Array.isArray(body.assets) &&
          Object.values(body.assets).every(
            (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash),
          ),
        ),
      restore: async (body) => {
        verified.clear();
        for (const [file, hash] of Object.entries(body.assets)) {
          signal?.throwIfAborted();
          const bytes = await session.store.get(hash);
          if (!bytes) return false;
          onWork({ searchCachedPackBytesRead: bytes.length });
          if (materialize) verified.set(file, bytes);
        }
        reused = true;
        return true;
      },
    },
  );
  signal?.throwIfAborted();
  if (reused)
    for (const [file, bytes] of verified) {
      await atomicWrite(path.join(directory, file), bytes);
      onWork({ searchCachedPackBytesStaged: bytes.length });
    }
  // NAV delivery changes page freshness, not the authenticated search body.
  // Only the small publication projection joins that independent producer.
  if (resolveVersions) {
    const began = performance.now(),
      versions = new Map(await resolveVersions());
    signal?.throwIfAborted();
    for (const reference of references) reference.version = versions.get(reference.relative);
    onWork({ searchVersionsWaitMs: performance.now() - began });
  }
  observation.current(collection, "发布搜索清单与资源");
  if (onPhase) await onPhase(1 + JSON.parse(process.env.AIRI_COMPILER_RESOURCES).compression);
  const { manifest: published, documents } = await publishSearchBody(
    directory,
    indexFile,
    node.value,
    new Map(references.map((ref) => [ref.relative, ref.version])),
    { onWork, writeResource, signal, compressionCache },
  );
  if (onPhase) await onPhase(1);
  const outputs = {};
  for (const [file, expected] of assetsOf(published)) {
    if (node.value.assets[file] === expected) outputs[file] = expected;
    else {
      const actual = materialize
        ? await session.store.put(await readFile(path.join(directory, file)))
        : persisted.get(file);
      if (actual !== expected) throw Error(`search metadata digest mismatch: ${file}`);
      outputs[file] = actual;
    }
  }
  outputs[indexFile] = await session.store.put(JSON.stringify(published));
  signal?.throwIfAborted();
  console.log(
    `[full-text-index] ${collection}: ${documents} docs, ${published.records} unique texts / ${published.occurrences} occurrences, body ${reused ? "reused" : "built"}, projection parses ${projectionParses}, total ${((performance.now() - started) / 1000).toFixed(2)}s`,
  );
  return {
    outputs,
    searchBodiesBuilt: Number(!reused),
    searchBodiesReused: Number(reused),
    searchProjectionParses: projectionParses,
    ...packingWork,
  };
}
