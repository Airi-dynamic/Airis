import { rememberSyntaxPayload, rememberSyntaxView } from "./syntax-observation.mjs";
import { MARKDOWN_SYNTAX, parseMarkdownSyntax } from "./markdown-parser.mjs";
import { applyAuthorEdits } from "../../authoring/author-edits.mjs";
import { sourceChangeRange } from "../../authoring/maintenance/source-change-range.mjs";
import { reconcileBlocks } from "../../article/regions/block-identity.mjs";
import { SyntaxUnitIndex } from "./syntax-unit-index.mjs";
import { markdownUnitKinds, markdownUnitDependencies } from "./markdown-unit-contract.mjs";
import {
  relativePoint,
  absolutePoint,
  samePoint,
  pointAfterReplacement,
  mapSyntaxPositions,
} from "../../source/bindings/source-position.mjs";

export { MARKDOWN_SYNTAX, parseMarkdownSyntax } from "./markdown-parser.mjs";

// This deliberately small fast path cannot introduce Markdown delimiters,
// references, autolinks, lists, tables, HTML, indentation or line boundaries.
// Chinese 、 is prose punctuation, not a CommonMark/GFM control character.
const plain = /^[\p{L}\p{N}](?:[\p{L}\p{N} ,，、。！？：；]*[\p{L}\p{N}，、。！？：；])?$/u;
export const isLocallyEditablePlainParagraph = (value) => typeof value === "string" && plain.test(value);

export const newSyntaxCounters = () => ({
  fullParses: 0,
  localParses: 0,
  parsedCodeUnits: 0,
  comparedCodeUnits: 0,
  changeRangeBlockComparisons: 0,
  changeRangeScalarComparisons: 0,
  verifiedCodeUnits: 0,
  appliedEditCodeUnits: 0,
  appliedEdits: 0,
  identityUnitsVisited: 0,
  positionNodesVisited: 0,
  absoluteNodesMaterialized: 0,
  relativeNodesMaterialized: 0,
  treeMaterializations: 0,
  materializedUnitReferences: 0,
  snapshotObjectsVisited: 0,
  mutableTreesMaterialized: 0,
  mutableNodesMaterialized: 0,
  mutableObjectsCloned: 0,
  sourceOutlineNodesMaterialized: 0,
  unitIndexNodesVisited: 0,
  unitIndexNodesWritten: 0,
  syntaxUnitRecordsMaterialized: 0,
  identityRecordsMaterialized: 0,
});

function difference(before, after, counters) {
  return sourceChangeRange(before, after, (work) => Object.assign(counters, work));
}

/** These are ordinary source-string comparisons, not zero-cost edit proofs.
 * Comparing disjoint segments avoids allocating a second whole input and avoids
 * repeating the prefix/suffix difference scan when the caller supplies edits. */
function verifiedEdits(before, after, edits, counters) {
  if (!Array.isArray(edits)) throw Error("invalid Markdown edits");
  let oldCursor = 0,
    newCursor = 0,
    lastStart = -1,
    changed = false;
  for (const edit of edits) {
    if (
      !edit ||
      !Number.isSafeInteger(edit.start) ||
      !Number.isSafeInteger(edit.end) ||
      edit.start < oldCursor ||
      edit.start <= lastStart ||
      edit.end < edit.start ||
      edit.end > before.length ||
      typeof edit.text !== "string"
    )
      throw Error("invalid Markdown snapshot edit range");
    const gap = edit.start - oldCursor;
    counters.verifiedCodeUnits += gap + edit.text.length;
    if (
      before.slice(oldCursor, edit.start) !== after.slice(newCursor, newCursor + gap) ||
      edit.text !== after.slice(newCursor + gap, newCursor + gap + edit.text.length)
    )
      throw Error("Markdown edits do not reproduce input snapshot");
    if (before.slice(edit.start, edit.end) !== edit.text) changed = true;
    oldCursor = edit.end;
    newCursor += gap + edit.text.length;
    lastStart = edit.start;
  }
  counters.verifiedCodeUnits += before.length - oldCursor;
  if (before.slice(oldCursor) !== after.slice(newCursor))
    throw Error("Markdown edits do not reproduce input snapshot");
  if (!changed) return null;
  return { start: edits[0].start, oldEnd: oldCursor, newEnd: newCursor };
}

function freezeTree(tree, counters) {
  const stack = [tree];
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== "object" || Object.isFrozen(item)) continue;
    counters.snapshotObjectsVisited++;
    for (const value of Object.values(item)) if (value && typeof value === "object") stack.push(value);
    Object.freeze(item);
  }
  return tree;
}

/** Count once per immutable syntax payload. The cache reserves canonical,
 * relative and absolute views, including repeated strings, before any lazy
 * materialization occurs. This is deliberately an upper bound, not V8 RSS. */
