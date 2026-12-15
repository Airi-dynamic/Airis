/**
 * 正文分片：把 article 切成按需加载的片段，首屏只留骨架。
 *
 * 为什么需要：一个大型示例文档 的 article 单独就有 35.8MB / 61 万个元素。传输层
 * 拿不到 gzip（网关吞掉 Content-Encoding 却返回压缩字节，对象级不可用），所以
 * 那 35.8MB 必须原样过线；解析完还要常驻近 1GB 渲染进程内存，闲置换出后回来
 * 等同整页重载。content-visibility 只能省掉离屏的样式/布局，省不掉传输、解析
 * 和常驻内存 —— 那三项只能靠「不把正文放进 HTML」来解决。
 *
 * 契约沿用 review 的窗口机制（scripts/review/windows.mjs）：占位符带
 * data-search-window + data-window-owners 声明自己代持哪些 id，于是
 * DomCorpus 的可见性判断、命中计数、折叠状态传播全都不需要物化就能完成
 * （src/client/search/ui/dom.ts:101,183-189）。种子索引必须在分片之前算好，
 * 它记录的是宿主 id 与 childNodes 路径，对完整 article 才成立。
 *
 * 切割用源码偏移直接 splice，不做 parse5 反序列化：正文里有大量手写属性
 * 顺序与转义。直接切割可保留未改动正文的原始字节。
 */
import { parseFragment } from "parse5";
import { shardPlaceholderAttributes, inlineAppShardEstimatedHeight } from "./shard-placeholder.mjs";
import { treeSourceProjections } from "../../scripts/search/shard-search-projection.mjs";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { wrapPayload } from "../../scripts/page/payload-script.mjs";
import { sourceOwnerIds } from "../../scripts/authoring/source/source-id-index.mjs";
import { detachShardPlacement } from "../../src/shared/wire/shard-placement.mjs";
import { encodeInlinePayload } from "./inline-payload.mjs";

/* 与 search-assets 同级的按内容寻址目录。build-search-index 的 collectFiles
   只枚举正文页面，跳过这些资源载荷。 */
export const CONTENT_SHARD_DIR = "content-shards";
const SHARD_CACHE_SOURCE_LIMIT = 64 * 2 ** 20;
const SHARD_CACHE_PAYLOAD_LIMIT = 128 * 2 ** 20;
let retainedShardPlan;

function sameInsertions(left, right) {
  return (
    left.length === right.length &&
    left.every(([at, size], index) => at === right[index][0] && size === right[index][1])
  );
}

const attrOf = (node, name) => node.attrs?.find((a) => a.name === name)?.value ?? null;
const classesOf = (node) => (attrOf(node, "class") ?? "").split(/\s+/u);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
/* 结构骨架必须留在 DOM 里：
   - 标题决定 search-projection 的 slug/depth/crumb 累积，落进分片会让其后
     所有段落的章节归属出错（构建期是顺序遍历累积的，不是就地解析）；
   - summary 是折叠块的可见标签，折叠态下它就是唯一可见的内容；
   - style/script 一旦延迟，样式与内联数据会在物化前缺失。 */
const RESIDENT_TAGS = new Set([...HEADINGS, "summary", "style", "script", "template"]);
const isFlowWrapper = (node) =>
  (node.tagName === "section" && classesOf(node).includes("reader-section")) ||
  (node.tagName === "header" && classesOf(node).includes("section-head")) ||
  classesOf(node).includes("section-body") ||
  attrOf(node, "data-reader-flow") !== null;
const CONTEXT_FLOW = new Set([
  "ctx-prose",
  "ctx-phase",
  "ctx-phase-content",
  "ctx-collection-list",
  "ctx-case-list",
  "ctx-context-item",
  "ctx-context-item-card",
  "ctx-context-item-body",
  "ctx-overview-card",
  "ctx-overview-body",
  "ctx-common",
  "ctx-common-body",
  "ctx-case-item",
  "ctx-case",
  "ctx-case-body",
]);
const CONTEXT_PHASE_SHELLS = new Set(["ctx-prose", "ctx-phase"]);
const CONTEXT_LIST_SHELLS = new Set([
  "ctx-collection-list",
  "ctx-case-list",
  "ctx-context-item",
  "ctx-case-item",
]);

