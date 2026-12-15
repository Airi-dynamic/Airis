import { htmlSearchLocators } from "../../scripts/search/search-html-locators.mjs";
/** Build reader search text once, alongside small DOM locators. JSON is inert,
 * script-safe and parsed in the search Worker, never on the reader main thread. */
import { parseFragment } from "parse5";
import { createHash } from "node:crypto";
import { prepareCodeHtml } from "../code/prepare-code-html.mjs";
import { wrapPayload } from "../../scripts/page/payload-script.mjs";
import { prepareBlockFolds } from "../content/prepare-block-folds.mjs";
import { SEARCH_PROJECTION_VERSION } from "../../src/shared/search/search-projection.mjs";
import { hashText, tokensOf } from "../../src/shared/search/search-core.mjs";
import { htmlSearchAdapter } from "../../scripts/search/search-html-adapter.mjs";
import { projectArticleSearch } from "./project-article-search-core.mjs";
import { ArticleParseCache } from "../../scripts/markdown/article-parse-cache.mjs";
import { patchPresentationHtml } from "../../scripts/page/presentation-patch.mjs";
import { encodeSeedFrame } from "../../scripts/search/seed/seed-frame.mjs";
import { SEED_FRAME_ENCODING } from "../../src/shared/search/seed-frame.mjs";
import {
  SourceIdIndex,
  sourceIdSpellings,
  sourceGeneratedIdCandidates,
  sourceCollisionIds,
} from "../../scripts/authoring/source/source-id-index.mjs";
export { htmlSearchAdapter, readPageSearch } from "../../scripts/search/search-html-adapter.mjs";

const articleParseCache = new ArticleParseCache();
let presentationCache;
const PRESENTATION_LIMIT = 64 * 2 ** 20;
// Ephemeral projection state belongs to the retained parse tree. Weak keys
// prevent a replaced article from keeping its large search records alive.
const articleProjections = new WeakMap();

function adjustLexicon(counts, text, delta) {
  for (const token of tokensOf(text))
    if (/^[a-z]{4,32}$/i.test(token)) {
      const word = token.toLowerCase(),
        count = (counts.get(word) ?? 0) + delta;
      if (count > 0) counts.set(word, count);
      else counts.delete(word);
    }
}

/** Prove the legacy raw-source ID allocator sees the same matches without
 * rescanning a giant article. A regex match crossing the edit must have its
 * opening quote at or after the preceding unchanged quote and its closing
 * quote at or before the second following unchanged quote (the first may be
 * the newly matched opener). Keep the preceding five code
 * units so the `\b` before `id=` has the same context as the full source.
 * If the bounded proof is unavailable, the caller runs the original scan. */
export function sourceIdsUnchangedAroundEdit(source, change, { maxWindow = 64 * 1024 } = {}) {
  if (
    !change ||
    !Number.isSafeInteger(change.start) ||
    !Number.isSafeInteger(change.end) ||
    change.start < 0 ||
    change.end > source.length ||
    change.start >= change.end ||
    typeof change.oldText !== "string" ||
    typeof change.newText !== "string" ||
    change.oldText.length !== change.end - change.start ||
    change.newText !== source.slice(change.start, change.end)
  )
    return false;
  const priorQuote = source.lastIndexOf('"', change.start - 1);
  const nextQuote = source.indexOf('"', change.end);
  const closingQuote = nextQuote < 0 ? -1 : source.indexOf('"', nextQuote + 1);
  const left = priorQuote < 0 ? 0 : Math.max(0, priorQuote - 5);
  const right = closingQuote < 0 ? source.length : closingQuote + 1;
  if (right - left > maxWindow) return false;
  const local = source.slice(left, right);
  const old = source.slice(left, change.start) + change.oldText + source.slice(change.end, right);
  const before = sourceIdSpellings(old),
    after = sourceIdSpellings(local);
  if (before.length !== after.length || before.some((id, index) => id !== after[index])) return false;
  // Broader HTML attribute spellings may use either quote or no quotes. Their
  // generated-name candidates cannot cross a literal angle bracket, unlike
  // the legacy raw rule above. Prove this second collision set independently.
  const candidateLeft =
    Math.max(source.lastIndexOf("<", change.start - 1), source.lastIndexOf(">", change.start - 1)) + 1;
  const nextOpen = source.indexOf("<", change.end),
    nextClose = source.indexOf(">", change.end);
  const candidateRight = Math.min(
    nextOpen < 0 ? source.length : nextOpen,
    nextClose < 0 ? source.length : nextClose,
  );
  if (candidateRight - candidateLeft > maxWindow) return false;
  const oldCandidates = sourceGeneratedIdCandidates(
    source.slice(candidateLeft, change.start) + change.oldText + source.slice(change.end, candidateRight),
  );
  const newCandidates = sourceGeneratedIdCandidates(source.slice(candidateLeft, candidateRight));
  return (
    oldCandidates.length === newCandidates.length &&
    oldCandidates.every((id, index) => id === newCandidates[index])
  );
}

