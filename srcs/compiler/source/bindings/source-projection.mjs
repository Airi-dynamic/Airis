import { immutableSyntaxOrigin, rememberSyntaxView } from "../../document/syntax/syntax-observation.mjs";
import { absolutePoint, relativePoint } from "./source-position.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
const sourceProjections = new WeakMap(),
  sourceViews = new WeakMap();
export const registerSourceProjection = (plan, changes) => sourceProjections.set(plan, { changes });

export function* sourceBlockChunks(md, changes) {
  const patches = changes.map(({ node, value }) => {
    const start = md.indexOf("\n", node.position.start.offset) + 1;
    const end = md.lastIndexOf("\n", node.position.end.offset - 1);
    const newline = md.slice(start - 2, start) === "\r\n" ? "\r\n" : "\n";
    return { start, end: end + 1, value, newline };
  });
  let cursor = 0;
  for (const patch of patches.sort((a, b) => a.start - b.start)) {
    if (patch.start < cursor) throw Error("overlapping source metadata blocks");
    yield md.slice(cursor, patch.start);
    yield patch.value.replace(/\r?\n/gu, patch.newline) + patch.newline;
    cursor = patch.end;
  }
  yield md.slice(cursor);
}
/** Own source analysis before later remark passes mutate their author views. */
export function captureSourceProjection(plan) {
  const state = sourceProjections.get(plan);
  if (!state) return null;
  const nodes = new WeakMap();
  const own = (node) => {
    if (!node) return null;
    if (nodes.has(node)) return nodes.get(node);
    const origin = immutableSyntaxOrigin(node),
      copy = { ...(origin ?? node), position: immutable(structuredClone(node.position)) };
    if (origin) rememberSyntaxView(copy, origin);
    const result = immutable(copy);
    nodes.set(node, result);
    return result;
  };
  const owned = {
    source: plan.source,
    units: immutable(
      plan.units.map(({ node, excerpt, ...rest }) => ({
        ...structuredClone(rest),
        node: own(node),
        excerpt: own(excerpt),
      })),
    ),
    bindings: new Map(
      [...plan.bindings].map(([offset, value]) => [offset, immutable(structuredClone(value))]),
    ),
    used: immutable([...plan.used]),
    diagnostics: immutable(structuredClone(plan.diagnostics)),
  };
  sourceProjections.set(owned, {
    changes: state.changes.map((change) => ({ ...change, node: own(change.node) })),
  });
  return owned;
}
function sourceOwner(index, offset) {
  const found = index.containing(offset);
  if (!found) return null;
  const next = index.at(found.ordinal + 1);
  return next?.block.position.start.offset === offset ? { ...next, ordinal: found.ordinal + 1 } : found;
}
export function relocateSourceProjection(origin, source, previous, index, onWork, owners) {
  const state = sourceProjections.get(origin);
  if (!state) throw Error("source projection is not owned");
  const moved = new WeakMap();
  const locate = (node) => {
    if (!node) return null;
    if (moved.has(node)) return moved.get(node);
    const old = sourceOwner(previous, node.position.start.offset),
      current = old && index.at(owners ? owners.forward(old.ordinal) : old.ordinal);
    if (!current) throw Error("source projection lost its author occurrence");
    const map = (point) =>
      absolutePoint(relativePoint(point, old.block.position.start), current.block.position.start);
    const copy = {
      ...node,
      position: immutable({ start: map(node.position.start), end: map(node.position.end) }),
    };
    const payload = immutableSyntaxOrigin(node);
    if (payload) rememberSyntaxView(copy, payload);
    const result = immutable(copy);
    moved.set(node, result);
    return result;
  };
  let units, bindings, expanded;
  const plan = {
    source,
    used: origin.used,
    diagnostics: origin.diagnostics,
    get units() {
      if (!units) {
        units = immutable(
          origin.units.map((unit) => ({ ...unit, node: locate(unit.node), excerpt: locate(unit.excerpt) })),
        );
        onWork?.({ sourceProjectionCompatibilityRows: units.length });
      }
      return units;
    },
    get bindings() {
      if (!bindings)
        bindings = new Map(
          [...origin.bindings].map(([offset, value]) => {
            const old = sourceOwner(previous, offset),
              current = old && index.at(owners ? owners.forward(old.ordinal) : old.ordinal);
            if (!current) throw Error("source binding lost its author occurrence");
            return [current.block.position.start.offset + offset - old.block.position.start.offset, value];
          }),
        );
      return bindings;
    },
    sourceChunks() {
      return sourceBlockChunks(
        source,
        state.changes.map((change) => ({ ...change, node: locate(change.node) })),
      );
    },
    expandedMarkdown() {
      return (expanded ??= [...this.sourceChunks()].join(""));
    },
  };
  sourceViews.set(plan, { origin, previous, index, owners });
  return plan;
}
export function sourceBindingAt(plan, offset) {
  const view = sourceViews.get(plan);
  if (!view) return plan?.bindings.get(offset);
  const row = sourceOwner(view.index, offset);
  const ordinal = row && (view.owners ? view.owners.reverse(row.ordinal) : row.ordinal);
  const old = Number.isSafeInteger(ordinal) && view.previous.at(ordinal);
  if (!old) return undefined;
  return view.origin.bindings.get(old.block.position.start.offset + offset - row.block.position.start.offset);
}
export function hasSourceBindings(plan) {
  const view = sourceViews.get(plan);
  return Boolean(view ? view.origin.bindings.size : plan?.bindings.size);
}