/* A graph block is sharded atomically. Its client controllers are attached on
   materialization and disposed before eviction. An embedded authored heading
   is an exception: keep its containing block resident so anchor/summary
   visibility remains valid even while the rest of the section is unloaded. */
const SHARDABLE_GEOMETRY = [
  "inline-app",
  "filetree",
  "callchain",
  "timeline",
  "matrix",
  "ownership",
  "gauge",
  "bytelayout",
];
const isShardableGeometry = (node) => {
  const classes = classesOf(node);
  return (
    attrOf(node, "data-chain") !== null ||
    attrOf(node, "data-diagram") !== null ||
    (classes.includes("custom-block") && SHARDABLE_GEOMETRY.some((kind) => classes.includes(kind)))
  );
};
const headingDescendant = (node) => {
  const pending = [...(node.childNodes ?? [])];
  while (pending.length) {
    const child = pending.pop();
    if (HEADINGS.has(child.tagName)) return true;
    pending.push(...(child.childNodes ?? []));
  }
  return false;
};
const isGeometryBlock = (node) => {
  return isShardableGeometry(node) && headingDescendant(node);
};
// Review rows already have their own virtual windows and payload ownership.
// Nesting those inside another lazy shard hides their owner map and prevents
// the review-window initializer from binding them. Keep the compact window
// skeleton resident, not the source rows themselves.
const isReviewWindowContainer = (node) => attrOf(node, "data-review-diff") !== null;
// A code surface binds its <code> child at scan time (code-surfaces.mjs); a
// lazy shard nested inside <pre> leaves it with no CODE child, so the block never
// gets its cold menu or editor. Shard an oversized surface whole, never inside.
const isCodeSurface = (node) => node.tagName === "pre" && attrOf(node, "data-code-artifact") !== null;

/* 高度估算：按分片内容的字节数折算，让首帧的总 scrollHeight 自然接近真实值 ——
   滚动条不跳比单个分片估得准更重要。运行时卸载前会用实测高度覆盖它
   （与 review-windows.ts 同一手法），所以估值只需管到首次显示。

   36.0 是在 一个大型示例文档 上全量物化后实测的聚合值（35.65MB 分片内容 ↔
   1,037,149px）。不能用整篇 article 的 22.8 B/px：常驻下来的标题与几何块
   相对字节数「个子高」，被卸载的正文（散文与源码）则字节密得多，拿全篇均值
   套在分片上会把占位撑高 1.58 倍 —— 实测 scrollHeight 会从 157 万虚报到 221 万，
   读者往下滚时页面持续缩短。
   单个分片的比值散布很宽（p10≈5、p90≈67），这里刻意只校准聚合值：
   总高度决定滚动条是否稳定，而单片误差在物化后立刻被实测高度取代。 */
// The common placeholder encoder applies this estimate.

/** 内联载荷：与 review/render.mjs 的 jsonScript 同规则，`<` 必须转义。 */
const inlinePayload = encodeInlinePayload;

/**
 * @param html 完整页面 HTML（种子索引已注入）
 * @param budgetBytes 单个分片的字节预算
 * @param emit 外置载荷写盘回调 `(buffer, digest) => 相对 URL`；不传则内联
 * @param parsedArticle prepareSearchHtml 的一次性结构交接；独立调用仍自行解析
 */