function patchSearchProjection(previous, parsed, source) {
  if (parsed.reason === "same") return previous;
  if (parsed.reason !== "text") return null;
  // The legacy owner allocator scans raw source, not only parsed attributes.
  // Text spelling such as id="airi-search-0" can therefore change its ID
  // collision set without changing the DOM topology.
  if (!sourceIdsUnchangedAroundEdit(source, parsed.change)) {
    const sourceIds = sourceCollisionIds(source);
    if (
      sourceIds.size !== previous.sourceIds.size ||
      [...sourceIds].some((id) => !previous.sourceIds.has(id))
    )
      return null;
  }
  const changed = parsed.changedNode;
  for (let parent = changed?.parentNode; parent; parent = parent.parentNode)
    if (/^h[1-6]$/u.test(parent.tagName ?? "")) return null;
  const index = previous.nodeToBlock.get(changed);
  if (index === undefined) return null;
  const refs = previous.refsByBlock[index];
  const text = htmlSearchAdapter.normalize(
    refs.map((node) => (node ? { text: node.value } : { text: "", breakBefore: true })),
  ).text;
  // A disappearing segment changes the search topology and owner assignment.
  if (!text) return null;
  const old = previous.b[index];
  if (text === old.txt) return previous;
  const b = previous.b.slice();
  b[index] = { ...old, txt: text };
  const oldHash = hashText(old.txt),
    newHash = hashText(text);
  if (oldHash !== newHash) {
    let oldOrdinal = 0,
      newOrdinal = 0;
    for (let at = 0; at < b.length; at++) {
      const row = b[at],
        hyphen = row.id.lastIndexOf("-"),
        hash = at === index ? newHash : row.id.slice(0, hyphen);
      if (hash !== oldHash && hash !== newHash) continue;
      const id = `${hash}-${hash === oldHash ? oldOrdinal++ : newOrdinal++}`;
      if (row.id !== id) b[at] = { ...row, id };
    }
  }
  const lexiconCounts = new Map(previous.lexiconCounts);
  adjustLexicon(lexiconCounts, old.txt, -1);
  adjustLexicon(lexiconCounts, text, 1);
  return { ...previous, b, lexiconCounts };
}

/** The retained parser proves that a same-length edit changed exactly one raw
 * text node. Owner insertions are fixed by the unchanged search topology, so
 * their prefix displacement maps that source interval into the old assembled
 * article without revisiting every owner or copying every interstitial slice. */
function patchPreparedArticle(previous, change, sourceLength) {
  if (
    !previous?.preparedArticle ||
    previous.sourceLength !== sourceLength ||
    !previous.insertionPrefix ||
    !change ||
    change.start < 0 ||
    change.end > sourceLength ||
    change.start >= change.end ||
    change.oldText.length !== change.newText.length ||
    change.oldText.length !== change.end - change.start
  )
    return null;
  const { edits, insertionPrefix } = previous;
  if (insertionPrefix.length !== edits.length + 1) return null;
  let lo = 0,
    hi = edits.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (edits[mid].at <= change.start) lo = mid + 1;
    else hi = mid;
  }
  const before = lo;
  // An insertion inside the changed interval would invalidate the direct map.
  if (before < edits.length && edits[before].at < change.end) return null;
  const at = change.start + insertionPrefix[before];
  if (previous.preparedArticle.slice(at, at + change.oldText.length) !== change.oldText) return null;
  return (
    previous.preparedArticle.slice(0, at) +
    change.newText +
    previous.preparedArticle.slice(at + change.oldText.length)
  );
}

