import { nativeSearchProjectionPlan } from "../search/projection/search-projection-plan.mjs";
import {
  isPreparedArticleRoot,
  preparedArticleIdentities,
} from "../semantic/article/semantic-page-state.mjs";
import { structuralArticleDelta } from "./article-structure-delta.mjs";
const native = new WeakSet(),
  publicPlans = new WeakSet(),
  products = new WeakMap(),
  publicProducts = new WeakMap();
export const isArticleDeliveryPlan = (value) => native.has(value);

export const articlePublicPlanOf = (product) => publicProducts.get(product) ?? products.get(product) ?? null;
export function bindArticlePublicPlan(product, plan) {
  if (plan && publicPlans.has(plan)) publicProducts.set(product, plan);
  return product;
}
export const articleDeliveryPlanOf = (product) => products.get(product) ?? null;
export function bindArticleDeliveryPlan(product, plan) {
  if (plan && native.has(plan)) products.set(product, plan);
  return product;
}
export function captureArticlePublicPlan(root, projection, paletteHtml, boundary, source, slots) {
  if (
    !isPreparedArticleRoot(root) ||
    !nativeSearchProjectionPlan(projection) ||
    (root.hasSearchOnly && !root.publicCapable)
  )
    return null;
  const plan = Object.freeze({
    root,
    projection,
    paletteHtml,
    boundary,
    source,
    slots,
    charge: root.charge + (source?.length ?? 0) * 2 + (slots?.length ?? 0) * 48,
  });
  publicPlans.add(plan);
  return plan;
}
export function captureArticleDeliveryPlan(root, projection, paletteHtml, boundary, source, slots) {
  if (root?.hasSearchOnly) return null;
  const plan = captureArticlePublicPlan(root, projection, paletteHtml, boundary, source, slots);
  if (plan) native.add(plan);
  return plan;
}
const sameEdits = (a, b) =>
  a === b || (a.length === b.length && a.every((row, i) => row.at === b[i].at && row.text === b[i].text));
const sameRows = (a, b, work) =>
  a === b ||
  (a.length === b.length &&
    a.every((row, i) => {
      work.unitDeltaSearchRowsCompared += 2;
      return row === b[i] || JSON.stringify(row) === JSON.stringify(b[i]);
    }));
/** Compare compiler contributions, never reconstructed whole-page HTML.
 * A stable shell certifies closed occurrence placement. Changes outside that
 * proof explicitly require a wider container; they are not silently omitted. */
export function articleDeliveryDelta(before, after, { maxUnits = 64, maxSearchRows = 8192, onWork } = {}) {
  if (
    !Number.isSafeInteger(maxUnits) ||
    maxUnits < 0 ||
    maxUnits > 64 ||
    !Number.isSafeInteger(maxSearchRows) ||
    maxSearchRows < 0
  )
    throw Error("invalid article delta budget");
  if (!publicPlans.has(before) || !publicPlans.has(after))
    return { eligible: false, reason: "plan-unavailable" };
  const oldSearch = nativeSearchProjectionPlan(before.projection),
    nextSearch = nativeSearchProjectionPlan(after.projection);
  // Cold/wire inputs have no shared contribution nodes. The assembly state
  // may nevertheless have reused the exact parsed, validated shell. This
  // process-local boundary is never restored from a serialized certificate.
  const structural = () =>
    native.has(before) && native.has(after)
      ? structuralArticleDelta(before, after, { maxSearchRows, onWork })
      : { eligible: false, reason: "public-structure-boundary" };
  if (
    (before.root.shell !== after.root.shell && (!before.boundary || before.boundary !== after.boundary)) ||
    before.root.count !== after.root.count
  )
    return structural();
  if (
    oldSearch.sections !== nextSearch.sections ||
    before.projection.literalIdentity !== after.projection.literalIdentity
  )
    return structural();
  const work = {
    unitDeltaPlanNodesVisited: 0,
    unitDeltaSearchNodesVisited: 0,
    unitDeltaSearchRowsCompared: 0,
    unitDeltaSearchRowsExported: 0,
  };
  const changed = new Set(),
    search = [],
    reason = { value: null };
  const touch = (ordinal) => {
    changed.add(ordinal);
    if (changed.size > maxUnits) reason.value = "unit-budget";
  };
  const visit = (a, b, ordinal, oldShard, nextShard) => {
    if (reason.value) return;
    work.unitDeltaPlanNodesVisited++;
    if (oldShard === nextShard) {
      if (a === b) return;
      const { webIdentity } = preparedArticleIdentities(a);
      if (webIdentity && webIdentity === preparedArticleIdentities(b).webIdentity) return;
    }
    if (a.left && b.left && a.left.count === b.left.count) {
      visit(a.left, b.left, ordinal, oldShard, nextShard);
      visit(a.right, b.right, ordinal + a.left.count, oldShard + a.left.shards, nextShard + b.left.shards);
    } else if (!a.left && !b.left) {
      const x = a.value.unit,
        y = b.value.unit;
      if (!(x.delivery || x.searchOnly) || !(y.delivery || y.searchOnly)) {
        if (x.html !== y.html) reason.value = "literal-boundary";
        return;
      }
      const xDigest = x.reference?.digest ?? x.digest,
        yDigest = y.reference?.digest ?? y.digest;
      if (
        xDigest !== yDigest ||
        x.htmlUnits !== y.htmlUnits ||
        a.shards !== b.shards ||
        (x.delivery && y.delivery && x.reference?.delivery !== y.reference?.delivery) ||
        oldShard !== nextShard
      )
        touch(ordinal);
    } else reason.value = "order-boundary";
  };
  visit(before.root, after.root, 0, 0, 0);
  const compareSearch = (a, b, at = 0) => {
    if (reason.value) return;
    work.unitDeltaSearchNodesVisited++;
    if (a === b) return;
    if (a?.left && b?.left && a.left.count === b.left.count && a.count === b.count) {
      compareSearch(a.left, b.left, at);
      compareSearch(a.right, b.right, at + a.left.indexRows);
      return;
    }
    if (!a || !b || a.left || b.left) {
      reason.value = "search-boundary";
      return;
    }
    const x = a.value,
      y = b.value;
    if (x.ordinal !== y.ordinal) {
      reason.value = "search-placement";
      return;
    }
    if (!sameEdits(x.edits, y.edits)) {
      if (x.ordinal === undefined) {
        reason.value = "literal-owner";
        return;
      }
      touch(x.ordinal);
    }
    if (!sameRows(x.projected, y.projected, work)) {
      work.unitDeltaSearchRowsExported += x.projected.length + y.projected.length;
      if (work.unitDeltaSearchRowsExported > maxSearchRows) {
        reason.value = "search-budget";
        return;
      }
      search.push({ ordinal: x.ordinal, at, remove: x.projected.map((row) => row.id), upsert: y.projected });
    }
  };
  compareSearch(oldSearch.root, nextSearch.root);
  onWork?.(work);
  return reason.value
    ? structural()
    : {
        eligible: true,
        ordinals: Object.freeze([...changed].sort((a, b) => a - b)),
        search: Object.freeze(search),
        paletteChanged: before.paletteHtml !== after.paletteHtml,
      };
}