function captureSyntax(node, counters) {
  const stack = [node],
    seen = new Set();
  let charge = 0;
  let hasHtml = false,
    hasDefinition = false;
  while (stack.length) {
    const item = stack.pop();
    if (typeof item === "string") {
      charge += 32 + item.length * 2;
      continue;
    }
    if (!item || typeof item !== "object") {
      charge += 8;
      continue;
    }
    if (seen.has(item)) continue;
    seen.add(item);
    rememberSyntaxPayload(item);
    if (item.type === "html") hasHtml = true;
    if (item.type === "definition") hasDefinition = true;
    counters.snapshotObjectsVisited++;
    const values = Object.values(item);
    charge += 64 + values.length * 24;
    for (const value of values) stack.push(value);
    Object.freeze(item);
  }
  return { node, origin: node.position.start, charge, relative: null, hasHtml, hasDefinition };
}

const snapshotState = new WeakMap();
const syntaxOrigins = new WeakMap();
/** Text-only analyses may share a native immutable payload. Author coordinates
 * and mutable lowering data never enter this identity; edited leases reject it. */
export function syntaxTextOrigin(node) {
  const origin = syntaxOrigins.get(node);
  return origin &&
    node.type === origin.type &&
    node.value === origin.value &&
    node.lang === origin.lang &&
    node.meta === origin.meta
    ? origin
    : null;
}
export const syntaxSnapshotStorageCharge = (snapshot) => snapshotState.get(snapshot)?.charge;
/** Native syntax cursors preserve subtree identity. Transported snapshots use
 * their validated public views and cannot claim an incremental transition. */
export const nativeSyntaxIndex = (snapshot) => snapshotState.get(snapshot)?.unitIndex ?? null;
/** Locate an exact original code fence without expanding a container or a
 * snapshot's compatibility arrays. Stored syntax positions are relocated through
 * the current order leaf, then only the containing child path is inspected. */
export function nativeCodeAtRange(snapshot, start, end) {
  const row = nativeSyntaxIndex(snapshot)?.containing(start),
    block = row?.block;
  if (!block || start < block.position.start.offset || end > block.position.end.offset) return null;
  const delta = block.stored.origin.offset - block.position.start.offset,
    from = start + delta,
    to = end + delta;
  let node = block.stored.node;
  while (node && node.position?.start.offset <= from && node.position?.end.offset >= to) {
    if (node.type === "code")
      return node.position.start.offset === from && node.position.end.offset === to ? node : null;
    const children = node.children ?? [];
    let low = 0,
      high = children.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (children[mid].position?.start.offset <= from) low = mid + 1;
      else high = mid;
    }
    node = children[low - 1];
  }
  return null;
}
/** Storage consumes the native producer's immutable tree, never public .tree
 * or .units compatibility views. No disk or cache policy enters this module. */
export function syntaxSnapshotData(snapshot) {
  const state = snapshotState.get(snapshot);
  if (!state?.unitIndex?.root) return null;
  return Object.freeze({
    index: state.unitIndex,
    root: state.root,
    position: state.position,
    identityMeta: Object.freeze({ ...state.identityMeta }),
    charge: state.charge,
  });
}
/** Restore a complete, explicitly requested parser product. The storage
 * reader supplies owned payloads; flags on wire snapshots grant no authority. */
export function restoreStoredMarkdownSyntax(document, source, header, rows, topology) {
  const counters = newSyntaxCounters(),
    meta = header?.identityMeta;
  if (
    typeof document !== "string" ||
    !document ||
    typeof source !== "string" ||
    !source.isWellFormed() ||
    header?.root?.type !== "root" ||
    !meta ||
    meta.version !== 1 ||
    meta.document !== document ||
    !Number.isSafeInteger(meta.nextId) ||
    meta.nextId < 0 ||
    !Array.isArray(rows) ||
    !rows.length ||
    header.position?.end?.offset !== source.length
  )
    throw Error("invalid stored Markdown syntax");
  const ids = new Set();
  const blocks = rows.map(({ identity, kind, node, position, text, gap }) => {
    const serial =
      typeof identity === "string" && /^b[0-9a-z]+$/u.test(identity)
        ? Number.parseInt(identity.slice(1), 36)
        : NaN;
    if (
      !Number.isSafeInteger(serial) ||
      serial >= meta.nextId ||
      ids.has(identity) ||
      node?.type !== kind ||
      typeof text !== "string" ||
      typeof gap !== "string" ||
      !node.position?.start ||
      !node.position?.end ||
      node.position.end.offset - node.position.start.offset !== text.length ||
      source.slice(position?.start?.offset, position?.end?.offset) !== text
    )
      throw Error("invalid stored Markdown syntax unit");
    ids.add(identity);
    return Object.freeze({
      kind,
      text,
      position: freezeTree(position, counters),
      stored: captureSyntax(node, counters),
    });
  });
  const index = SyntaxUnitIndex.capture(source, blocks, rows, topology);
  if (!index) throw Error("stored Markdown syntax positions differ from source");
  const snapshot = makeSnapshot(
    document,
    source,
    {
      blocks,
      unitIndex: index,
      identityMeta: Object.freeze({ ...meta }),
      root: freezeTree(header.root, counters),
      position: freezeTree(header.position, counters),
    },
    null,
    counters,
  );
  return { snapshot, counters };
}
export function syntaxUnitDelta(before, after) {
  const a = snapshotState.get(before),
    b = snapshotState.get(after);
  if (!a || !b || before.document !== after.document) return null;
  if (a === b) return Object.freeze({ from: 0, removed: 0, inserted: 0 });
  return b.parentToken === a.token ? b.delta : null;
}

