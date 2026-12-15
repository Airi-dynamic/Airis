import { parseFragment } from "parse5";
import { selectUnitDeliveries } from "./units/unit-delivery-selection.mjs";
import { preparedArticleUnitAt } from "../semantic/article/semantic-page-state.mjs";

const attr = (node, name) => node.attrs?.find((row) => row.name === name)?.value;
const slice = (source, node) =>
  source.slice(node.sourceCodeLocation.startOffset, node.sourceCodeLocation.endOffset);
const children = (node) =>
  (node.childNodes ?? []).filter((child) => child.tagName && child.sourceCodeLocation);
const selector = (node) =>
  attr(node, "id")
    ? { id: attr(node, "id") }
    : attr(node, "data-reader-section") !== undefined
      ? { section: attr(node, "data-reader-section") }
      : node.tagName === "article"
        ? { article: true }
        : null;

/** Materialize placement metadata, never deferred Web bodies. This is the same
 * closed-unit placement used by static export and range delivery. A structural
 * change can require an owner-number suffix; its cost is recorded explicitly. */
export function placedArticle(plan) {
  if (typeof plan.source !== "string" || !Array.isArray(plan.slots)) return null;
  const units = [];
  for (let from = 0; from < plan.slots.length; from += 64) {
    const ordinals = plan.slots.slice(from, from + 64).map((row) => row.ordinal);
    units.push(...selectUnitDeliveries(plan.root, plan.projection, ordinals).selectedUnits);
  }
  const byOrdinal = new Map(units.map((row) => [row.ordinal, row]));
  const edits = [
    ...plan.projection.literalEdits,
    ...plan.slots.map((slot) => ({ at: slot.from, to: slot.to, text: byOrdinal.get(slot.ordinal).html })),
  ].sort((a, b) => a.at - b.at);
  let from = 0;
  const parts = [];
  for (const edit of edits) {
    if (edit.at < from || edit.to < edit.at) throw Error("overlapping structural placement");
    parts.push(plan.source.slice(from, edit.at), edit.text);
    from = edit.to;
  }
  parts.push(plan.source.slice(from));
  return { html: parts.join(""), units };
}

function affectedContainer(before, after) {
  let a = parseFragment(before, { sourceCodeLocationInfo: true }).childNodes[0];
  let b = parseFragment(after, { sourceCodeLocationInfo: true }).childNodes[0];
  if (!a?.sourceCodeLocation || !b?.sourceCodeLocation) return null;
  let selected = { selector: { article: true }, beforeHtml: slice(before, a), html: slice(after, b) };
  for (;;) {
    const left = children(a),
      right = children(b);
    if (left.length !== right.length) break;
    const changed = left
      .map((node, i) => (slice(before, node) === slice(after, right[i]) ? -1 : i))
      .filter((i) => i >= 0);
    if (changed.length !== 1) break;
    const i = changed[0],
      x = left[i],
      y = right[i],
      where = selector(x);
    if (!where || x.tagName !== y.tagName || JSON.stringify(where) !== JSON.stringify(selector(y))) break;
    const al = a.sourceCodeLocation,
      bl = b.sourceCodeLocation,
      xl = x.sourceCodeLocation,
      yl = y.sourceCodeLocation;
    if (
      before.slice(al.startOffset, xl.startOffset) !== after.slice(bl.startOffset, yl.startOffset) ||
      before.slice(xl.endOffset, al.endOffset) !== after.slice(yl.endOffset, bl.endOffset)
    )
      break;
    selected = { selector: where, beforeHtml: slice(before, x), html: slice(after, y) };
    a = x;
    b = y;
  }
  return selected;
}
const referenceKey = (unit) => unit.reference?.delivery + ":" + unit.reference?.digest;
const roots = (row) => {
  const nodes = parseFragment(row.html).childNodes.filter((node) => node.tagName);
  return row.occurrence
    ? nodes
        .map((node, index) => ({ occurrence: row.occurrence + ":" + index, id: attr(node, "id") }))
        .filter((row) => row.id)
    : [];
};
const occurrences = (units) => {
  const rows = units.flatMap(roots),
    counts = new Map();
  for (const row of rows) counts.set(row.occurrence, (counts.get(row.occurrence) ?? 0) + 1);
  return rows.filter((row) => counts.get(row.occurrence) === 1);
};
export function structuralArticleDelta(before, after, { maxSearchRows, onWork } = {}) {
  const old = placedArticle(before),
    next = placedArticle(after);
  if (!old || !next) return { eligible: false, reason: "container-boundary" };
  const a = before.projection.b,
    b = after.projection.b;
  let head = 0,
    tail = 0;
  while (head < a.length && head < b.length && JSON.stringify(a[head]) === JSON.stringify(b[head])) head++;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    JSON.stringify(a[a.length - 1 - tail]) === JSON.stringify(b[b.length - 1 - tail])
  )
    tail++;
  // Structural edits can necessarily renumber more than the ordinary range
  // budget. Export precisely that suffix instead of changing delivery routes.
  const remove = a.slice(head, a.length - tail).map((row) => row.id),
    upsert = b.slice(head, b.length - tail);
  const structure = affectedContainer(old.html, next.html);
  if (!structure) return { eligible: false, reason: "container-boundary" };
  const prior = new Set(old.units.map(referenceKey));
  const ordinals = next.units.filter((row) => !prior.has(referenceKey(row))).map((row) => row.ordinal);
  structure.beforeOccurrences = occurrences(old.units);
  structure.occurrences = occurrences(next.units);
  onWork?.({
    unitDeltaStructural: 1,
    unitDeltaPlacementUnits: old.units.length + next.units.length,
    unitDeltaBodyReads: 0,
    unitDeltaSearchRowsCompared: a.length + b.length,
    unitDeltaSearchRowsExported: remove.length + upsert.length,
    unitDeltaContainerBytes: Buffer.byteLength(structure.beforeHtml) + Buffer.byteLength(structure.html),
    unitDeltaExpandedSearchBudget: Number(remove.length + upsert.length > maxSearchRows),
  });
  // Verify selected ordinals against the native root before asynchronous
  // promotion. A transported reference never grants resource authority.
  for (const ordinal of ordinals) preparedArticleUnitAt(after.root, ordinal);
  return {
    eligible: true,
    structure,
    ordinals,
    search: remove.length || upsert.length ? [{ at: head, remove, upsert }] : [],
    paletteChanged: before.paletteHtml !== after.paletteHtml,
  };
}
