/** The v5 search kernel reads these fields of each occurrence. A block can be
 * omitted from a delta only when all of them are equal, not merely its text.
 * Public IDs are used for reader-side masking; never infer identity from text
 * because repeated prose/code has independent locations.
 */
import { nativeSearchProjectionPlan } from "../projection/search-projection-plan.mjs";
import { compactSearchBlock } from "../projection/page-search-record.mjs";

const sameCrumb = (a, b) =>
  a === b ||
  (Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((value, index) => value === b[index]));

const sameBlock = (a, b) =>
  a.txt === b.txt &&
  a.slug === b.slug &&
  a.d === b.d &&
  sameCrumb(a.crumb, b.crumb) &&
  a.title === b.title &&
  a.role === b.role &&
  Boolean(a.folded) === Boolean(b.folded) &&
  (a.kind ?? "prose") === (b.kind ?? "prose") &&
  (a.source ?? "") === (b.source ?? "");

const sameHeader = (a, b) =>
  a.relative === b.relative &&
  a.n === b.n &&
  a.t === b.t &&
  Boolean(a.includeInSite) === Boolean(b.includeInSite) &&
  Boolean(a.metadataOk) === Boolean(b.metadataOk);

function blockMap(blocks) {
  if (!Array.isArray(blocks)) return null;
  const result = new Map();
  for (const block of blocks) {
    if (
      !block ||
      typeof block.id !== "string" ||
      !block.id ||
      block.id.includes("\0") ||
      result.has(block.id) ||
      typeof block.txt !== "string" ||
      typeof block.slug !== "string" ||
      !Number.isSafeInteger(block.d) ||
      !(
        typeof block.crumb === "string" ||
        (Array.isArray(block.crumb) && block.crumb.every((part) => typeof part === "string"))
      ) ||
      (block.kind !== undefined && typeof block.kind !== "string") ||
      (block.title !== undefined && typeof block.title !== "string") ||
      (block.role !== undefined && typeof block.role !== "string") ||
      (block.source != null && typeof block.source !== "string")
    )
      return null;
    result.set(block.id, block);
  }
  return result;
}

/** Both inputs are *expanded* search projections. The result contains only
 * blocks that must appear in a new immutable patch segment, plus the public
 * IDs that must mask older segment occurrences. A caller must still verify
 * its previous generation and atomically publish the complete root manifest.
 */
export function searchBlockDelta(before, after, { maxTouched = 256 } = {}) {
  if (!Number.isSafeInteger(maxTouched) || maxTouched < 0) throw Error("invalid search delta budget");
  if (!before || !after || !sameHeader(before, after))
    return { eligible: false, reason: "document-metadata" };
  const old = blockMap(before.blocks),
    current = blockMap(after.blocks);
  if (!old || !current) return { eligible: false, reason: "block-identity-or-shape" };
  const touched = new Set(),
    added = [];
  for (const [id, previous] of old) {
    const next = current.get(id);
    if (!next || !sameBlock(previous, next)) touched.add(id);
  }
  for (const block of after.blocks) {
    const previous = old.get(block.id);
    if (!previous || !sameBlock(previous, block)) {
      touched.add(block.id);
      added.push(block);
    }
  }
  if (touched.size > maxTouched) return { eligible: false, reason: "delta-budget", touched: touched.size };
  return {
    eligible: true,
    document: after.relative,
    touched: [...touched].sort(),
    added,
    unchanged: current.size - added.length,
  };
}

/** Conservative direct delta for two already-persisted compact projections.
 * Stable row order is a fast-path proof, not a requirement of search semantics:
 * reorder or section-table changes fall back to the full v5/v8 comparison.
 * Eligible results are byte-equivalent to that comparator, including public
 * IDs used for reader-side masking.
 * Both inputs are held by one speed worker and each is bound to its CAS body
 * digest before this result is used by the collection indexer. */