/** Resolve one occurrence without allocating the document's public unit array.
 * Transported snapshots keep the ordinary validated range-table boundary. */
export function syntaxRangeLookup(snapshot) {
  const state = snapshotState.get(snapshot);
  if (state?.unitIndex)
    return (position) => {
      if (!position) return undefined;
      const row = state.unitIndex.containing(
        position.start.offset,
        () => state.accounting.current.unitIndexNodesVisited++,
      );
      return row &&
        row.block.position.start.offset === position.start.offset &&
        row.block.position.end.offset === position.end.offset
        ? row.identity
        : undefined;
    };
  const ranges = new Map(
    (snapshot?.units ?? []).map((unit) => [
      unit.position.start.offset + ":" + unit.position.end.offset,
      unit.identity,
    ]),
  );
  return (position) => position && ranges.get(position.start.offset + ":" + position.end.offset);
}

/** Materialize the units directly into a mutable remark input. Unlike .tree then
 * structuredClone, moved units do not allocate/freeze a second absolute tree.
 * The source outline omits phrasing: Context matching needs sibling code fences,
 * not every emphasis/link/token descendant. Both paths account for allocations. */
export function materializeMarkdownSyntax(
  snapshot,
  { sourceOutline = false, lazy = false, range = null } = {},
) {
  if (snapshot?.grammar !== MARKDOWN_SYNTAX) throw Error("invalid Markdown syntax snapshot");
  const state = snapshotState.get(snapshot);
  // Worker/JSON snapshots keep the public plain-data contract. Native snapshots
  // use their stored origin so a relative getter need not first clone the payload.
  if (
    range &&
    (!Array.isArray(range) ||
      range.length !== 2 ||
      !state?.unitIndex ||
      !range.every(Number.isSafeInteger) ||
      range[0] < 0 ||
      range[1] < range[0] ||
      range[1] > state.unitIndex.count)
  )
    throw Error("invalid native syntax range");
  const position = state?.position ?? snapshot.tree.position;
  const root =
    state?.root ??
    Object.fromEntries(
      Object.entries(snapshot.tree).filter(([key]) => key !== "children" && key !== "position"),
    );
  const counters = state?.counters ?? newSyntaxCounters();
  const copyValue = (value) => {
    if (!value || typeof value !== "object") return value;
    counters.mutableObjectsCloned++;
    if (Array.isArray(value)) return value.map(copyValue);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyValue(item)]));
  };
  const copyNode = (node, map) => {
    if (lazy && !sourceOutline) {
      counters.mutableNodesMaterialized++;
      counters.mutableObjectsCloned++;
      const copy = {};
      syntaxOrigins.set(copy, node);
      const own = (key, value) => {
        Object.defineProperty(copy, key, { value, writable: true, enumerable: true, configurable: true });
        return value;
      };
      for (const key of Object.keys(node)) {
        if (key === "position" || key === "children" || (node[key] && typeof node[key] === "object")) {
          Object.defineProperty(copy, key, {
            enumerable: true,
            configurable: true,
            get() {
              const value = node[key];
              if (key === "position") {
                counters.positionNodesVisited++;
                counters.mutableObjectsCloned += 3;
                return own(key, { start: map(value.start), end: map(value.end) });
              }
              if (key === "children") {
                counters.mutableObjectsCloned++;
                return own(
                  key,
                  value.map((child) => copyNode(child, map)),
                );
              }
              return own(key, copyValue(value));
            },
            set(value) {
              own(key, value);
            },
          });
        } else copy[key] = node[key];
      }
      rememberSyntaxView(copy, node);
      return copy;
    }
    counters.positionNodesVisited++;
    counters[sourceOutline ? "sourceOutlineNodesMaterialized" : "mutableNodesMaterialized"]++;
    counters.mutableObjectsCloned++;
    const copy = {};
    syntaxOrigins.set(copy, node);
    for (const [key, value] of Object.entries(node)) {
      if (key === "position") {
        counters.mutableObjectsCloned += 3;
        copy.position = { start: map(value.start), end: map(value.end) };
      } else if (key === "children") {
        if (sourceOutline && ["paragraph", "heading", "table"].includes(node.type)) continue;
        counters.mutableObjectsCloned++;
        copy.children = value.map((child) => copyNode(child, map));
      } else if (!sourceOutline || node.type === "code" || key === "type") copy[key] = copyValue(value);
    }
    return copy;
  };
  counters.mutableTreesMaterialized++;
  counters.mutableObjectsCloned += 2; // root and its children array
  const result = {
    ...copyValue(root),
    children: state?.unitIndex
      ? Array.from(state.unitIndex.entries(...(range ?? [])), ({ block }) =>
          copyNode(block.stored.node, (point) =>
            absolutePoint(relativePoint(point, block.stored.origin), block.position.start),
          ),
        )
      : snapshot.units.map((unit, index) => {
          const stored = state?.blocks[index].stored;
          const origin = stored?.origin ?? { line: 1, column: 1, offset: 0 };
          return copyNode(stored?.node ?? unit.syntax, (point) =>
            absolutePoint(relativePoint(point, origin), unit.position.start),
          );
        }),
  };
  if (position) result.position = copyValue(position);
  return result;
}