/* 与 search-assets、content-shards 同级的按内容寻址目录。build-search-index 的
   collectFiles 只枚举正文页面，跳过这些资源载荷。 */
export const SEARCH_SEED_DIR = "search-seeds";
/* 投影版本：种子记录的文本快照与这个数字绑定，对不上就得整篇重算。
   数字同时写进载荷与标签属性 —— 属性让幂等判定不必解析载荷本身。 */
const PROJECTION = SEARCH_PROJECTION_VERSION;

/** The warmable frame used to travel in the HTML. Let HTTP readers start its
 * single immutable transfer during parsing. Use the same physical address
 * the reader will resolve, including the standalone alias of packed pages. */
export function preloadPageSearchSeed(html, warmMaxBytes) {
  const start = html.indexOf('<script id="airi-page-search"');
  if (start < 0 || !warmMaxBytes) return html;
  const tag = html.slice(start, html.indexOf(">", start) + 1);
  if (!tag.includes(`data-seed-encoding="${SEED_FRAME_ENCODING}"`)) return html;
  const bytes = Number(/ data-bytes="(\d+)"/u.exec(tag)?.[1]);
  const digest = / data-seed-file="search-seeds\/([a-f0-9]{64})\.bin"/u.exec(tag)?.[1];
  if (!digest || !(bytes > 0 && bytes <= warmMaxBytes)) return html;
  let file = `search-seeds/${digest}.bin`;
  const directory = html.indexOf('<script type="application/json" id="airi-payload-directory"');
  if (directory !== -1) {
    const begin = html.indexOf(">", directory) + 1;
    const marker = JSON.parse(html.slice(begin, html.indexOf("</script>", begin)));
    const direct = marker.direct?.find(([key]) => key === digest)?.[1];
    if (direct !== `content-shards/${digest}.bin`) return html;
    file = direct;
  }
  return html.replace(/<html\b[^>]*>/u, (root) =>
    root.includes(" data-search-preload=")
      ? root
      : root.replace("<html", `<html data-search-preload="${file}"`),
  );
}

/**
 * 把页内种子搬进按内容寻址的旁挂载荷，标签只留属性。
 *
 * 一个大型示例文档 的种子单独就有 17.7MB，是正文分片之后页面里最大的一块常驻字节。
 * 它的唯一读者是搜索：巨页上连预热都被 warmMaxSeedBytes 挡掉（构建期实测
 * 18.5MB 远超 4MB 门槛），也就是说这 17.7MB 在读者按下搜索之前完全没人碰，
 * 却要逐字节过线、进 HTML 解析器、再常驻在文档里。搬出去之后首屏不再为它付钱，
 * 首次搜索时按 gzip 后的 4.5MB 取回（网关吞 Content-Encoding，所以在用户态压；
 * 载荷按 payload-script.mjs 包装成脚本以便 `file:` 下也能取回，另有 +33% 的 base64
 * 开销）。
 *
 * @param emit 写盘回调 `(buffer, digest) => 相对 URL`
 * @param minBytes 小于这个体积的种子留在页内：省下的字节抵不上一次请求的开销
 */