export function prepareContentShards(
  html,
  {
    budgetBytes = 131072,
    minShardBytes = 4096,
    emit = null,
    parsedArticle = null,
    onWork = null,
    onPartition = null,
    onShard = null,
    encodePayload = null,
    planningOnly = false,
  } = {},
) {
  const profileStarted = onWork ? performance.now() : 0;
  const opening = /<article\b[^>]*\bclass="[^"]*\bcontent\b[^"]*"[^>]*>/u.exec(html);
  if (!opening) return { html, shards: [] };
  const openFinished = onWork ? performance.now() : 0;
  const start = opening.index;
  let article,
    mapOffset = (offset) => offset,
    reusedArticle = false,
    articleDigestSkipped = false,
    handoffRejected = false,
    articleSource = null,
    insertionCount = 0,
    prefixMs = 0;
  if (
    parsedArticle?.start === start &&
    (!parsedArticle.minShardBudget || budgetBytes >= parsedArticle.minShardBudget) &&
    parsedArticle.article?.sourceCodeLocation &&
    Array.isArray(parsedArticle.insertions) &&
    (/^[a-f0-9]{64}$/u.test(parsedArticle.digest) ||
      (parsedArticle.digestDeferred === true && parsedArticle.pageHtml === html))
  ) {
    article = parsedArticle.article;
    const insertions = parsedArticle.insertions;
    insertionCount = insertions.length;
    const prefixStarted = onWork ? performance.now() : 0;
    const prefix = new Array(insertions.length);
    let total = 0;
    for (let i = 0; i < insertions.length; i++) prefix[i] = total += insertions[i][1];
    if (onWork) prefixMs = performance.now() - prefixStarted;
    // parse5 offsets refer to the source before search-owner attributes were
    // inserted. An upper-bound lookup maps every node boundary into the new
    // source exactly, including insertions inside a candidate shard.
    mapOffset = (offset) => {
      let lo = 0,
        hi = insertions.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (insertions[mid][0] <= offset) lo = mid + 1;
        else hi = mid;
      }
      return offset + (lo ? prefix[lo - 1] : 0);
    };
    // Page assembly may have changed markup after the search walk (review
    // windows, authored scripts, etc.). A stale tree must never cut a different
    // article: verify its exact post-owner bytes before using its positions.
    // The renderer may hand over the exact final page string; if every later
    // transform preserved that string, equality proves the article bytes too.
    // Otherwise keep the original digest check, including UTF-8 normalization.
    articleSource = html.slice(start, start + mapOffset(article.sourceCodeLocation.endOffset));
    articleDigestSkipped = parsedArticle.pageHtml === html;
    reusedArticle =
      articleDigestSkipped ||
      createHash("sha256").update(articleSource).digest("hex") === parsedArticle.digest;
    if (!reusedArticle) {
      handoffRejected = true;
      article = null;
      articleSource = null;
      mapOffset = (offset) => offset;
    }
  }
  if (!reusedArticle) {
    // prepareSearchHtml appends the generated seed after the parser-closed
    // outer article. Standalone callers still need their own structural parse.
    const seedAt = html.indexOf('<script id="airi-page-search"', start);
    const input = seedAt < 0 ? html.slice(start) : html.slice(start, seedAt);
    // Nested <article> cards require the parser to find the outer boundary.
    let fragment = parseFragment(input, { sourceCodeLocationInfo: true });
    article = fragment.childNodes.find((node) => node.tagName === "article");
    // An authored marker inside the article is not the generated boundary.
    if (seedAt >= 0 && !article?.sourceCodeLocation?.endTag) {
      fragment = parseFragment(html.slice(start), { sourceCodeLocationInfo: true });
      article = fragment.childNodes.find((node) => node.tagName === "article");
    }
  }
  if (!article?.sourceCodeLocation) return { html, shards: [] };
  const articleFinished = onWork ? performance.now() : 0;
  const end = start + mapOffset(article.sourceCodeLocation.endOffset);
  const source = articleSource ?? html.slice(start, end);
  // The parsed-article handoff first proves this exact generation. Its opaque
  // ID index then binds the exact post-owner bytes once; stale/missing indexes
  // retain the standalone scanner, independently of parser reuse.
  const idsInRange =
    reusedArticle && typeof parsedArticle.sourceIdIndex?.forSource === "function"
      ? parsedArticle.sourceIdIndex.forSource(source)
      : null;
  const idWork = {
    sourceIdIndexedRanges: 0,
    sourceIdIndexedOccurrences: 0,
    sourceIdRangeFallbacks: 0,
    sourceIdScannedUnits: 0,
  };
  const countIds = (values) => {
    for (const [key, value] of Object.entries(values)) idWork[key] += value;
  };
  const sourceFinished = onWork ? performance.now() : 0;
  /* 增量构建在「内容与渲染管线均未变化」时会跳过 Astro 重渲染
     （build-site.mjs 的 forceRender 判定），此时 postbuild 读到的是上一轮
     已经处理过的产物。没有这道闸，第二次构建会把占位符当正文再切一遍，
     正文越切越空。与 prepare-search-html.mjs 的种子幂等检查同一理由。
     只能在 article 范围内判定：本脚本运行时 CSS 与 app bundle 已经内联进同一
     份 HTML，而它们本身就含 `.content-shard` 与 `[data-shard]` 这两个字面量
     （水合器的选择器）。按整页判定会让每一页都误判成「已处理」而直接跳过。 */
  const alreadySharded = source.includes("data-shard");
  const scanFinished = onWork ? performance.now() : 0;
  if (alreadySharded) return { html, shards: [], reused: true };
  /* parse5 是对 html.slice(start) 解析的，sourceCodeLocation 的偏移已经是相对
     这个切片的，可以直接当 source 的下标用 —— 不要再减一次 start。 */

  const unitRanges = reusedArticle
    ? (parsedArticle.unitRanges ?? []).map(({ from, to }) => ({ from: mapOffset(from), to: mapOffset(to) }))
    : [];
  // Unit boundaries are certified by the page planner. Never infer them from
  // node names or cut arbitrary HTML5 repair regions to gain reuse.
  let previousEnd = 0;
  for (const unit of unitRanges) {
    if (
      !Number.isSafeInteger(unit.from) ||
      !Number.isSafeInteger(unit.to) ||
      unit.from < previousEnd ||
      unit.to <= unit.from ||
      unit.to > source.length
    )
      throw Error("invalid independent shard unit boundary");
    previousEnd = unit.to;
  }
  const unitFor = (from, to) => {
    let lo = 0,
      hi = unitRanges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (unitRanges[mid].to <= from) lo = mid + 1;
      else hi = mid;
    }
    const unit = unitRanges[lo];
    return !unit || unit.from >= to ? -1 : unit.from <= from && unit.to >= to ? lo : -2;
  };
  let insertionDelta = 0;
  const ownerInsertions = unitRanges.length
    ? (parsedArticle.ownerInsertions ?? []).map(([at, text]) => {
        const item = [at + insertionDelta, text];
        insertionDelta += text.length;
        return item;
      })
    : [];
  const priorPlan = retainedShardPlan;
  const planReused = Boolean(
    process.env.AIRI_COMPILER_SHARD_CACHE !== "0" &&
    !encodePayload &&
    emit &&
    reusedArticle &&
    parsedArticle?.parseReused &&
    parsedArticle?.projectionReused &&
    priorPlan?.article === article &&
    priorPlan.source.length === source.length &&
    priorPlan.budgetBytes === budgetBytes &&
    priorPlan.minShardBytes === minShardBytes &&
    sameInsertions(priorPlan.insertions, parsedArticle.insertions) &&
    priorPlan.cuts.length === priorPlan.payloads.length,
  );
  const visibilityBlocks = planReused
    ? priorPlan.visibilityBlocks.map((block) =>
        priorPlan.source.slice(block.from, block.to) === source.slice(block.from, block.to)
          ? block
          : { ...block, updates: treeSourceProjections(block.node, { source, mapOffset }) },
      )
    : [];
  const cuts = planReused ? priorPlan.cuts.map((cut) => ({ ...cut })) : [];
  const contextFlow = new WeakSet();
  const contextSliceBudget = Math.max(minShardBytes, budgetBytes / 2);
  const wholeContexts = new WeakSet();
  /* 只有骨架标签会打断一段连续的可卸载兄弟节点。文本节点（多为标签间的换行与
     缩进）不算骨架，否则每个空白都会把兄弟序列切碎成上千个几十字节的分片。 */
  const isResident = (node) =>
    !!node.tagName &&
    (RESIDENT_TAGS.has(node.tagName) ||
      isFlowWrapper(node) ||
      contextFlow.has(node) ||
      // A short chapter background belongs to its already-resident heading.
      // Fetching a separate payload for a few hidden paragraphs makes its
      // disclosure slower than the surrounding native code controls. Larger
      // backgrounds still use the normal coarse shard budget and eviction.
      (classesOf(node).includes("section-context") && spanOf(node) <= minShardBytes) ||
      // Frame tools must retain their direct-child layout and stay available
      // while the body is evicted. A shard wrapper moves them below the block.
      classesOf(node).some(
        (name) => name === "reader-block-tools" || name === "ctx-toolbar" || name === "ctx-foot",
      ) ||
      isGeometryBlock(node) ||
      isReviewWindowContainer(node));
  const spanOf = (node) =>
    mapOffset(node.sourceCodeLocation.endOffset) - mapOffset(node.sourceCodeLocation.startOffset);
  const hasElementChild = (node) => (node.childNodes ?? []).some((child) => child.tagName);
  // A small wrapper can contain independently initialized components too.
  // Descend through its shell so their geometry/window ownership stays live.
  // Do not promote every nested source heading: doing so fragments otherwise
  // batchable code cards below minShardBytes and materializes their entire DOM.
  // Each ancestor is marked once, so this is linear in the tree.
  const residentStarted = onWork ? performance.now() : 0;
  const residentDescendants = new WeakSet(),
    pending = [article];
  const retainPath = (node) => {
    for (let p = node.parentNode; p && p !== article && !residentDescendants.has(p); p = p.parentNode)
      residentDescendants.add(p);
  };
  if (!planReused) {
    while (pending.length) {
      const node = pending.pop();
      // A source card can otherwise leave dozens of summaries and shard
      // addresses resident. Mount its frame and folds together when the entire
      // card fits in two normal shards. Large cards still split by phase.
      const context = node.sourceCodeLocation && attrOf(node, "data-context-body") !== null;
      let host = context && node.parentNode?.parentNode;
      if (host && attrOf(host, "data-block-fold") !== null) host = host.parentNode;
      if (
        host?.sourceCodeLocation &&
        classesOf(host).includes("context-host") &&
        spanOf(host) <= budgetBytes * 2
      )
        wholeContexts.add(host);
      // Preserve the actual details/list/grid shells. Their prose can arrive
      // per card without wrapping list items or disturbing the phase headers.
      if (context && !wholeContexts.has(host) && spanOf(node) > contextSliceBudget) {
        retainPath(node);
        const flow = [node];
        while (flow.length) {
          const shell = flow.pop();
          contextFlow.add(shell);
          const listShell = classesOf(shell).some((name) => CONTEXT_LIST_SHELLS.has(name));
          for (const child of shell.childNodes ?? []) {
            const classes = classesOf(child);
            if (
              child.sourceCodeLocation &&
              classes.some((name) => CONTEXT_FLOW.has(name)) &&
              (listShell ||
                classes.some((name) => CONTEXT_PHASE_SHELLS.has(name)) ||
                spanOf(child) > contextSliceBudget)
            )
              flow.push(child);
          }
        }
      }
      // Preserve the independently toggled source labels without materializing
      // every geometry block merely to answer a query. Reuse the parsed tree's
      // offsets; owner attributes live in the post-search source string.
      if (
        isShardableGeometry(node) &&
        ["has-tree-sources", "timeline", "matrix"].some((name) => classesOf(node).includes(name))
      ) {
        visibilityBlocks.push({
          from: mapOffset(node.sourceCodeLocation.startOffset),
          to: mapOffset(node.sourceCodeLocation.endOffset),
          visible: classesOf(node).includes("is-tree-source-visible"),
          updates: treeSourceProjections(node, { source, mapOffset }),
          node,
        });
      }
      if (
        node !== article &&
        (isGeometryBlock(node) || isReviewWindowContainer(node) || isShardableGeometry(node))
      ) {
        retainPath(node);
        continue;
      }
      pending.push(...(node.childNodes ?? []));
    }
  }
  const residentFinished = onWork ? performance.now() : 0;

  const flush = (run) => {
    if (!run.length) return;
    const from = mapOffset(run[0].sourceCodeLocation.startOffset);
    const to = mapOffset(run.at(-1).sourceCodeLocation.endOffset);
    // 纯空白或过小的片段留在原地：一次请求的固定开销远大于这几百字节，
    // 而且它们撑不出可信的占位高度。
    if (to - from < minShardBytes && unitFor(from, to) < 0) return;
    if (!source.slice(from, to).trim()) return;
    cuts.push({ from, to });
  };

  const walk = (node) => {
    let run = [];
    let runBytes = 0,
      runUnit = -1;
    for (const child of node.childNodes ?? []) {
      if (!child.sourceCodeLocation) continue; // 解析器补全的节点没有源码位置
      if (isResident(child)) {
        // 保留骨架节点，容器的正文继续分片。
        flush(run);
        run = [];
        runBytes = 0;
        if (isFlowWrapper(child) || contextFlow.has(child)) walk(child);
        continue;
      }
      if (residentDescendants.has(child)) {
        flush(run);
        run = [];
        runBytes = 0;
        walk(child);
        continue;
      }
      const childUnit = unitFor(
        mapOffset(child.sourceCodeLocation.startOffset),
        mapOffset(child.sourceCodeLocation.endOffset),
      );
      if (childUnit === -2) {
        flush(run);
        run = [];
        runBytes = 0;
        runUnit = -1;
        if (!hasElementChild(child)) throw Error("shard unit boundary crosses a leaf");
        walk(child);
        continue;
      }
      if (run.length && childUnit !== runUnit) {
        flush(run);
        run = [];
        runBytes = 0;
      }
      runUnit = childUnit;
      const bytes = spanOf(child);
      // 单个节点就超预算（长 DSL 图块、大段源码上下文）时向内递归，
      // 否则百 MB 级文档会退化成「一个分片装下整章」。
      if (
        bytes > budgetBytes &&
        !wholeContexts.has(child) &&
        hasElementChild(child) &&
        !isShardableGeometry(child) &&
        !isCodeSurface(child)
      ) {
        flush(run);
        run = [];
        runBytes = 0;
        walk(child);
        continue;
      }
      if (runBytes + bytes > budgetBytes && run.length) {
        flush(run);
        run = [];
        runBytes = 0;
      }
      run.push(child);
      runBytes += bytes;
    }
    flush(run);
  };
  if (!planReused) walk(article);
  const cutFinished = onWork ? performance.now() : 0;
  cuts.sort((a, b) => a.from - b.from);
  // Token classes in the shared article refer to the page-level Shiki palette.
  // Preserve that presentation context without reparsing the full page.
  onPartition?.({ article, source, cuts, mapOffset, paletteSource: html.slice(0, start) });
  if (planningOnly) return { partition: { count: cuts.length }, shards: [] };
  if (!cuts.length) {
    if (retainedShardPlan?.article === article) retainedShardPlan = null;
    return { html, shards: [] };
  }
  const planFinished = onWork ? performance.now() : 0;
  let ownerMs = 0,
    payloadMs = 0;

  const shards = [];
  const parts = [];
  const payloadCacheRows = [];
  let payloadsReused = 0,
    payloadBytesReused = 0,
    payloadCacheBytes = 0;
  let cursor = 0;
  cuts.sort((a, b) => a.from - b.from);
  for (const [index, cut] of cuts.entries()) {
    const content = source.slice(cut.from, cut.to);
    const detached = ownerInsertions.length
      ? detachShardPlacement(content, cut.from, ownerInsertions)
      : { content, placement: [] };
    const placement = detached.placement;
    const id = `airi-shard-${index}`;
    const ownerStarted = onWork ? performance.now() : 0;
    // id 提取与 windows.mjs:17 同规则：种子索引的 o 字段指向这些宿主，占位符
    // 必须代持它们，否则未物化命中会因为「宿主不在 DOM 里」被判为不可见。
    const cached =
      planReused &&
      priorPlan.cuts[index].from === cut.from &&
      priorPlan.cuts[index].to === cut.to &&
      priorPlan.source.slice(cut.from, cut.to) === content
        ? priorPlan.payloads[index]
        : null;
    const owners =
      cached?.owners ??
      (idsInRange
        ? idsInRange(cut.from, cut.to, countIds)
        : ((idWork.sourceIdScannedUnits += content.length), sourceOwnerIds(content)));
    const visibility = visibilityBlocks
      .filter((block) => block.from >= cut.from && block.to <= cut.to)
      .sort((a, b) => a.from - b.from)
      .map((block) => ({ visible: block.visible, updates: block.updates }));
    const bytes = cached?.bytes ?? Buffer.byteLength(content);
    if (onWork) ownerMs += performance.now() - ownerStarted;
    const occurrence = {
      id,
      placement,
      visibility,
      owners,
      bytes,
      estimatedHeight: inlineAppShardEstimatedHeight(content),
      hasDiagram: content.includes("data-diagram="),
    };
    const attrs = shardPlaceholderAttributes(occurrence);
    let sibling = "";
    if (emit) {
      const payloadStarted = onWork ? performance.now() : 0;
      // 载荷是脚本包装过的 gzip（见 payload-script.mjs）：摘要与文件名都按落盘
      // 内容算，`file:` 下浏览器才能用经典 <script src> 把它带进页面。
      // Level 6 gives essentially the same transfer size for this corpus but
      // avoids level 9's disproportionate CPU cost on thousands of shards.
      const encoded = encodePayload?.(detached.content);
      const payload =
        encoded?.value ??
        cached?.payload ??
        wrapPayload(gzipSync(Buffer.from(detached.content, "utf8"), { level: 6 }));
      const digest = encoded?.digest ?? cached?.digest ?? createHash("sha256").update(payload).digest("hex");
      const packedBytes = encoded?.bytes ?? payload.length;
      const file = emit(payload, digest);
      if (!encodePayload) payloadCacheRows.push({ payload, digest, owners, bytes });
      payloadCacheBytes += packedBytes;
      if (cached) {
        payloadsReused++;
        payloadBytesReused += payload.length;
      }
      if (onWork) payloadMs += performance.now() - payloadStarted;
      attrs.push(`data-shard-file="${file}"`);
      // digest 进 HTML，stampPageVersion 因此能透传覆盖分片内容的变化，
      // page-version.mjs 不需要改（它只摘要 HTML）。
      attrs.push(`data-shard-digest="${digest}"`);
      shards.push({ id, file, digest, bytes, packedBytes, ...(placement.length ? { placement } : {}) });
    } else {
      sibling = `<script type="application/json" data-window-content="${id}" data-search-ignore>${inlinePayload(detached.content)}</script>`;
      shards.push({ id, bytes, inline: true, ...(placement.length ? { placement } : {}) });
    }
    onShard?.({
      ...occurrence,
      from: cut.from,
      to: cut.to,
      content: detached.content,
      delivery: shards.at(-1),
    });
    parts.push(source.slice(cursor, cut.from), `<div ${attrs.join(" ")}></div>${sibling}`);
    cursor = cut.to;
  }
  parts.push(source.slice(cursor));
  const output = html.slice(0, start) + parts.join("") + html.slice(end);
  if (
    process.env.AIRI_COMPILER_SHARD_CACHE !== "0" &&
    !encodePayload &&
    emit &&
    parsedArticle?.article === article &&
    Array.isArray(parsedArticle.insertions) &&
    source.length <= SHARD_CACHE_SOURCE_LIMIT &&
    payloadCacheBytes <= SHARD_CACHE_PAYLOAD_LIMIT &&
    (!retainedShardPlan ||
      retainedShardPlan.article === article ||
      source.length >= retainedShardPlan.source.length)
  )
    retainedShardPlan = {
      article,
      source,
      budgetBytes,
      minShardBytes,
      insertions: parsedArticle.insertions.map(([at, size]) => [at, size]),
      cuts: cuts.map((cut) => ({ ...cut })),
      payloads: payloadCacheRows,
      visibilityBlocks,
    };
  if (onWork) {
    const total = performance.now() - planFinished;
    onWork({
      pageShardPlanMs: planFinished - profileStarted,
      pageShardBoundaryMs: residentStarted - profileStarted,
      pageShardOpenMs: openFinished - profileStarted,
      pageShardArticleMs: articleFinished - openFinished,
      pageShardArticleReused: Number(reusedArticle),
      pageShardArticleDigestSkipped: Number(articleDigestSkipped),
      pageShardHandoffRejected: Number(handoffRejected),
      pageShardInsertions: insertionCount,
      pageShardPrefixMs: prefixMs,
      pageShardSourceMs: sourceFinished - articleFinished,
      pageShardReusedScanMs: scanFinished - sourceFinished,
      pageShardResidentMs: residentFinished - residentStarted,
      pageShardCutWalkMs: cutFinished - residentFinished,
      pageShardOwnersMs: ownerMs,
      pageShardPayloadMs: payloadMs,
      pageShardAssemblyMs: Math.max(0, total - ownerMs - payloadMs),
      pageShardCount: cuts.length,
      pageShardPlanReused: Number(planReused),
      pageShardPayloadsReused: payloadsReused,
      pageShardPayloadBytesReused: payloadBytesReused,
      ...idWork,
    });
  }
  return { html: output, shards };
}
