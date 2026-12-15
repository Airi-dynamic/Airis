import { projectNativeReadingMap, attachReadingMap } from "../../render/minimap/reading-map.mjs";
/**
 * 共享的单页交付变换，由正式编译器的页面模板调用。
 * compilePage 统一搜索、分片和客户端资源；配置与文件适配器由宿主保留。
 * 产物目录、客户端脚本、计时器与缓存均由调用方传入，不负责整站调度。
 *
 * 文件适配器通过临时文件与 rename 提交，编译器直接消费返回的不可变载荷。
 */
import { SEARCH_PROJECTION_VERSION } from "../../src/shared/search/search-projection.mjs";
import { nativeSearchProjectionPlan } from "../../compiler/search/projection/search-projection-plan.mjs";

import { stampPageVersion } from "./page-version.mjs";
import { readerCompanions } from "./browser/reader-companions.mjs";
import {
  prepareSearchHtml,
  externalizeSearchSeed,
  preloadPageSearchSeed,
  SEARCH_SEED_DIR,
} from "../../render/search/prepare-search-html.mjs";
import { prepareContentShards, CONTENT_SHARD_DIR } from "../../render/content/prepare-content-shards.mjs";
import { produceTocPayload } from "./toc-payload.mjs";
import { compactRichHeadings } from "../../render/content/prepare-rich-headings.mjs";
import { prepareDetailPayloads } from "../../render/content/prepare-detail-payloads.mjs";
import { placeReaderEntry } from "../../render/reader/reader-entry.mjs";
import { projectSearchPage } from "../search/build-search-worker.mjs";
import { readPageSearch } from "../../render/search/prepare-search-html.mjs";

export const DIAGRAM_MARKER = 'class="custom-block diagram dg ';

function pageHasDiagram(html) {
  if (!html.includes(DIAGRAM_MARKER) && !html.includes("data-shard-has-diagram")) return false;
  // Match opening tags and their complete attributes. Source displayed in
  // a code fence can contain either marker as text.
  const tags =
    /<!--[^]*?-->|<(?:script|style)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[^]*?<\/(?:script|style)>|<(?:figure|div|section)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/giu;
  const attributes = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu;
  for (const [, tag] of html.matchAll(tags)) {
    if (!tag) continue;
    for (const [, name, double, single, unquoted] of tag.matchAll(attributes)) {
      if (name === "data-shard-has-diagram") return true;
      if (name === "class") {
        const classes = (double ?? single ?? unquoted ?? "").split(/\s+/u);
        if (["custom-block", "diagram", "dg"].every((value) => classes.includes(value))) return true;
      }
    }
  }
  return false;
}

export const htmlSafeScript = (source) => source.replace(/<\/script/giu, "<\\/script");

/** A well-formed JS string is already the exact UTF-8 round trip. Generated
 * page shells are normally well formed, so avoid encoding and decoding tens
 * of MiB just to establish that fact. Preserve replacement semantics for
 * unpaired surrogates supplied by other callers. */
export function normalizePageInput(raw) {
  if (typeof raw !== "string") return Buffer.from(raw).toString("utf8");
  return raw.isWellFormed() ? raw : Buffer.from(raw).toString("utf8");
}

/** 三个 bundle 各自转义一次；worker 在启动时调一次，逐页复用。 */
export function clientScripts(artifacts) {
  return {
    app: artifacts.appJS === undefined ? undefined : htmlSafeScript(artifacts.appJS),
    companions: Object.fromEntries(Object.keys(readerCompanions).map((name) => [name, artifacts[name]])),
    portal: artifacts.portalJS === undefined ? undefined : htmlSafeScript(artifacts.portalJS),
    diagram: artifacts.diagramJS === undefined ? undefined : htmlSafeScript(artifacts.diagramJS),
  };
}