export function externalizeSearchSeed(html, emit, { minBytes = 0, deferredSeed = null } = {}) {
  const start = html.indexOf('<script id="airi-page-search"');
  if (start < 0) return { html, bytes: 0 };
  const body = html.indexOf(">", start) + 1,
    end = html.indexOf("</script>", body);
  if (!body || end < body) throw new Error("页内索引未闭合");
  let tag = html.slice(start, body);
  if (tag.includes("data-seed-file")) return { html, bytes: 0, reused: true };
  /* 载荷保持内联时的字节（`<` 已转义成 <）：JSON.parse 两种写法结果相同，
     原样搬运则让还原后与外置前逐字节一致，构建期比对不用区分两条路径。 */
  const pending = tag.includes(" data-seed-pending");
  if (pending && typeof deferredSeed !== "function")
    throw Error("deferred search seed has no authenticated delivery producer");
  const encoded = pending ? deferredSeed() : null;
  const payload = encoded ? encoded.payload : html.slice(body, end);
  const payloadBytes = encoded ? encoded.bytes : Buffer.byteLength(payload);
  if (pending) tag = tag.replace(" data-seed-pending", ' data-bytes="' + payloadBytes + '"');
  if (payloadBytes <= minBytes)
    return { html: pending ? html.slice(0, start) + tag + payload + html.slice(end) : html, bytes: 0 };
  // 与正文分片同一套脚本包装：`file:` 下读者只能靠经典 <script src> 取回旁挂载荷。
  // One content-addressed request still serves the whole seed. The internal
  // gzip chunks are reusable across local edits, unlike one monolithic stream.
  const frame = encodeSeedFrame(Buffer.from(payload, "utf8"));
  const packed = wrapPayload(frame.bytes);
  const digest = createHash("sha256").update(packed).digest("hex");
  const file = emit(packed, digest);
  // digest 留在标签里，stampPageVersion 因此照样能透传种子内容的变化。
  const patched = `${tag.slice(0, -1)} data-seed-file="${file}" data-seed-digest="${digest}" data-seed-encoding="${SEED_FRAME_ENCODING}"></script>`;
  return {
    html: html.slice(0, start) + patched + html.slice(end + "</script>".length),
    bytes: payloadBytes,
    packedBytes: packed.length,
    seedChunks: frame.chunks,
    seedChunksReused: frame.reused,
    seedPlanScannedBytes: frame.scannedBytes,
    seedPlanComparedBytes: frame.comparedBytes,
    seedPlanJoined: Number(frame.joined),
    seedChunksDirectReused: frame.directReused,
    seedChunkHashedBytes: frame.hashedBytes,
  };
}
/** @param {string} html
 * @param {{onProjection?: ((value: unknown) => void) | null, onArticle?: ((value: unknown) => void) | null, measure?: ((name: string, task: () => any) => any) | null, articleCacheKey?: string | null, presentationPatch?: object | null, onPresentationReject?: ((reason: string) => void) | null, onPresentationPatch?: ((proof: {reviewWindowAbsent: boolean}) => void) | null, onPresentationPlanReuse?: (() => void) | null, deferArticleDigest?: boolean, deferSearchSeed?: boolean, compiledArticle?: any, locatorMode?: "lazy" | "eager"}} options */