function relativeSyntax(stored, counters) {
  if (!stored.relative) {
    const zero = { line: 1, column: 1, offset: 0 };
    stored.relative = samePoint(stored.origin, zero)
      ? stored.node
      : freezeTree(
          mapSyntaxPositions(
            stored.node,
            (point) => relativePoint(point, stored.origin),
            counters,
            "relativeNodesMaterialized",
          ),
          counters,
        );
  }
  return stored.relative;
}

function absoluteSyntax(block, counters) {
  if (samePoint(block.position.start, block.stored.origin)) return block.stored.node;
  return freezeTree(
    mapSyntaxPositions(
      block.stored.node,
      (point) => absolutePoint(relativePoint(point, block.stored.origin), block.position.start),
      counters,
      "absoluteNodesMaterialized",
    ),
    counters,
  );
}

/** Paragraph parsing depends on reference definitions, not neighboring rendered
 * bodies. Nested definitions retain the full-parser boundary until their source
 * representation is modeled; never guess their indentation or precedence. */
function paragraphReferenceContext(previous) {
  if (previous.referenceContext !== undefined) return previous.referenceContext;
  const definitions = [];
  for (const block of previous.blocks) {
    if (block.kind === "definition") {
      definitions.push(block.text);
      continue;
    }
    if (["paragraph", "heading", "code", "thematicBreak"].includes(block.kind)) continue;
    const pending = [block.stored.node];
    while (pending.length) {
      const node = pending.pop();
      if (node.type === "definition") return (previous.referenceContext = null);
      if (node.children) pending.push(...node.children);
    }
  }
  return (previous.referenceContext = { source: definitions.join("\n\n"), count: definitions.length });
}
function containerBoundaryMatches(previous, source, index, delta, references, counters, replacement) {
  const get = (i) => previous.unitIndex?.at(i)?.block ?? previous.blocks[i];
  const size = previous.unitIndex?.count ?? previous.blocks.length;
  const from = Math.max(0, index - 1),
    to = Math.min(size, index + 2);
  const left = get(from),
    right = get(to - 1),
    start = left.position.start.offset;
  const end = right.position.end.offset + delta;
  const text = source.slice(start, end),
    input = text + (references.count ? "\n\n" + references.source : "");
  const fragment = parseMarkdownSyntax(input);
  counters.parsedCodeUnits += input.length;
  if (fragment.children.length !== to - from + references.count) return false;
  for (let at = from; at < to; at++) {
    const old = get(at),
      node = fragment.children[at - from];
    const a = old.position.start.offset + (at > index ? delta : 0);
    const b = old.position.end.offset + (at >= index ? delta : 0);
    if (
      node?.type !== old.kind ||
      node.position.start.offset !== a - start ||
      node.position.end.offset !== b - start
    )
      return false;
    if (at !== index && text.slice(node.position.start.offset, node.position.end.offset) !== old.text)
      return false;
    if (at === index) {
      const shape = (value) =>
        JSON.stringify(value, (key, field) => (key === "position" ? undefined : field));
      if (shape(node) !== shape(replacement)) return false;
    }
  }
  return fragment.children.slice(to - from).every((node) => node.type === "definition");
}

