/** v5: unique text records, separate occurrences, segment-level inverted packs. */
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { runWorkerTask } from "../../compiler/execution/workers/run-worker-task.mjs";
import {
  createSearchAssembly,
  appendSearchProjection,
  prepareSearchDocument,
  isPreparedSearchDocument,
  appendPreparedSearchDocument,
} from "./search-document.mjs";
import { postingPrefixLength } from "../../src/shared/search/search-core.mjs";
import { encodedTermRows } from "./search-term-rows.mjs";
import { PostingTable } from "./postings/search-postings-table.mjs";
import { packWriter } from "./search-pack.mjs";
import { bandwidthWorkers, cpuWorkers } from "../../compiler/execution/execution-access.mjs";
import { encodeTexts, recordKeys } from "./postings/search-postings-worker.mjs";
import {
  compactPostings,
  mergePostingPartials,
  mergeDocumentPostingPartials,
} from "./postings/search-postings-merge.mjs";
import { createCostSketchPair } from "../../src/shared/search/search-cost.mjs";
import { gramFilterFromKeys } from "../../src/shared/search/search-gram-filter.mjs";
import { buildFacets } from "./search-facets.mjs";
import { processSearchFile } from "./build-search-worker.mjs";
import { pageVersions } from "./search-index-cache.mjs";
import { settledResults } from "../../compiler/execution/work-budget.mjs";
export { htmlSearchAdapter } from "./search-html-adapter.mjs";
function collectFiles(root) {
  return readdirSync(root, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name, "en"))
    .flatMap((entry) => {
      // content-shards、search-seeds 与 search-assets 同为按内容寻址的旁挂载荷，
      // 不是可索引文档。
      if (
        entry.name.startsWith(".") ||
        [
          "search-assets",
          "search-releases",
          "content-shards",
          "toc-ranges",
          "search-seeds",
          "reading-map",
        ].includes(entry.name)
      )
        return [];
      const file = path.join(root, entry.name);
      return entry.isDirectory()
        ? collectFiles(file)
        : entry.isFile() && file.endsWith(".html")
          ? [file]
          : [];
    });
}

// 每页解析互相独立且无共享状态，按 worker 分片后按原文件顺序归并，产物逐字节不变。
const workerFile = fileURLToPath(new URL("./build-search-worker.mjs", import.meta.url));
/* 每个 worker 要装下一页的正文与它的倒排中间结构；按 48 MB 估峰值，核多内存小的机器
   由内存那一侧封顶。旧写法写死 `Math.min(8, 核数)`，在大机器上只用 8 个核。 */
const SEARCH_WORKER_PEAK_BYTES = 48 * 2 ** 20;
const PARALLEL_MIN_FILES = 16;

function shard(files, count) {
  const size = Math.ceil(files.length / count);
  const chunks = [];
  for (let i = 0; i < files.length; i += size) chunks.push(files.slice(i, i + size));
  return chunks;
}

async function parsePages(files, collectionDir) {
  // 便携 CLI 会把 worker 文件内联进单文件，磁盘上不再有独立脚本，此时回退串行。
  if (files.length < PARALLEL_MIN_FILES || !existsSync(workerFile)) {
    return files.map((file) => processSearchFile(file, collectionDir));
  }
  const workers = cpuWorkers({
    perWorkerBytes: SEARCH_WORKER_PEAK_BYTES,
    items: Math.ceil(files.length / PARALLEL_MIN_FILES),
  });
  const chunks = shard(files, workers);
  const results = await settledResults(
    chunks.map((files) => runWorkerTask(workerFile, { files, collectionDir })),
  );
  return results.flat();
}
const postingsWorkerFile = fileURLToPath(new URL("./postings/search-postings-worker.mjs", import.meta.url));
/* 低于这个文本量就串行：起一个 worker 约几十毫秒，小集合（示例数据约 0.3 MB）
   整段倒排本来就不到一秒，分片只是把开销换个地方付。判据是「有多少文本要过」而不是
   记录条数 —— 成本由文本量决定，而两者的比例在各集合间差好几倍。 */
const PARALLEL_MIN_TEXT_CHARS = 2 * 2 ** 20;

