/** Compact source facts contain no author offsets, syntax nodes or old outlines. */
import { applyContextSourceBinding } from "./context-source-binding.mjs";
import { sourceBlockChunks } from "./source-projection.mjs";
import { absolutePoint } from "./source-position.mjs";

const fields = (value, names) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((name) => names.includes(name));
const strings = (value, names) => names.every((name) => typeof value[name] === "string");
function bindingFact(value) {
  if (
    !fields(value, ["header", "cards", "unverified", "unverifiedReferences"]) ||
    !Array.isArray(value.cards) ||
    (value.unverified !== undefined && typeof value.unverified !== "boolean") ||
    (value.unverifiedReferences !== undefined &&
      (!Array.isArray(value.unverifiedReferences) ||
        !value.unverifiedReferences.every((item) => typeof item === "string")))
  )
    return false;
  const header = value.header;
  if (
    header !== null &&
    (!fields(header, ["source", "lines", "rangeHeaderIndex"]) ||
      !strings(header, ["source", "lines"]) ||
      (header.rangeHeaderIndex !== undefined &&
        (!Number.isSafeInteger(header.rangeHeaderIndex) || header.rangeHeaderIndex < 0)))
  )
    return false;
  return value.cards.every(
    (card) =>
      fields(card, ["id", "targets"]) &&
      typeof card.id === "string" &&
      Array.isArray(card.targets) &&
      card.targets.every(
        (target) =>
          fields(target, ["source", "lines", "note"]) &&
          strings(target, ["source", "lines"]) &&
          (target.note === undefined || typeof target.note === "string"),
      ),
  );
}
export function isSourceContextBindingFacts(value) {
  return (
    fields(value, ["version", "contexts"]) &&
    value.version === 1 &&
    Array.isArray(value.contexts) &&
    value.contexts.every((binding) => binding === null || bindingFact(binding))
  );
}
function contextNodes(tree) {
  const result = [];
  const visit = (node) => {
    if (node.type === "code" && node.lang === "context") result.push(node);
    else for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return result;
}
/** Called only on the complete verifier's current source plan. */
export function captureSourceContextBindingFacts(plan, tree) {
  if (!plan || !(plan.bindings instanceof Map) || !tree) return null;
  const contexts = contextNodes(tree),
    represented = new Set(contexts.map((node) => node.position.start.offset));
  if ([...plan.bindings.keys()].some((offset) => !represented.has(offset))) return null;
  const result = {
    version: 1,
    contexts: contexts.map((node) => plan.bindings.get(node.position.start.offset) ?? null),
  };
  return isSourceContextBindingFacts(result) ? structuredClone(result) : null;
}
/** The caller must first admit equal source requests against current evidence.
 * Only CURRENT nodes supply offsets, text and compatibility patch boundaries. */
export function restoreSourceContextBindingFacts(markdown, tree, facts) {
  if (!tree || !isSourceContextBindingFacts(facts)) return null;
  const contexts = contextNodes(tree);
  if (contexts.length !== facts.contexts.length) return null;
  const bindings = new Map(),
    changes = [];
  try {
    for (let index = 0; index < contexts.length; index++) {
      if (facts.contexts[index] === null) continue;
      const node = contexts[index],
        binding = structuredClone(facts.contexts[index]);
      const value = applyContextSourceBinding(node.value, binding);
      bindings.set(node.position.start.offset, binding);
      if (value !== node.value) changes.push({ node, value });
    }
  } catch {
    return null;
  }
  let expanded;
  return {
    source: markdown,
    bindings,
    sourceChunks() {
      return sourceBlockChunks(markdown, changes);
    },
    expandedMarkdown() {
      return (expanded ??= changes.length ? [...this.sourceChunks()].join("") : markdown);
    },
  };
}

/** A closed-scope projection consumes admitted binding facts and CURRENT raw
 * Context fences. It never supplies a partial list as complete source units.
 * An unexpected full-unit consumer returns to the ordinary complete producer. */
export function restoreClosedSourceContextProjection(
  markdown,
  positions,
  facts,
  { parse, unavailable } = {},
) {
  if (
    !isSourceContextBindingFacts(facts) ||
    !Array.isArray(positions) ||
    positions.length !== facts.contexts.length ||
    typeof parse !== "function" ||
    typeof unavailable !== "function"
  )
    return null;
  const lineStarts = [0];
  for (const match of markdown.matchAll(/\r\n?|\n/gu)) lineStarts.push(match.index + match[0].length);
  const locate = (line, column) => {
    if (
      !Number.isSafeInteger(line) ||
      line < 1 ||
      line > lineStarts.length ||
      !Number.isSafeInteger(column) ||
      column < 1
    )
      return null;
    const offset = lineStarts[line - 1] + column - 1,
      end = lineStarts[line] ?? markdown.length;
    return offset <= end && offset <= markdown.length ? offset : null;
  };
  const children = [];
  for (const pair of positions) {
    const range = pair?.[0];
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !Array.isArray(range) ||
      range.length !== 4 ||
      range[1] !== 1
    )
      return null;
    const [line, column, endLine, endColumn] = range,
      start = locate(line, column),
      end = locate(endLine, endColumn);
    if (start === null || end === null || end < start) return null;
    const text = markdown.slice(start, end),
      tree = parse(text),
      node = tree.children?.[0];
    if (
      tree.children.length !== 1 ||
      node?.type !== "code" ||
      node.lang !== "context" ||
      node.position.start.offset !== 0 ||
      node.position.end.offset !== text.length
    )
      return null;
    const origin = { line, column, offset: start };
    node.position = {
      start: absolutePoint(node.position.start, origin),
      end: absolutePoint(node.position.end, origin),
    };
    if (node.position.end.line !== endLine || node.position.end.column !== endColumn) return null;
    children.push(node);
  }
  const plan = restoreSourceContextBindingFacts(markdown, { type: "root", children }, facts);
  if (!plan) return null;
  return Object.freeze({
    ...plan,
    diagnostics: Object.freeze([]),
    get units() {
      throw unavailable();
    },
    get used() {
      throw unavailable();
    },
  });
}