function localBlocks(previous, source, change, counters) {
  const delta = source.length - previous.source.length;
  const eligible = (block) =>
    block.kind === "paragraph"
      ? block.position.start.offset <= change.start && block.position.end.offset >= change.oldEnd
      : block.position.start.offset < change.start && block.position.end.offset > change.oldEnd;
  const found = previous.unitIndex?.containing(change.start, () => counters.unitIndexNodesVisited++);
  const index = previous.unitIndex
    ? found && eligible(found.block)
      ? found.ordinal
      : -1
    : previous.blocks.findIndex(eligible);
  if (index < 0) return null;
  const block = found?.block ?? previous.blocks[index],
    node = block.stored.node,
    start = block.position.start.offset,
    end = block.position.end.offset;
  const oldText = block.text,
    nextText = source.slice(start, end + delta);
  let references = { source: "", count: 0 };
  if (markdownUnitKinds.includes(node.type)) {
    if (markdownUnitDependencies(node, new Map()) === null) return null;
    if (node.type !== "paragraph" && block.position.start.column !== 1) return null;
    references = paragraphReferenceContext(previous);
    if (!references) return null;
  } else if (node.type === "code") {
    const opening = /^ {0,3}(\x60{3,}|~{3,})[^\r\n]*(?:\r\n|\r|\n)/.exec(oldText);
    // A slice starting at an indented fence loses CommonMark deindent state.
    if (!opening || block.position.start.column !== 1 || !nextText.startsWith(opening[0])) return null;
    const fence = opening[1],
      close = new RegExp("(?:\\r\\n|\\r|\\n) {0,3}" + fence[0] + "{" + fence.length + ",}[ \\t]*$");
    const tail = close.exec(oldText);
    if (
      !tail ||
      !nextText.endsWith(tail[0]) ||
      change.start < start + opening[0].length ||
      change.oldEnd > start + tail.index
    )
      return null;
  } else return null;
  const input = nextText + (references.count ? "\n\n" + references.source : "");
  const fragment = parseMarkdownSyntax(input);
  counters.parsedCodeUnits += input.length;
  const replacement = fragment.children[0];
  if (
    fragment.children.length !== 1 + references.count ||
    fragment.children.slice(1).some((node) => node.type !== "definition") ||
    replacement?.type !== node.type ||
    replacement.position.start.offset !== 0 ||
    replacement.position.end.offset !== nextText.length ||
    (node.type === "code" && (replacement.lang !== node.lang || replacement.meta !== node.meta))
  )
    return null;
  if (
    markdownUnitKinds.includes(node.type) &&
    node.type !== "paragraph" &&
    (!markdownUnitDependencies(replacement, new Map()) ||
      !containerBoundaryMatches(previous, source, index, delta, references, counters, replacement))
  )
    return null;
  const nextEnd = absolutePoint(replacement.position.end, block.position.start);
  const move = (point) => pointAfterReplacement(point, block.position.end, nextEnd);
  if (previous.unitIndex) {
    const replacementBlock = {
      kind: replacement.type,
      text: nextText,
      stored: captureSyntax(replacement, counters),
      position: freezeTree({ start: block.position.start, end: nextEnd }, counters),
    };
    return {
      unitIndex: previous.unitIndex.replace(index, replacementBlock, () => counters.unitIndexNodesWritten++),
      root: previous.root,
      identityMeta: previous.identityMeta,
      changedOrdinal: index,
      referenceContext: previous.referenceContext,
      position: { start: previous.position.start, end: move(previous.position.end) },
    };
  }
  const unchangedPosition = samePoint(block.position.end, nextEnd);
  const blocks = previous.blocks.map((item, i) => {
    if (i < index || (i > index && unchangedPosition)) return item;
    if (i === index)
      return {
        kind: replacement.type,
        text: nextText,
        stored: captureSyntax(replacement, counters),
        position: freezeTree({ start: block.position.start, end: nextEnd }, counters),
      };
    return {
      ...item,
      position: freezeTree({ start: move(item.position.start), end: move(item.position.end) }, counters),
    };
  });
  return {
    blocks,
    root: previous.root,
    referenceContext: previous.referenceContext,
    position: { start: previous.position.start, end: move(previous.position.end) },
  };
}

/** Parse a closed structural window, retaining its unchanged neighbour guards.
 * Guards are compared as syntax (not merely text): a new list/fence/table may
 * consume a neighbour without changing its bytes. Definitions and author HTML
 * retain the whole-document boundary until their wider dependencies are known. */