export function searchBlockDeltaCompact(before, after, { maxTouched = 256 } = {}) {
  if (!Number.isSafeInteger(maxTouched) || maxTouched < 0) throw Error("invalid search delta budget");
  if (!before || !after || !sameHeader(before, after))
    return { eligible: false, reason: "document-metadata" };
  if (
    before.format !== 1 ||
    after.format !== 1 ||
    !Array.isArray(before.sections) ||
    !Array.isArray(after.sections) ||
    !Array.isArray(before.blocks) ||
    !Array.isArray(after.blocks) ||
    JSON.stringify(before.sections) !== JSON.stringify(after.sections)
  )
    return { eligible: false, reason: "section-table-or-format" };
  // A row insertion, deletion or move can change which public ID owns an
  // occurrence. Let the general map-based comparator handle it so the speed
  // hint and the ordinary path publish identical patch bytes.
  if (before.blocks.length !== after.blocks.length) return { eligible: false, reason: "row-topology" };
  const seenBefore = new Set(),
    seenAfter = new Set(),
    touched = new Set(),
    added = [],
    replacedIds = [];
  for (let index = 0; index < Math.max(before.blocks.length, after.blocks.length); index++) {
    const old = before.blocks[index],
      next = after.blocks[index];
    if (!old || !next) return { eligible: false, reason: "block-identity-or-shape" };
    for (const [row, seen, sections] of [
      [old, seenBefore, before.sections],
      [next, seenAfter, after.sections],
    ]) {
      if (!row) continue;
      if (
        typeof row.id !== "string" ||
        !row.id ||
        row.id.includes("\0") ||
        seen.has(row.id) ||
        typeof row.txt !== "string" ||
        !Number.isSafeInteger(row.s) ||
        row.s < 0 ||
        row.s >= sections.length ||
        (row.kind !== undefined && typeof row.kind !== "string") ||
        (row.source != null && typeof row.source !== "string")
      )
        return { eligible: false, reason: "block-identity-or-shape" };
      seen.add(row.id);
    }
    if (
      old &&
      next &&
      old.id === next.id &&
      old.txt === next.txt &&
      old.s === next.s &&
      old.role === next.role &&
      Boolean(old.folded) === Boolean(next.folded) &&
      (old.kind ?? "prose") === (next.kind ?? "prose") &&
      (old.source ?? "") === (next.source ?? "")
    )
      continue;
    if (old.id !== next.id) replacedIds.push([old.id, next.id]);
    if (old) touched.add(old.id);
    if (next) {
      touched.add(next.id);
      const { s, ...row } = next;
      added.push({ ...row, ...after.sections[s] });
    }
    if (touched.size > maxTouched) return { eligible: false, reason: "delta-budget", touched: touched.size };
  }
  if (replacedIds.some(([oldId, newId]) => seenAfter.has(oldId) || seenBefore.has(newId)))
    return { eligible: false, reason: "row-identity-move" };
  return {
    eligible: true,
    document: after.relative,
    touched: [...touched].sort(),
    added,
    unchanged: after.blocks.length - added.length,
  };
}
/** Derive a collection-index delta from certified persistent contribution roots.
 * This is the same semantic comparison as searchBlockDelta, but unchanged
 * subtrees never enter a block map. Public owner-only changes are not index
 * changes. The returned hint is still bound to both persisted body digests by
 * the production worker before the collection indexer may use it.
 *
 * null means native provenance/context is unavailable: use the general path.
 * An explicit ineligible result (metadata/budget) must not be promoted to success.
 */
export function searchBlockDeltaNative(before, after, { maxTouched = 256, onWork } = {}) {
  if (!Number.isSafeInteger(maxTouched) || maxTouched < 0) throw Error("invalid search delta budget");
  const previous = nativeSearchProjectionPlan(before),
    current = nativeSearchProjectionPlan(after);
  if (!previous || !current || previous.sections !== current.sections) return null;
  if (!sameHeader(before, after)) return { eligible: false, reason: "document-metadata" };
  const work = {
    searchDeltaNativeNodesVisited: 0,
    searchDeltaNativeRowsCompared: 0,
    searchDeltaNativeUsed: 1,
  };
  const old = [],
    next = [];
  const collect = (node, target) => {
    if (!node) return;
    if (node.left) {
      collect(node.left, target);
      collect(node.right, target);
    } else target.push(...node.value.projected);
  };
  const visit = (a, b) => {
    work.searchDeltaNativeNodesVisited++;
    if (a === b || (a?.indexIdentity && a.indexIdentity === b?.indexIdentity)) return;
    if (a?.left && b?.left && a.count === b.count && a.left.count === b.left.count) {
      visit(a.left, b.left);
      visit(a.right, b.right);
    } else {
      collect(a, old);
      collect(b, next);
    }
  };
  visit(previous.root, current.root);
  const expand = (row) => {
    const { s, ...block } = compactSearchBlock(row);
    return { ...block, ...after.sections[s] };
  };
  const oldMap = new Map(old.map((row) => [row.id, expand(row)])),
    newMap = new Map(next.map((row) => [row.id, expand(row)]));
  work.searchDeltaNativeRowsCompared = old.length + next.length;
  const touched = new Set(),
    added = [];
  for (const [id, block] of oldMap) if (!newMap.has(id) || !sameBlock(block, newMap.get(id))) touched.add(id);
  for (const [id, block] of newMap)
    if (!oldMap.has(id) || !sameBlock(oldMap.get(id), block)) {
      touched.add(id);
      added.push(block);
    }
  onWork?.(work);
  if (touched.size > maxTouched) return { eligible: false, reason: "delta-budget", touched: touched.size };
  return {
    eligible: true,
    document: after.relative,
    touched: [...touched].sort(),
    added,
    unchanged: (current.root?.indexRows ?? after.blocks.length) - added.length,
  };
}
