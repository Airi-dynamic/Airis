import { unitOrderAt as at } from "./unit-order.mjs";
import { markdownUnitKinds } from "../../document/syntax/markdown-unit-contract.mjs";
import { captureDocumentPlan } from "../../kernel/document-runtime.mjs";
import { compilationGroups } from "../../document/document-plan.mjs";

const closed = (row) =>
  row &&
  ["code", ...markdownUnitKinds].includes(row.syntaxKind) &&
  !(row.syntaxKind === "code" && ["section", "explain", "inline-app"].includes(row.lang));
/** Enlarge an edit to whole semantic groups and one existing delivery anchor.
 * The anchor locates insertion relative to section shells without decoding them.
 * A heading/definition/opaque boundary is not silently treated as plain flow. */
export function structuralUnitScope(request, options) {
  const { delta, base, index } = request;
  if (!delta || !base || (!delta.removed && !delta.inserted) || (options.symbols && !base.symbolOwnership))
    return null;
  let from = delta.from,
    oldTo = from + delta.removed;
  if (!delta.removed || !delta.inserted) {
    const before = at(base.units, from - 1),
      after = at(base.units, oldTo);
    if (closed(before)) from--;
    else if (closed(after)) oldTo++;
    else return null;
  }
  const first = at(base.units, from),
    last = at(base.units, oldTo - 1);
  if (!first || !last || !Number.isSafeInteger(first.groupFrom) || !Number.isSafeInteger(last.groupTo))
    return null;
  from = first.groupFrom;
  oldTo = last.groupTo;
  const shift = delta.inserted - delta.removed,
    to = oldTo + shift;
  if (to <= from) return null;
  const members = [],
    oldRows = [];
  for (let ordinal = from; ordinal < oldTo; ordinal++) {
    const value = at(base.units, ordinal);
    if (!closed(value)) return null;
    oldRows.push(value);
    if (value.entry || value.allocations) {
      if (!Number.isSafeInteger(value.partIndex)) return null;
      members.push({ ordinal, value });
    }
  }
  if (!members.length) return null;
  const section = oldRows[0].publicUnit?.section;
  if (section === undefined || oldRows.some((row) => row.publicUnit?.section !== section)) return null;
  const rows = [...index.entries(from, to)];
  if (rows.some((row) => !closed({ syntaxKind: row.block.kind, lang: row.block.stored.node.lang })))
    return null;
  const whole = base.result.documentPlan;
  const units = rows.map(({ block, identity }) => ({
    occurrence: whole.document + "#unit-" + identity,
    kind: block.kind === "code" ? "code:" + (block.stored.node.lang ?? "") : block.kind,
    start: block.position.start.offset,
    end: block.position.end.offset,
    section,
  }));
  const groups = compilationGroups(
    units,
    rows.map((row) => row.block.stored.node),
  );
  // A Context's following excerpt must be inside the same selected container.
  const contexts = new Set(
    units.filter((unit) => unit.kind === "code:context").map((unit) => unit.occurrence),
  );
  if (groups.some((group) => group.kind !== "context-source" && contexts.has(group.occurrences[0])))
    return null;
  const plan = captureDocumentPlan({
    version: whole.version,
    document: whole.document,
    title: whole.title,
    sections: whole.sections,
    units,
    compilationUnits: groups,
  });
  const counts = new Map();
  for (const { value } of members)
    for (const allocation of value.allocations ?? value.entry.allocations)
      if (!counts.has(allocation.namespace)) counts.set(allocation.namespace, allocation.sequence - 1);
  const references = new Set(),
    stack = rows.map((row) => row.block.stored.node);
  while (stack.length) {
    const node = stack.pop();
    if (node.type === "linkReference" || node.type === "imageReference") references.add(node.identifier);
    if (node.children) stack.push(...node.children);
  }
  const definitions = [];
  for (const identifier of references) {
    const ordinal = base.definitions.get(identifier);
    if (ordinal !== undefined) definitions.push(ordinal >= oldTo ? ordinal + shift : ordinal);
  }
  return {
    structural: true,
    from,
    to,
    oldFrom: from,
    oldTo,
    changed: delta.from,
    plan,
    counts,
    definitions,
    members,
    expected: members.map(({ value }) => value.allocations ?? value.entry.allocations),
    request,
  };
}