/**
 * 倒排表：键 → 命中的 record id 升序列表。同时把够格的词收进 `vocabulary`。
 *
 * 并行的正确性来自**连续分片**：此时 `r.id` 恒等于数组下标（上面刚重编号过），所以第 k 片
 * 产出的 id 全部小于第 k+1 片的，按片序拼接每个键的列表 == 串行结果，不需要归并排序。
 * 这一条是产物字节的前提：id 列表要进 packPostings 做差分变长编码，次序变了索引就变了。
 *
 * 分片数取 `bandwidthWorkers()`：这一段是内存带宽受限而非核数受限，实测本机 8 核上
 * 峰值在 5 路（2.08×），6 路与 8 路反而回落。详见 hardware.mjs。
 */
function postingWorkerCount(records) {
  let chars = 0;
  for (const r of records) chars += r.t.length;
  /* 便携 CLI 把整个仓打成单文件，磁盘上不再有独立的 worker 脚本，此时回退串行
     （同 parsePages 的处置）。 */
  const configured = process.env.AIRI_COMPILER_RESOURCES
    ? JSON.parse(process.env.AIRI_COMPILER_RESOURCES)
    : null;
  const postingLimit = configured?.searchPostingWorkers;
  if (
    postingLimit !== undefined &&
    (!Number.isSafeInteger(postingLimit) || postingLimit < 1 || postingLimit > configured.workers)
  )
    throw Error("invalid posting task budget");
  return chars < PARALLEL_MIN_TEXT_CHARS || !existsSync(postingsWorkerFile)
    ? 1
    : Math.min(bandwidthWorkers(records.length), postingLimit ?? Infinity);
}

export async function buildPostings(records, vocabulary, { signal, onWork, onWorkersDone } = {}) {
  signal?.throwIfAborted();
  const postings = new Map();
  const append = (key, id) => {
    let ids = postings.get(key);
    if (ids === undefined) postings.set(key, (ids = []));
    ids.push(id);
  };
  const workers = postingWorkerCount(records);
  if (workers === 1) {
    for (const r of records) for (const key of recordKeys(r.t, new Set(), vocabulary)) append(key, r.id);
    if (onWorkersDone) await onWorkersDone();
    return compactPostings(postings, {
      table: process.env.AIRI_COMPILER_POSTING_TABLE !== "0",
    });
  }

  const size = Math.ceil(records.length / workers);
  const shards = [];
  for (let at = 0; at < records.length; at += size) {
    shards.push([at, Math.min(records.length, at + size)]);
  }
  const transportStartedAt = performance.now();
  const tasks = shards.map(([from, to]) => {
    /* 文本拼成一条 Buffer + 长度表：逐条克隆二十万个字符串，光结构化克隆就比省下的
         算力贵。定长的长度表走 transferList 转移所有权，不复制。 */
    const { blob, lengths, encoding } = encodeTexts(records.slice(from, to).map((r) => r.t));
    return runWorkerTask(
      postingsWorkerFile,
      { postingsShard: { blob, lengths, encoding, firstId: records[from].id } },
      { signal, transferList: [blob.buffer, lengths.buffer] },
    );
  });
  onWork?.({
    searchPostingTransportMs: performance.now() - transportStartedAt,
    searchPostingWorkers: tasks.length,
  });
  const partials = await settledResults(tasks);
  if (onWorkersDone) await onWorkersDone();
  const mergeStartedAt = performance.now();
  /* 按片序合并。shards 是升序切出来的，Promise.all 又保序，所以这里的拼接顺序
     与串行遍历顺序一致。 */
  const merged = mergePostingPartials(partials, vocabulary, {
    table: process.env.AIRI_COMPILER_POSTING_TABLE !== "0",
  });
  onWork?.({ searchPostingMergeMs: performance.now() - mergeStartedAt });
  return merged;
}

/* cache 默认关闭：这个函数还被便携 CLI、review 命令与十余个测试直接调用，
   它们的产物页不带 postbuild 的页面摘要，没有能覆盖输入的缓存键。 */