function structuralBlocks(previous, source, change, counters, edits) {
  const index = previous.unitIndex,
    references = paragraphReferenceContext(previous);
  if (!index?.count || !references) return null;
  const visit = () => counters.unitIndexNodesVisited++;
  // A native syntax index excludes trailing source whitespace. Only that
  // proven tail may route an otherwise absent EOF boundary to its last unit.
  // The actual parser still sees the complete old/new EOF window and guards.
  let throughTail = false;
  const boundaryRow = (offset) => {
    const row = index.containing(offset, visit);
    if (row) return row;
    const end = index.root.span.offset;
    if (offset < end || offset > previous.source.length || !/^[ \t\r\n]*$/u.test(previous.source.slice(end)))
      return null;
    throughTail = true;
    return { ordinal: index.count - 1, ...index.at(index.count - 1, visit) };
  };
  const first = boundaryRow(change.start),
    last = boundaryRow(change.oldEnd);
  if (!first || !last) return null;
  const from = Math.max(0, first.ordinal - 1),
    to = Math.min(index.count, last.ordinal + 2);
  const old = [...index.entries(from, to)];
  if (old.some((row) => row.block.position.start.column !== 1)) return null;
  const left = old[0].block,
    right = old.at(-1).block;
  const start = left.position.start.offset,
    end = throughTail ? previous.source.length : right.position.end.offset;
  if (change.start < start || change.oldEnd > end) return null;
  const shape = (node) => JSON.stringify(node, (key, value) => (key === "position" ? undefined : value));
  const closed = (node) => {
    const pending = [node];
    while (pending.length) {
      const item = pending.pop();
      if (item.type === "html" || item.type === "definition") return false;
      if (item.children) pending.push(...item.children);
    }
    return true;
  };
  if (old.some((row) => !closed(row.block.stored.node))) return null;
  const delta = source.length - previous.source.length,
    text = source.slice(start, end + delta);
  const input = text + (references.count ? "\n\n" + references.source : "");
  const parsed = parseMarkdownSyntax(input);
  counters.parsedCodeUnits += input.length;
  const nodes = parsed.children.filter((node) => node.position.start.offset < text.length);
  if (
    nodes.some((node) => node.position.end.offset > text.length || !closed(node)) ||
    parsed.children.length !== nodes.length + references.count ||
    parsed.children.slice(nodes.length).some((node) => node.type !== "definition")
  )
    return null;
  const guard = (row, node, shift) =>
    node &&
    node.position.start.offset === row.position.start.offset - start + shift &&
    node.position.end.offset === row.position.end.offset - start + shift &&
    shape(node) === shape(row.stored.node);
  // The slice must not invent a beginning/end of document. At least the
  // boundary neighbour on each non-document edge must survive unchanged.
  if (from > 0 && !guard(left, nodes[0], 0)) return null;
  if (to < index.count && !guard(right, nodes.at(-1), delta)) return null;
  // An open fence at the end of the slice could absorb unseen following input.
  for (const item of nodes)
    if (item.type === "code") {
      const body = text.slice(item.position.start.offset, item.position.end.offset);
      const opening = /^ {0,3}(\x60{3,}|~{3,})[^\r\n]*(?:\r\n|\r|\n)/.exec(body);
      if (!opening) return null;
      const fence = opening[1],
        closing = new RegExp("(?:\\r\\n|\\r|\\n) {0,3}" + fence[0] + "{" + fence.length + ",}[ \\t]*$");
      if (!closing.test(body)) return null;
    }
  const blocks = nodes.map((node) => ({
    kind: node.type,
    text: text.slice(node.position.start.offset, node.position.end.offset),
    stored: captureSyntax(node, counters),
    position: freezeTree(
      {
        start: absolutePoint(node.position.start, left.position.start),
        end: absolutePoint(node.position.end, left.position.start),
      },
      counters,
    ),
  }));
  const identities = reconcileBlocks(
    {
      ...previous.identityMeta,
      blocks: old.map(({ block, identity }) => ({
        kind: block.kind,
        text: block.text,
        start: block.position.start.offset,
        end: block.position.end.offset,
        identity,
      })),
    },
    blocks.map((block) => ({
      kind: block.kind,
      text: block.text,
      start: block.position.start.offset,
      end: block.position.end.offset,
    })),
    {
      document: previous.identityMeta.document,
      edits: edits ?? [
        {
          start: change.start,
          end: change.oldEnd,
          text: source.slice(change.start, change.newEnd),
        },
      ],
    },
  );
  const oldById = new Map(old.map((row) => [row.identity, row]));
  let cursor = start - old[0].gap.length;
  const rows = blocks.map((block, i) => {
    const identity = identities.state.blocks[i].identity,
      prior = oldById.get(identity);
    // Retain immutable syntax for exact guard/unchanged bodies as well.
    if (
      prior &&
      prior.block.text === block.text &&
      shape(prior.block.stored.node) === shape(block.stored.node)
    )
      block = { ...block, stored: prior.block.stored };
    const gap = source.slice(cursor, block.position.start.offset);
    cursor = block.position.end.offset;
    return { block, gap, identity };
  });
  let remove = to - from;
  // The first following record owns the inter-block gap. Rebase that boundary
  // alone; all later syntax positions remain prefix computations.
  if (to < index.count) {
    const following = index.at(to, visit),
      a = following.block.position.start;
    rows.push({ ...following, gap: source.slice(cursor, a.offset + delta) });
    remove++;
  }
  // Account for line/column movement using the actual edited text, including
  // trailing whitespace, rather than the last node's possibly shorter range.
  let lines = 0,
    column = left.position.start.column,
    offset = start;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    offset++;
    if (c === 13 || c === 10) {
      if (c === 13 && text.charCodeAt(i + 1) === 10) {
        i++;
        offset++;
      }
      lines++;
      column = 1;
    } else column++;
  }
  const boundary = { offset, line: left.position.start.line + lines, column };
  const previousRows = to < index.count ? [...old, index.at(to)] : old;
  const sameRow = (a, b) => a.identity === b.identity && a.gap === b.gap && a.block.stored === b.block.stored;
  let prefix = 0,
    suffix = 0;
  while (prefix < previousRows.length && prefix < rows.length && sameRow(previousRows[prefix], rows[prefix]))
    prefix++;
  while (
    suffix < previousRows.length - prefix &&
    suffix < rows.length - prefix &&
    sameRow(previousRows.at(-1 - suffix), rows.at(-1 - suffix))
  )
    suffix++;
  const changedRows = rows.slice(prefix, rows.length - suffix);
  const removed = remove - prefix - suffix;
  return {
    unitIndex: index.splice(from + prefix, removed, changedRows, () => counters.unitIndexNodesWritten++),
    root: previous.root,
    identityMeta: { ...previous.identityMeta, nextId: identities.state.nextId },
    referenceContext: references,
    position: {
      start: previous.position.start,
      end: pointAfterReplacement(
        previous.position.end,
        throughTail ? previous.position.end : right.position.end,
        boundary,
      ),
    },
    delta: { from: from + prefix, removed, inserted: changedRows.length },
    identityWork: { visited: old.length + blocks.length, counters: identities.counters },
  };
}