export function prepareSearchHtml(
  html,
  {
    onProjection = null,
    onArticle = null,
    measure = null,
    articleCacheKey = null,
    presentationPatch = null,
    onPresentationReject = null,
    onPresentationPatch = null,
    onPresentationPlanReuse = null,
    deferArticleDigest = false,
    compiledArticle = null,
    deferSearchSeed = false,
    locatorMode = "lazy",
  } = {},
) {
  if (compiledArticle?.prepareDelivery)
    return compiledArticle.prepareDelivery(html, { onArticle, onProjection, deferSearchSeed });
  const existing = html.indexOf('<script id="airi-page-search"');
  if (existing >= 0) {
    /* 投影版本从标签属性上读，不解析载荷：巨页的种子有 17MB 量级，为了一个数字
       把它 JSON.parse 一遍是白付一次解析（而且种子外置之后载荷已经不在页内了）。
       缺属性的旧产物按「过期」处理，重算一次即可，不会出错。 */
    const tag = html.slice(existing, html.indexOf(">", existing) + 1);
    if (tag.includes(`data-projection="${PROJECTION}"`)) return html;
    // A changed projection (e.g. hidden duplicate source ranges) invalidates the
    // old text snapshot too, not just the code presentation cache marker.
    html = html.replace(/<script id="airi-page-search"[^>]*>[\s\S]*?<\/script>/u, "");
  }
  const run = measure ?? ((_name, task) => task());
  const rawPage = html;
  const priorPresentation = presentationCache;
  let presentationPlan = null;
  let prepared =
    articleCacheKey && presentationCache?.key === articleCacheKey && presentationPatch
      ? run("pagePresentationPatchMs", () =>
          patchPresentationHtml(
            presentationCache,
            html,
            presentationPatch,
            onPresentationReject ?? undefined,
            (plan, reused) => {
              presentationPlan = plan;
              if (reused) onPresentationPlanReuse?.();
            },
          ),
        )
      : null;
  const patchedPresentation = prepared !== null;
  if (compiledArticle) prepared = html;
  else if (!patchedPresentation) {
    const codePrepared = run("pageCodePaletteMs", () => prepareCodeHtml(html));
    prepared = run("pageBlockFoldsMs", () => prepareBlockFolds(codePrepared, { scope: "page" }));
  }
  // patchPresentationHtml proves this is a same-length, plain-text replacement.
  // Such a replacement cannot introduce an HTML review window marker.
  const reviewWindowAbsent =
    patchedPresentation && priorPresentation?.reviewWindowAbsent === true
      ? true
      : !prepared.includes('<div class="rd-body">');
  if (patchedPresentation) onPresentationPatch?.({ reviewWindowAbsent });
  if (
    articleCacheKey &&
    rawPage.length <= PRESENTATION_LIMIT &&
    prepared.length <= PRESENTATION_LIMIT &&
    (!presentationCache ||
      presentationCache.key === articleCacheKey ||
      prepared.length >= presentationCache.prepared.length)
  )
    presentationCache = {
      key: articleCacheKey,
      raw: rawPage,
      prepared,
      plan: presentationPlan,
      reviewWindowAbsent,
    };
  html = prepared;
  const opening = /<article\b[^>]*\bclass="[^"]*\bcontent\b[^"]*"[^>]*>/u.exec(html);
  if (!opening) return html;
  const start = opening.index;
  // Context cards may themselves be <article>. Let the HTML parser resolve
  // nesting; the first textual </article> is not the reader's closing tag.
  if (compiledArticle && html.slice(start, start + compiledArticle.source.length) !== compiledArticle.source)
    throw Error("compiled article source mismatch");
  const parsed = run(
    "pageSearchParseMs",
    () =>
      compiledArticle ??
      (articleCacheKey
        ? articleParseCache.parse(articleCacheKey, html.slice(start))
        : {
            article: parseFragment(html.slice(start), { sourceCodeLocationInfo: true }).childNodes.find(
              (node) => node.tagName === "article",
            ),
            reused: false,
          }),
  );
  const { article } = parsed;
  if (!article) return html;
  const cacheProjection = Boolean(articleCacheKey && parsed.retained);
  // Generic page consumers still externalize the inline seed. Placement-only
  // consumers need owners and shard boundaries, but discard the page seed.
  const skipSeed = deferSearchSeed && !onProjection;
  const end = start + article.sourceCodeLocation.endOffset;
  const source = html.slice(start, end);
  const previous = cacheProjection && parsed.reused ? articleProjections.get(article) : null;
  let accelerated = null;
  let projectionRecord;
  let sourceIdIndex;
  run("pageSearchProjectionMs", () => {
    const inSequence =
      previous &&
      (parsed.reason === "same"
        ? previous.revision === parsed.revision
        : parsed.reason === "text" && previous.revision + 1 === parsed.revision);
    accelerated = inSequence ? patchSearchProjection(previous, parsed, source) : null;
    projectionRecord = accelerated;
    if (projectionRecord) return;
    sourceIdIndex = new SourceIdIndex(source);
    const locators = run(
      locatorMode === "lazy" ? "pageSearchLocatorLazySetupMs" : "pageSearchLocatorEagerSetupMs",
      () => htmlSearchLocators(locatorMode),
    );
    projectionRecord = projectArticleSearch(article, {
      collisionIds: sourceIdIndex.collisionIds(),
      compiled: Boolean(compiledArticle),
      cacheProjection,
      locators,
    });
    if (cacheProjection || !skipSeed) {
      projectionRecord.lexiconCounts = new Map();
      for (const block of projectionRecord.b) adjustLexicon(projectionRecord.lexiconCounts, block.txt, 1);
    }
  });
  projectionRecord.revision = parsed.revision ?? 0;
  const { sections, b, edits } = projectionRecord;
  // The shard pass needs the same parsed article. Owner attributes are inserted
  // into the source string below without changing the DOM topology; pass the
  // insertion map so its source offsets can be translated exactly. This avoids
  // parsing a multi-megabyte article a second time just to find shard cuts.
  let assemblyReused = false;
  let preparedSourceIds = null;
  const preparedArticle = run("pageSearchAssemblyMs", () => {
    if (accelerated && previous?.preparedArticle) {
      if (parsed.reason === "same") {
        assemblyReused = true;
        preparedSourceIds = previous.preparedSourceIds ?? null;
        return previous.preparedArticle;
      }
      if (parsed.reason === "text") {
        const patched = patchPreparedArticle(previous, parsed.change, source.length);
        if (patched !== null) {
          assemblyReused = true;
          return patched;
        }
      }
    }
    // Full projection already scanned raw IDs for collision allocation. The
    // same ordered index follows owner insertions, so shards need no second
    // source discovery. A text-only hot edit keeps the existing fast assembly
    // and deliberately falls back to shard scanning until its index is rebuilt.
    if (!accelerated) {
      const assembled = sourceIdIndex.insert(edits);
      preparedSourceIds = assembled.index;
      return assembled.html;
    }
    const parts = [];
    let cursor = 0;
    for (const edit of edits) {
      parts.push(source.slice(cursor, edit.at), edit.text);
      cursor = edit.at;
    }
    parts.push(source.slice(cursor));
    return parts.join("");
  });
  // A caller that carries this very page to the shard pass can prove exact
  // article bytes by page identity there. Do not hash the whole article here
  // merely to discard that digest at the handoff. Other consumers retain the
  // original digest check, and an absent callback has no digest consumer.
  const digestDeferred = deferArticleDigest || !onArticle;
  const preparedDigest = digestDeferred
    ? null
    : assemblyReused && parsed.reason === "same" && previous?.preparedDigest
      ? previous.preparedDigest
      : run("pageSearchDigestMs", () => createHash("sha256").update(preparedArticle).digest("hex"));
  if (cacheProjection) {
    if (!assemblyReused) {
      const prefix = new Float64Array(edits.length + 1);
      for (let i = 0; i < edits.length; i++) prefix[i + 1] = prefix[i] + edits[i].text.length;
      projectionRecord.insertionPrefix = prefix;
      projectionRecord.insertions = edits.map(({ at, text }) => [at, text.length]);
    }
    projectionRecord.preparedArticle = preparedArticle;
    projectionRecord.preparedSourceIds = preparedSourceIds;
    projectionRecord.preparedDigest = preparedDigest;
    projectionRecord.sourceLength = source.length;
    articleProjections.set(article, projectionRecord);
  }
  compiledArticle?.restoreShardView();
  onArticle?.({
    ...(compiledArticle
      ? {
          minShardBudget: compiledArticle.minShardBudget,
          unitRanges: compiledArticle.unitRanges,
          ownerInsertions: edits.map(({ at, text }) => [at, text]),
        }
      : {}),
    article,
    start,
    insertions: projectionRecord.insertions ?? edits.map(({ at, text }) => [at, text.length]),
    digest: preparedDigest,
    digestDeferred,
    sourceIdIndex: preparedSourceIds,
    parseReused: parsed.reused,
    projectionReused: Boolean(accelerated),
    assemblyReused,
  });
  if (skipSeed) return html.slice(0, start) + preparedArticle + html.slice(end);
  const projection = {
    v: 2,
    projection: PROJECTION,
    sections,
    b,
    lexicon: { v: 1, words: [...projectionRecord.lexiconCounts.keys()].sort() },
  };
  onProjection?.(projection);
  const payload = run("pageSearchSerializeMs", () => JSON.stringify(projection).replace(/</g, "\\u003c"));
  // data-bytes 让读者端在不读 textContent 的前提下判断种子体积：巨页上光是物化这个
  // 字符串就要花掉我们想省下的时间（见 reader.search.warmMaxSeedBytes 门控）。
  // 必须是 UTF-8 字节而非 .length（UTF-16 码元）——正文以中文为主，两者差约 1.4 倍，
  // 用码元数会让门控按一个比页面实际体积小得多的数字判断。
  const payloadBytes = Buffer.byteLength(payload);
  // data-projection 与载荷里的 projection 同源，写在属性上让幂等判定不必解析载荷
  // （种子外置之后载荷根本不在页内，只能从属性判断）。
  return (
    html.slice(0, start) +
    preparedArticle +
    `<script id="airi-page-search" type="application/json" data-search-ignore data-projection="${PROJECTION}" data-bytes="${payloadBytes}">${payload}</script>` +
    html.slice(end)
  );
}