export async function buildCollectionIndex(
  collection,
  collectionDir,
  indexFile,
  { cache = null, parsedPages = null, bodyCache = null } = {},
) {
  // 命中与重建两条路的耗时都要可见：postbuild 里索引是最大的一块，而「复用缓存索引」
  // 此前只说明命中、不说明省了多少。
  const startedAt = performance.now();
  const elapsed = () => `${((performance.now() - startedAt) / 1000).toFixed(2)}s`;
  if (collection === "site") {
    // 集合 id 就是产物里的相对路径，可以带 `/`（`team/main`），所以这里必须递归：
    // 只看直接子目录的话 `dist/team` 没有索引文件，整支孩子列表会空掉，函数随即
    // 落到下面「递归索引整个 dist」—— 那是文档索引的形状，不是集合清单。
    // 排序只为让清单顺序稳定，免得同一份产物每次构建都写出不同的字节。
    const children = [];
    const walk = (dir, id) => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name, "en"),
      )) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const childId = id ? `${id}/${entry.name}` : entry.name;
        const child = path.join(dir, entry.name);
        try {
          const m = JSON.parse(readFileSync(path.join(child, indexFile), "utf8"));
          children.push({
            name: childId,
            file: `${childId}/${indexFile}`,
            version: m.version,
            includeInSite: m.includeInSite ?? !m.experimental,
          });
        } catch {
          /* 不是集合目录，继续往下 */
        }
        walk(child, childId);
      }
    };
    walk(collectionDir, "");
    // Keep a flat CLI collection literally named "site" searchable. A root
    // containing only excluded children still emits an empty directory.
    if (children.length) {
      const collections = children.filter((c) => c.includeInSite).map(({ includeInSite, ...entry }) => entry);
      writeFileSync(path.join(collectionDir, indexFile), JSON.stringify({ v: 5, collection, collections }));
      return;
    }
  }
  const files = parsedPages && !cache ? [] : collectFiles(collectionDir);
  /* 索引产物的输入只有各页最终 HTML，而 astro 每次构建都清空 dist（static-build.js
     里无条件的 emptyDir），于是内容一字未改也要把内容寻址的包重算一遍 —— 实测
     team/main 单集合 113s / 105 MB，产出逐字节相同。命中缓存时直接复制回来。 */
  const pages = cache ? await pageVersions(files, collectionDir) : null;
  if (pages && (await cache.restore(collection, collectionDir, pages))) {
    console.log(
      `[full-text-index] ${collection}: 复用缓存索引（${files.length} 页摘要与算法指纹均未变化，${elapsed()}）`,
    );
    return;
  }
  mkdirSync(path.join(collectionDir, "search-assets"), { recursive: true });
  // 重建拆成两段：parsePages 是多 worker 解析页面 HTML，pack 段是单线程的
  // 去重/倒排/打包。两者优化手段完全不同，混成一个数看不出该动哪边。
  const parseStartedAt = performance.now();
  const parsed = parsedPages ?? (await parsePages(files, collectionDir));
  const parseMs = performance.now() - parseStartedAt;
  // Page versions describe navigation freshness, not searchable text. Keep
  // them out of the expensive body dependency, but always publish current
  // versions in metadata (the reader uses them to reject stale locations).
  const projection = parsed.map(({ version: _version, ...page }) => page);
  const compute = () => buildSearchBody(collection, collectionDir, projection);
  const result = bodyCache ? await bodyCache(projection, compute) : await compute();
  const { manifest: published, documents } = await publishSearchBody(
    collectionDir,
    indexFile,
    result,
    new Map(parsed.map((page) => [page.relative, page.version])),
  );
  console.log(
    `[full-text-index] ${collection}: ${documents} docs, ${published.records} unique texts / ${published.occurrences} occurrences, projection ${(parseMs / 1000).toFixed(2)}s, total ${elapsed()}`,
  );
  if (pages) await cache.save(collection, collectionDir, pages);
  return published;
}

/** Publish cheap navigation freshness without materializing all text records. */
export async function publishSearchBody(
  collectionDir,
  indexFile,
  result,
  versions,
  { onWork, writeResource, signal, compressionCache } = {},
) {
  signal?.throwIfAborted();
  mkdirSync(path.join(collectionDir, "search-assets"), { recursive: true });
  const manifest = JSON.parse(result.manifest);
  const metadata = JSON.parse(result.metadata);
  for (const doc of metadata.docs) doc.version = versions.get(doc.f);
  const [meta] = await packWriter(collectionDir, {
    onWork,
    writeResource,
    signal,
    compressionCache,
  })([metadata], () => 0);
  signal?.throwIfAborted();
  // Preserve the protocol's property order across cold, cached and CLI paths.
  const complete = { ...manifest, meta };
  const version = createHash("sha256").update(JSON.stringify(complete)).digest("hex");
  const published = { ...complete, version };
  writeFileSync(path.join(collectionDir, indexFile), JSON.stringify(published));
  return { manifest: published, documents: metadata.docs.length };
}