function makeSnapshot(document, source, state, identities, counters) {
  let tree,
    units,
    blocks = state.blocks;
  let identityRows = identities ? freezeTree(identities, counters) : null;
  const unitIndex = state.unitIndex ?? SyntaxUnitIndex.capture(source, blocks, identities.blocks);
  const identityMeta = state.identityMeta ?? {
    version: identities.version,
    document: identities.document,
    nextId: identities.nextId,
  };
  const rows = () =>
    unitIndex
      ? unitIndex.entries()
      : blocks.map((block, i) => ({
          block,
          identity: identities.blocks[i].identity,
        }));
  const materializedBlocks = () => (blocks ??= [...rows()].map((row) => row.block));
  const materializedIdentities = () => {
    if (!identityRows) {
      accounting.current.identityRecordsMaterialized += unitIndex.count;
      identityRows = freezeTree(
        {
          ...identityMeta,
          blocks: [...rows()].map(({ block, identity }) => ({
            text: block.text,
            kind: block.kind,
            source: "",
            start: block.position.start.offset,
            end: block.position.end.offset,
            identity,
          })),
        },
        counters,
      );
    }
    return identityRows;
  };
  const referenceContext =
    state.referenceContext !== undefined
      ? state.referenceContext
      : blocks.some((block) => block.kind !== "definition" && block.stored.hasDefinition)
        ? null
        : {
            source: blocks
              .filter((block) => block.kind === "definition")
              .map((block) => block.text)
              .join("\n\n"),
            count: blocks.filter((block) => block.kind === "definition").length,
          };
  const accounting = { current: counters };
  const snapshot = Object.freeze({
    grammar: MARKDOWN_SYNTAX,
    document,
    source,
    get units() {
      if (!units) {
        accounting.current.syntaxUnitRecordsMaterialized += unitIndex?.count ?? blocks.length;
        units = Object.freeze(
          [...rows()].map(({ block, identity }) =>
            Object.freeze({
              identity,
              kind: block.kind,
              position: block.position,
              get syntax() {
                return relativeSyntax(block.stored, accounting.current);
              },
            }),
          ),
        );
      }
      return units;
    },
    hasHtml: unitIndex ? unitIndex.hasHtml : blocks.some((block) => block.stored.hasHtml),
    get tree() {
      if (!tree) {
        const work = accounting.current;
        work.treeMaterializations++;
        work.materializedUnitReferences += unitIndex?.count ?? blocks.length;
        tree = freezeTree(
          {
            ...state.root,
            children: materializedBlocks().map((block) => absoluteSyntax(block, work)),
            position: state.position,
          },
          work,
        );
      }
      return tree;
    },
    get identities() {
      return materializedIdentities();
    },
  });
  const charge =
    512 +
    source.length * 2 +
    (unitIndex
      ? unitIndex.charge
      : blocks.reduce((total, block) => total + block.stored.charge * 3 + block.text.length * 2 + 1536, 0));
  snapshotState.set(snapshot, {
    token: Object.freeze({}),
    parentToken: state.parentToken ?? null,
    delta: state.delta ?? null,
    root: state.root,
    position: state.position,
    unitIndex,
    identityMeta,
    referenceContext,
    source,
    charge,
    counters,
    accounting,
    get blocks() {
      return materializedBlocks();
    },
    get identities() {
      return materializedIdentities();
    },
  });
  return snapshot;
}