/* Astro 会为首屏图片注入 <link rel="preload" as="image">，单文件产物一并移除 */
const EXTERNAL_SCRIPT_RE = /<script\b[^>]*\bsrc=["'][^"']*["'][^>]*>\s*<\/script>/g;
const PRELOAD_LINK_RE = /<link\b[^>]*\brel=["']preload["'][^>]*\/?>/g;
const CLIENT_PLACEHOLDER_RE =
  /<script\b[^>]*\bdata-airi-client-placeholder(?:=["'][^"']*["'])?[^>]*>\s*<\/script>/g;
const PORTAL_CLIENT_PLACEHOLDER_RE =
  /<script\b[^>]*\bdata-airi-portal-client-placeholder(?:=["'][^"']*["'])?[^>]*>\s*<\/script>/g;

/** One pure page transformation shared by the compiler and legacy file adapter.
 * The returned payloads are immutable outputs, not temporary page files. */
export function compilePage(
  raw,
  {
    scripts,
    timers,
    captureSearch = false,
    pageId,
    parsedArticle = null,
    preparedSearch = null,
    deferPageVersion = false,
    deferNativeSearchSeed = false,
    nativeSearchSeed = null,
    compactSearchProjection = false,
    externalToc = false,
    compactHeadings = false,
    encodeShardPayload = null,
    pageTransform,
  },
) {
  if (typeof pageId !== "string" || !pageId) throw Error("page transformation requires an identity");
  const { searchSeedMinBytes, contentShardBudgetBytes, contentShardMinBytes } = pageTransform;
  if (
    [searchSeedMinBytes, contentShardBudgetBytes, contentShardMinBytes].some((value) => value === undefined)
  )
    throw TypeError("page transformation requires captured options");
  const { timeSync } = timers;
  const payloads = new Map();
  // Match the original writeFile/readFile UTF-8 boundary even for unpaired
  // surrogates in caller strings; cached and uncached paths must agree.
  let html = timeSync("rawNormalize", () => normalizePageInput(raw));
  // A displayed source excerpt can contain the portal marker as text.
  const isPortal =
    /^\s*(?:<!doctype html>\s*)?<html\b(?:[^"'<>]|"[^"]*"|'[^']*')*\sdata-page-kind="portal"(?=\s|>)/iu.test(
      html,
    );
  const hasDiagram = pageHasDiagram(html);
  html = html.replace(EXTERNAL_SCRIPT_RE, "");
  html = html.replace(PRELOAD_LINK_RE, "");
  html = html.replace(CLIENT_PLACEHOLDER_RE, "");
  html = html.replace(PORTAL_CLIENT_PLACEHOLDER_RE, "");
  // 替换串一律用函数形式：字符串形式下 "$&" 等序列有特殊语义，
  // minify 后的 JS 里必然出现（如 `$&&`），会把注入脚本整个损坏。
  const pageJS = isPortal ? scripts.portal : scripts.app;
  if (!pageJS || (hasDiagram && !scripts.diagram)) throw Error("missing requested page client artifact");
  let searchProjection,
    shardArticle = parsedArticle;
  html = timeSync("searchHtml", () =>
    prepareSearchHtml(html, {
      onArticle: (value) => {
        shardArticle = value;
      },
      onProjection: captureSearch
        ? (value) => {
            searchProjection = value;
          }
        : null,
      measure: timeSync,
    }),
  );
  // The native delivery callback authenticates the exact article and seed in
  // the transformed page. Script/head normalization outside that boundary need
  // not discard the structured projection and parse its JSON again.
  const directDelivery =
    !isPortal && shardArticle?.consumeDelivery ? shardArticle.consumeDelivery(html) : null;
  const directSearchHandoff = Boolean(captureSearch && directDelivery?.searchProjection);
  if (directSearchHandoff) {
    const projection = directDelivery.searchProjection;
    if (
      projection.projection !== SEARCH_PROJECTION_VERSION ||
      !Array.isArray(projection.sections) ||
      (!nativeSearchProjectionPlan(projection) && !Array.isArray(projection.b))
    )
      throw Error("invalid native delivery search projection");
    searchProjection = projection;
  }
  const searchSeedHandoff = Boolean(
    captureSearch &&
    !searchProjection &&
    preparedSearch?.pageHtml === html &&
    preparedSearch.projection?.projection === SEARCH_PROJECTION_VERSION &&
    Array.isArray(preparedSearch.projection.sections) &&
    (nativeSearchProjectionPlan(preparedSearch.projection) || Array.isArray(preparedSearch.projection.b)),
  );
  if (searchSeedHandoff) searchProjection = preparedSearch.projection;
  if (captureSearch && !searchProjection) {
    // Idempotent callers can already contain a seed. Preserve the existing
    // strict failure for external seeds; never silently return empty content.
    searchProjection = timeSync("searchSeedRead", () => readPageSearch(html));
  }
  /* 正文分片必须在种子索引之后：种子记录的是宿主 id 与 childNodes 路径，
     只有对完整 article 才成立（prepare-search-html.mjs 的 o / a 字段）。 */
  let shards = [];
  let readingMap = null;
  if (directDelivery) {
    const direct = directDelivery;
    shards = direct.shards;
    for (const [name, value] of direct.payloads) payloads.set(name, value);
    readingMap = direct.readingMap;
    html = attachReadingMap(html, readingMap.manifest);
    timers.syncs.pageUnitDeliveryPayloadReferences = direct.payloads.size;
  } else if (!isPortal) {
    const result = timeSync("shards", () =>
      prepareContentShards(html, {
        parsedArticle: shardArticle,
        encodePayload: encodeShardPayload,
        onPartition: () => {
          readingMap = projectNativeReadingMap();
        },
        budgetBytes: contentShardBudgetBytes,
        minShardBytes: contentShardMinBytes,
        onWork: (delta) => Object.assign(timers.syncs, delta),
        emit: (buffer, digest) => {
          const name = `${CONTENT_SHARD_DIR}/${digest}.bin`;
          payloads.set(name, buffer);
          return name;
        },
      }),
    );
    html = result.html;
    shards = result.shards;
    if (readingMap) html = attachReadingMap(html, readingMap.manifest);
  }
  /* 种子索引外置。放在摘要之前：外置后的标签带着载荷 digest，摘要因此照样透传
     种子内容的变化；放在之后就得在摘要已经写死的 HTML 上再动一刀。
     4 步的 buildCollectionIndex 仍要读回种子，它改成从旁挂载荷读
     （build-search-worker.mjs 给 readPageSearch 传 readSeed）。 */
  let seed = { bytes: 0, packedBytes: 0 };
  let seedDigest = null;
  const deferredSeedProjection =
    deferNativeSearchSeed &&
    directSearchHandoff &&
    nativeSearchProjectionPlan(directDelivery.searchProjection)
      ? directDelivery.searchProjection
      : null;
  if (nativeSearchSeed) {
    if (!directDelivery || isPortal) throw Error("Placed source search lost its native delivery boundary");
    const pattern = /<script id="airi-page-search"[^>]*>[\s\S]*?<\/script>/u;
    if (!pattern.test(html)) throw Error("Placed source search lost its delivery placeholder");
    const marker = nativeSearchSeed.inline
      ? `<script id="airi-page-search" type="application/json" data-search-ignore data-projection="${SEARCH_PROJECTION_VERSION}">${JSON.stringify(nativeSearchSeed.inline).replaceAll("<", "\\u003c")}</script>`
      : `<script id="airi-page-search" type="application/json" data-search-ignore data-projection="${SEARCH_PROJECTION_VERSION}" data-bytes="${nativeSearchSeed.bytes}" data-seed-file="${nativeSearchSeed.file}" data-seed-digest="${nativeSearchSeed.body}" data-seed-encoding="${nativeSearchSeed.encoding}"></script>`;
    html = html.replace(pattern, () => marker);
    seed = { bytes: nativeSearchSeed.bytes ?? 0, packedBytes: 0 };
    seedDigest = nativeSearchSeed.body ?? null;
  } else if (!isPortal && !deferredSeedProjection) {
    // 小投影随正文交付，较大的投影独立寻址，CSS 换版时仍可复用。
    const result = timeSync("seeds", () =>
      externalizeSearchSeed(
        html,
        (buffer, digest) => {
          seedDigest = digest;
          const name = `${SEARCH_SEED_DIR}/${digest}.bin`;
          payloads.set(name, buffer);
          return name;
        },
        { minBytes: searchSeedMinBytes, deferredSeed: directDelivery?.deferredSearchSeed },
      ),
    );
    html = result.html;
    seed = result;
    timers.syncs.pageSeedIntermediateHtmlBytesAvoided = directDelivery?.deferredSearchSeed ? result.bytes : 0;
  }
  /* Directory structure, text and exact row markup are separate range products.
     Boot reads their roots; the sidebar and its native mirror prepare only
     requested rows through the same HTTP/file payload channel. */
  if (externalToc && !isPortal) {
    html = timeSync("tocPayload", () => {
      const result = produceTocPayload(html);
      for (const [file, bytes] of result.payloads ?? []) payloads.set(file, bytes);
      return result.html;
    });
  }
  let richHeadings = { count: 0, bytes: 0 };
  if (compactHeadings && !isPortal) {
    const result = timeSync("richHeadings", () =>
      compactRichHeadings(html, (buffer, digest) => {
        const name = `${CONTENT_SHARD_DIR}/${digest}.bin`;
        payloads.set(name, buffer);
        return name;
      }),
    );
    html = result.html;
    richHeadings = result;
    html = timeSync("detailPayloads", () =>
      prepareDetailPayloads(html, (path, bytes) => payloads.set(path, bytes)),
    );
  }
  // The classic entry can start before a large optional native-resource tail
  // is read. All core inputs, including compact headings and the inert diagram
  // runtime, must therefore precede it. Relocate an existing identical CLI
  // entry too, retaining the same one-bundle idempotence contract.
  const diagram = hasDiagram
    ? `<script type="application/airi-diagram-runtime" data-diagram-runtime>${scripts.diagram}</script>`
    : "";
  const mapRuntime =
    !isPortal && scripts.companions?.mapRuntimeJS
      ? `<script type="application/airi-minimap-runtime" id="reading-map-runtime">${scripts.companions.mapRuntimeJS}</script>`
      : "";
  const wordInspection =
    !isPortal && scripts.companions?.wordInspectionJS
      ? `<script type="application/airi-word-inspection" id="reading-word-inspection">${scripts.companions.wordInspectionJS}</script>`
      : "";
  html = placeReaderEntry(html, pageJS, diagram + mapRuntime + wordInspection);
  /* 摘要必须在所有内联工作完成后计算，确保正文、CSS、app 和条件 Diagram
     runtime 任一项变化都会使浏览器自动回到一次完整冷启动。分片载荷的 digest
     写在占位符属性里，因此这次摘要也透传覆盖了分片内容的变化。 */
  // Template callers substitute the real CSS/JS after this pass and stamp the
  // completed page then. Hashing this intermediate page cannot be reused.
  if (deferredSeedProjection && !deferPageVersion)
    throw Error("deferred native seed requires final page stamping");
  if (!deferPageVersion)
    html = timeSync("version", () =>
      stampPageVersion(preloadPageSearchSeed(html, pageTransform.searchSeedTreeMinBytes)),
    );
  return {
    html,
    payloads,
    articleDeliveryPlan: directDelivery?.articleDeliveryPlan ?? null,
    deferredSeedProjection,
    searchProjection: captureSearch
      ? projectSearchPage(html, pageId, searchProjection, { compact: compactSearchProjection })
      : undefined,
    cacheMetadata: {
      hasDiagram,
      shards,
      seed: seedDigest ? { digest: seedDigest } : null,
      richHeadingCount: richHeadings.count,
      richHeadingBytes: richHeadings.bytes ?? 0,
      seedBytes: seed.bytes ?? 0,
      seedPackedBytes: seed.packedBytes ?? 0,
      seedChunks: seed.seedChunks ?? 0,
      seedChunksReused: seed.seedChunksReused ?? 0,
      seedPlanScannedBytes: seed.seedPlanScannedBytes ?? 0,
      seedPlanComparedBytes: seed.seedPlanComparedBytes ?? 0,
      seedPlanJoined: seed.seedPlanJoined ?? 0,
      seedChunksDirectReused: seed.seedChunksDirectReused ?? 0,
      seedChunkHashedBytes: seed.seedChunkHashedBytes ?? 0,
    },
    stats: {
      hasDiagram,
      shards: shards.length,
      shardBytes: shards.reduce((a, s) => a + (s.packedBytes ?? 0), 0),
      richHeadingCount: richHeadings.count,
      richHeadingBytes: richHeadings.bytes ?? 0,
      seedBytes: seed.bytes ?? 0,
      seedPackedBytes: seed.packedBytes ?? 0,
      seedChunks: seed.seedChunks ?? 0,
      seedChunksReused: seed.seedChunksReused ?? 0,
      seedPlanScannedBytes: seed.seedPlanScannedBytes ?? 0,
      seedPlanComparedBytes: seed.seedPlanComparedBytes ?? 0,
      seedPlanJoined: seed.seedPlanJoined ?? 0,
      seedChunksDirectReused: seed.seedChunksDirectReused ?? 0,
      seedChunkHashedBytes: seed.seedChunkHashedBytes ?? 0,
      cached: false,
      searchSeedHandoff: Number(searchSeedHandoff || directSearchHandoff),
      searchDirectProjectionHandoff: Number(directSearchHandoff),
      entry: null,
    },
  };
}
