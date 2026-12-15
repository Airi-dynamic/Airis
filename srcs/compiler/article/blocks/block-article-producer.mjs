import { parseFragment } from "parse5";
import { prepareCodeHtml } from "../../../render/code/prepare-code-html.mjs";
import { prepareBlockFolds } from "../../../render/content/prepare-block-folds.mjs";
import { findPageRegions, analyzePageRegion } from "./block-page-analysis.mjs";
import { positionWebProjection } from "../../document/page/web-projection-position.mjs";
import { searchWebUnit } from "../search/web-search-unit.mjs";
const relocate = positionWebProjection;
/** The compact projection is a producer-only input. Browser text, search format,
 * owner attributes and DOM locators retain their original representation. */
export async function prepareBlockArticle(
  sourceHtml,
  {
    minShardBudget = 131072,
    onWork,
    preparedPage,
    preparedUnits = [],
    requireIndependentPreparedUnits = false,
    executeRegions = async (tasks) => tasks.map((task) => analyzePageRegion(task)),
  } = {},
) {
  const started = performance.now();
  const prefix = '<head></head><article class="content">';
  const page =
    preparedPage ?? prepareBlockFolds(prepareCodeHtml(prefix + sourceHtml + "</article>"), { scope: "page" });
  const opening = page.indexOf('<article class="content">');
  const articleSource = page.slice(opening);
  const paletteHtml = page.slice("<head>".length, page.indexOf("</head>"));
  const findStarted = performance.now();
  // These spans come from the shared digest-checked Web-unit reader, in
  // source order. The article wrapper is the only coordinate translation.
  const sourceUnits = preparedUnits.map((unit) => ({
    ...unit,
    reusable: unit.value.minShardBudget === minShardBudget && unit.value.readingVersion === 2,
    from: unit.from + '<article class="content">'.length,
    to: unit.to + '<article class="content">'.length,
  }));
  const ranges = findPageRegions(articleSource, {
    preparedUnits: sourceUnits,
    onWork,
    onReject: (failure) =>
      onWork?.({
        pageBlockRejectedOffset: failure.offset,
        pageBlockRejectedReason: failure.reason,
        pageBlockRejectedActual: failure.actual,
        pageBlockRejectedExpected: failure.expected,
        pageBlockRejectedNear: articleSource.slice(Math.max(0, failure.offset - 120), failure.offset + 120),
      }),
  });
  const findFinished = performance.now();
  if (!ranges?.length) return null;
  {
    let index = 0;
    for (const unit of sourceUnits) {
      while (ranges[index]?.to <= unit.from) index++;
      const range = ranges[index];
      if (
        requireIndependentPreparedUnits &&
        range &&
        range.from <= unit.from &&
        range.to >= unit.to &&
        (range.from < unit.from || range.to > unit.to)
      ) {
        // A larger semantic owner changes code numbering and fold shells.
        // Its interior cannot have been lowered independently. Return to the
        // caller's raw plan, not an already-prepared partial page.
        onWork?.({
          pageBlockRejectedReason: "cross-unit-semantic-owner",
          pageBlockRejectedOffset: unit.from,
        });
        return null;
      }
      // Token-like markup inside an HTML5 raw-text leaf is literal content.
      // Only regions actually admitted by the parser may own shard boundaries.
      unit.reusable &&= range?.from === unit.from && range?.to === unit.to;
    }
  }
  const parts = [],
    replacements = [];
  let cursor = 0,
    units = 0;
  for (const [ordinal, range] of ranges.entries()) {
    const before = articleSource.slice(cursor, range.from);
    const slot = '<airi-compiled-region data-region="' + ordinal + '"></airi-compiled-region>';
    parts.push(before, slot);
    units += before.length;
    replacements.push({ ...range, ordinal, slotFrom: units, slotTo: units + slot.length });
    units += slot.length;
    cursor = range.to;
  }
  parts.push(articleSource.slice(cursor));
  const skeletonSource = parts.join("");
  const skeleton = parseFragment(skeletonSource, { sourceCodeLocationInfo: true });
  const article = skeleton.childNodes[0];
  if (article?.tagName !== "article") throw Error("invalid page block skeleton");
  // The literal HTML5 boundary has the final say. A token-balanced prefix can
  // still trigger parser repair; never relocate a prepared unit into a parent
  // different from the canonical flow context that justified its reuse.
  const boundaries = new Set();
  const checkBoundaries = (node, ancestors = []) => {
    if (node.tagName === "airi-compiled-region") {
      const ordinal = Number(node.attrs.find((attr) => attr.name === "data-region")?.value);
      const range = ranges[ordinal];
      if (!range || boundaries.has(ordinal)) return false;
      boundaries.add(ordinal);
      if (
        range.ancestors &&
        (range.ancestors.length !== ancestors.length ||
          range.ancestors.some((tag, index) => tag !== ancestors[index]))
      )
        return false;
    }
    const next = node.tagName ? [...ancestors, node.tagName] : ancestors;
    return (node.childNodes ?? []).every((child) => checkBoundaries(child, next));
  };
  if (!checkBoundaries(article) || boundaries.size !== ranges.length) {
    onWork?.({ pageBlockRejectedReason: "html5-boundary-repair" });
    return null;
  }
  const skeletonFinished = performance.now();
  const results = new Array(ranges.length),
    pending = [];
  for (const [ordinal, range] of ranges.entries()) {
    if (range.analysis) results[ordinal] = range.analysis;
    else
      pending.push({
        kind: "page-region",
        ordinal,
        minShardBudget,
        html: articleSource.slice(range.from, range.to),
      });
  }
  const inputsFinished = performance.now();
  if (pending.length) {
    const values = await executeRegions(pending.map((task, ordinal) => ({ ...task, ordinal })));
    if (!Array.isArray(values) || values.length !== pending.length)
      throw Error("page region executor lost results");
    for (let i = 0; i < pending.length; i++) results[pending[i].ordinal] = values[i];
  }
  const computeFinished = performance.now();
  const mapOffset = (offset) => {
    let lo = 0,
      hi = replacements.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (replacements[mid].slotTo <= offset) lo = mid + 1;
      else hi = mid;
    }
    const prior = replacements[lo - 1];
    return prior ? offset + prior.to - prior.slotTo : offset;
  };
  const swaps = [],
    seen = new Set();
  const visit = (node, parent = null) => {
    node.parentNode = parent;
    if (node.tagName === "airi-compiled-region") {
      const ordinal = Number(node.attrs.find((a) => a.name === "data-region")?.value);
      if (!Number.isInteger(ordinal) || !results[ordinal] || seen.has(ordinal))
        throw Error("page parser altered a block boundary");
      seen.add(ordinal);
      const result = results[ordinal],
        range = ranges[ordinal];
      const virtual = searchWebUnit(result, { offset: range.from, parent });
      swaps.push({ parent, virtual, shard: relocate(result.shard, range.from, parent) });
      return virtual;
    }
    const location = node.sourceCodeLocation;
    if (location)
      for (const loc of [location, location.startTag, location.endTag].filter(Boolean)) {
        loc.startOffset = mapOffset(loc.startOffset);
        loc.endOffset = mapOffset(loc.endOffset);
      }
    node.childNodes = (node.childNodes ?? []).map((child) => visit(child, node));
    return node;
  };
  visit(article);
  if (seen.size !== ranges.length || article.sourceCodeLocation.endOffset !== articleSource.length)
    throw Error("page parser lost a block boundary");
  let restored = false;
  const result = {
    sourceHtml,
    paletteHtml,
    bodyHtml: articleSource.slice('<article class="content">'.length, -"</article>".length),
    source: articleSource,
    article,
    reused: false,
    minShardBudget,
    // Only independently certified regions define stable payload ownership.
    unitRanges: sourceUnits.filter((unit) => unit.reusable).map(({ from, to }) => ({ from, to })),
    restoreShardView() {
      if (restored) throw Error("compiled article already consumed");
      restored = true;
      for (const { parent, virtual, shard } of swaps) {
        const index = parent.childNodes.indexOf(virtual);
        if (index < 0) throw Error("compiled article parent changed");
        parent.childNodes[index] = shard;
      }
    },
  };
  onWork?.({
    pageBlockAnalysisMs: performance.now() - started,
    pageBlockFindMs: findFinished - findStarted,
    pageBlockSkeletonMs: skeletonFinished - findFinished,
    pageBlockSkeletonUnits: skeletonSource.length,
    pageBlockReusedHtmlUnits: ranges.reduce(
      (sum, range) => sum + (range.analysis ? range.to - range.from : 0),
      0,
    ),
    pageBlockInputMs: inputsFinished - skeletonFinished,
    pageBlockComputeMs: computeFinished - inputsFinished,
    pageBlockMergeMs: performance.now() - computeFinished,
    pageBlockMissing: pending.length,
    pageBlockRegions: ranges.length,
    pageBlockOriginalNodes: results.reduce((n, r) => n + r.counts.originalNodes, 0),
    pageBlockRetainedNodes: results.reduce((n, r) => n + r.counts.retainedNodes, 0),
  });
  return result;
}