/** Immutable syntax units plus a compatible absolute mdast view.
 * Parsing a local edit changes unit placements, never unchanged descendants.
 * Consumers requesting .tree, structuredClone or JSON pay for absolute/relative
 * views explicitly; the live counters include that work after parse returns.
 * These are in-process acceleration records, not persisted semantic identities.
 */
export class MarkdownSyntaxSession {
  constructor(document) {
    if (typeof document !== "string" || !document) throw Error("syntax session requires document identity");
    this.document = document;
    this.current = null;
  }
  fork() {
    const trial = new MarkdownSyntaxSession(this.document);
    trial.current = this.current;
    return trial;
  }
  parse(source, { edits } = {}) {
    return this.#parse(source, edits);
  }
  applyEdits(edits) {
    const previous = this.current && snapshotState.get(this.current);
    if (!previous) throw Error("Markdown edit has no baseline");
    const applied = applyAuthorEdits(previous.source, edits);
    const result = this.#parse(applied.source, applied.edits, applied);
    result.counters.appliedEditCodeUnits = applied.source.length;
    result.counters.appliedEdits = applied.edits.length;
    return { ...result, source: applied.source };
  }
  #parse(source, edits, applied) {
    if (typeof source !== "string") throw Error("Markdown source must be a string");
    const previous = this.current && snapshotState.get(this.current);
    if (edits !== undefined && !previous) throw Error("Markdown edit has no baseline");
    const counters = newSyntaxCounters();
    let change;
    if (previous) {
      if (edits !== undefined) {
        change = applied ? applied.change : verifiedEdits(previous.source, source, edits, counters);
        if (!change) {
          previous.counters = previous.accounting.current = counters;
          return { snapshot: this.current, counters };
        }
      } else {
        if (previous.source === source) {
          previous.counters = previous.accounting.current = counters;
          return { snapshot: this.current, counters };
        }
        change = difference(previous.source, source, counters);
      }
    }
    let state =
      previous &&
      (localBlocks(previous, source, change, counters) ??
        structuralBlocks(previous, source, change, counters, edits));
    const local = !!state;
    if (local) counters.localParses++;
    else {
      const tree = parseMarkdownSyntax(source);
      counters.fullParses++;
      counters.parsedCodeUnits += source.length;
      const { children, position, ...root } = tree;
      state = {
        root: freezeTree(root, counters),
        position: freezeTree(position, counters),
        blocks: children.map((node) => ({
          kind: node.type,
          text: source.slice(node.position.start.offset, node.position.end.offset),
          stored: captureSyntax(node, counters),
          position: node.position,
        })),
      };
    }
    if (local && state.unitIndex) {
      counters.identityUnitsVisited = state.identityWork?.visited ?? 1;
      counters.identity = state.identityWork?.counters ?? {
        rangeMatches: state.unitIndex.count,
        exactMatches: 0,
        adjacentMatches: 0,
        allocated: 0,
        removed: 0,
      };
      state.parentToken = previous.token;
      state.delta = Object.freeze(state.delta ?? { from: state.changedOrdinal, removed: 1, inserted: 1 });
      const snapshot = makeSnapshot(this.document, source, state, null, counters);
      this.current = snapshot;
      return { snapshot, counters };
    }
    counters.identityUnitsVisited += state.blocks.length;
    const identity = reconcileBlocks(
      previous?.identities,
      state.blocks.map((block) => ({
        text: block.text,
        kind: block.kind,
        start: block.position.start.offset,
        end: block.position.end.offset,
      })),
      {
        document: this.document,
        // Proven single-unit replacements preserve occurrences without
        // serializing every unchanged block into content-match keys.
        edits:
          edits ??
          (local
            ? [{ start: change.start, end: change.oldEnd, text: source.slice(change.start, change.newEnd) }]
            : undefined),
      },
    );
    counters.identity = identity.counters;
    const snapshot = makeSnapshot(this.document, source, state, identity.state, counters);
    this.current = snapshot;
    return { snapshot, counters };
  }
}