/** Pure search inputs plus an immutable pack sink. No page-version dependency. */
export async function buildSearchBody(
  collection,
  collectionDir,
  parsed,
  {
    onWork,
    writeResource,
    signal,
    compressionCache,
    gramFilter = false,
    onPhase,
    documentPipeline = false,
  } = {},
) {
  signal?.throwIfAborted();
  let checkpoint = performance.now();
  const mark = (name) => {
    const now = performance.now();
    onWork?.({ [name]: now - checkpoint });
    checkpoint = now;
  };
  mkdirSync(path.join(collectionDir, "search-assets"), { recursive: true });
  const assembly = createSearchAssembly(),
    vocabulary = new Set();
  const documentPartials = [],
    documentMappings = [];
  // Completion-order preparation does not change catalog order here. A missing
  // or reclaimed prepared owner uses the same authenticated projection reader.
  for await (const input of parsed) {
    signal?.throwIfAborted();
    if (documentPipeline) {
      const value = isPreparedSearchDocument(input) ? input : prepareSearchDocument(input);
      documentMappings.push(appendPreparedSearchDocument(assembly, value));
      documentPartials.push(value.partial);
    } else appendSearchProjection(assembly, input);
  }
  const { records, docs, sections, includeInSite, metadataComplete } = assembly;
  mark("searchProjectionAssemblyMs");
  // Record visibility and source labels in one pass over occurrences. The old
  // sort rescanned occurrence arrays on every comparator call, multiplying
  // work by O(log records), and source flatMap allocated millions of slots.
  const visible = new Uint8Array(records.length),
    sourcesSeen = new Set();
  let occurrenceCount = 0;
  for (const record of records)
    for (const occurrence of record.o) {
      occurrenceCount++;
      if (!occurrence[3]) visible[record.id] = 1;
      if (occurrence[5]) sourcesSeen.add(occurrence[5]);
    }
  onWork?.({
    searchVisibilityRecords: records.length,
    searchVisibilityOccurrences: occurrenceCount,
  });
  // Separate physical ranges: filtering postings alone cannot avoid body IO
  // when a few visible records are scattered through every hidden-text pack.
  // The old and new comparators produce the same 0/1 keys and stable order.
  records.sort((a, b) => visible[b.id] - visible[a.id]);
  const visibleEnd = records.findIndex((r) => !visible[r.id]);
  const finalIds = documentPipeline ? new Int32Array(records.length) : null;
  records.forEach((r, id) => {
    if (finalIds) finalIds[r.id] = id;
    r.id = id;
  });
  if (finalIds)
    for (const mapping of documentMappings)
      for (let i = 0; i < mapping.length; i++) if (mapping[i] >= 0) mapping[i] = finalIds[mapping[i]];
  const boundary = visibleEnd < 0 ? records.length : visibleEnd;
  mark("searchVisibilitySortMs");
  const write = packWriter(collectionDir, {
    onWork,
    writeResource,
    signal,
    compressionCache,
  });
  const resource = process.env.AIRI_COMPILER_RESOURCES
    ? JSON.parse(process.env.AIRI_COMPILER_RESOURCES)
    : null;
  const postingSlots = resource?.searchPostingWorkers ?? Math.min(8, resource?.workers ?? 0);
  const pipelineTexts =
    resource?.searchTextOverlap === true &&
    Number.isSafeInteger(resource.compression) &&
    resource.compression > 0 &&
    resource.workers >= resource.compression + postingSlots;
  // These two pack families read only finalized record IDs and the visible
  // boundary; they do not read the inverted table. Separate posting/compression
  // slots in the resource plan make this overlap bounded rather than hidden.
  if (
    onPhase &&
    (!Number.isSafeInteger(resource?.compression) ||
      resource.compression < 1 ||
      !Number.isSafeInteger(resource?.workers))
  )
    throw Error("phase search requires an explicit resource budget");
  const compressionSlots = resource?.compression ?? 1;
  const postingWorkers = documentPipeline ? 1 : postingWorkerCount(records);
  if (onPhase)
    await onPhase(1 + (postingWorkers > 1 ? postingWorkers : 0) + (pipelineTexts ? compressionSlots : 0));
  const packingStarted = performance.now();
  const textJobs = pipelineTexts
    ? [write(records.slice(0, boundary), (r) => r.id), write(records.slice(boundary), (r) => r.id)]
    : [];
  let textsDrained = !pipelineTexts;
  void Promise.allSettled(textJobs).then(() => {
    textsDrained = true;
  });
  for (const job of textJobs) void job.catch(() => {});
  onWork?.({ searchTextPacksPipelined: Number(Boolean(pipelineTexts)) });
  try {
    const postingMergeStarted = performance.now();
    let postingMergeYields = 0;
    const postings = documentPipeline
      ? await mergeDocumentPostingPartials(documentPartials, documentMappings, boundary, vocabulary, {
          table: process.env.AIRI_COMPILER_POSTING_TABLE !== "0",
          signal,
          onYield: () => {
            postingMergeYields++;
          },
        })
      : await buildPostings(records, vocabulary, {
          signal,
          onWork,
          onWorkersDone: onPhase ? () => onPhase(1 + (textsDrained ? 0 : compressionSlots)) : undefined,
        });
    if (documentPipeline) {
      onWork?.({
        searchDocumentPartialsMerged: documentPartials.length,
        searchDocumentPostingMergeMs: performance.now() - postingMergeStarted,
        searchDocumentPostingMergeYields: postingMergeYields,
      });
      // Drop the phase-owned partial buffers before admitting compression work.
      documentPartials.length = 0;
      documentMappings.length = 0;
      if (onPhase) await onPhase(1 + (textsDrained ? 0 : compressionSlots));
    }
    if (onPhase && textsDrained) await onPhase(1);
    signal?.throwIfAborted();
    mark("searchPostingsBuildMs");
    const filterStarted = performance.now();
    const gramSynopsis = gramFilter ? gramFilterFromKeys(postings.keys()) : null;
    if (gramFilter) onWork?.({ searchGramFilterMs: performance.now() - filterStarted });
    // Keys are strings. Native default sorting has exactly the same UTF-16 order
    // as < / >, without invoking a JS tuple-destructuring comparator O(K log K) times.
    const table = postings instanceof PostingTable;
    const ordered = table
      ? postings.orderedRows(boundary)
      : [...postings.keys()].sort().map((key) => [key, postings.get(key)]);
    // The legacy layout is retained for controlled resource-strategy comparisons.
    // Both compute the visible prefix once and stream identical encoded rows.
    if (!table) for (const row of ordered) row.push(postingPrefixLength(row[1], boundary));
    const costs = createCostSketchPair(
      table
        ? ordered.costRows()
        : (function* () {
            for (const [key, ids, visible] of ordered) yield [key, ids.length, visible];
          })(),
    );
    onWork?.({ searchPostingTable: Number(table) });
    // Facet labels that power the filter UI live in the small metadata pack.
    // This keeps source-path completion instant without reading postings or body
    // packs. The final matcher still verifies the selected literal path.
    const sources = [...sourcesSeen].sort();
    mark("searchPrepackMs");
    const termRows = encodedTermRows(ordered, { onWork });
    onWork?.({ searchPackingIncludesEncoding: 1 });
    /* 五组包互不相干（各写自己那批内容寻址文件），一起压。压缩走 libuv 线程池，所以这里
     的并行是真的落在多个核上。数组顺序由 Promise.all 保证，与串行时逐项相同 ——
     manifest 里的包序决定客户端的读取范围，它随调度浮动就等于索引字节随调度浮动。 */
    if (onPhase) await onPhase(1 + compressionSlots);
    const [visibleTexts, foldedTexts, terms, facets] = await settledResults([
      pipelineTexts ? textJobs[0] : write(records.slice(0, boundary), (r) => r.id),
      pipelineTexts ? textJobs[1] : write(records.slice(boundary), (r) => r.id),
      write(termRows, (r) => r[0], { postings: true }),
      metadataComplete ? write(buildFacets(records, docs, collection), (r) => r[0]) : [],
    ]);
    if (onPhase) await onPhase(1);
    mark("searchPackingMs");
    onWork?.({ searchPackingTotalMs: performance.now() - packingStarted });
    const texts = [...visibleTexts, ...foldedTexts];
    const manifest = {
      v: 5,
      revision: 3,
      includeInSite,
      filters: metadataComplete,
      facets,
      encoding: "gzip-json-delta-v1",
      collection,
      texts,
      terms,
      ...(gramSynopsis ? { gramFilter: gramSynopsis } : {}),
      records: records.length,
      // All visible text IDs precede folded-only IDs. Every term posting
      // shares this boundary. Facets still require occurrence-level filtering.
      visibleRecords: boundary,
      occurrences: occurrenceCount,
    };
    // Strings deliberately retain serialization order through the canonical
    // compiler store; warm and cold compression must receive identical bytes.
    return {
      manifest: JSON.stringify(manifest),
      metadata: JSON.stringify({
        docs,
        sections,
        vocabulary: [...vocabulary].sort(),
        sources,
        costs,
      }),
    };
  } finally {
    // A failed posting stage may have already admitted native compressors.
    // Drain them before the generation is allowed to clean staged output.
    await Promise.allSettled(textJobs);
  }
}
