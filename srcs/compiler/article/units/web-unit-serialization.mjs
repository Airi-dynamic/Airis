import { toHtml } from "hast-util-to-html";
import { prepareStructuredProse } from "../../search/projection/structured-search-adapter.mjs";

export const WEB_REGION_SLOT = "airiCompiledRegion";
export const unsafeWebParents = new Set([
  "svg",
  "math",
  "table",
  "select",
  "template",
  "script",
  "style",
  "textarea",
]);
const SLOT = WEB_REGION_SLOT,
  unsafe = unsafeWebParents;

/** Serialize canonical Web units once. Relative generated ranges belong to the
 * emitted HTML; author positions and repeated occurrence identities are retained
 * by their own models. Both persisted and invocation-local consumers use this. */
export function serializeWebUnits(skeleton, { structuredProse = false, occurrenceAt } = {}) {
  const markers = [],
    restored = [],
    sourceRoots = [],
    sourceParents = [],
    sourceCounts = new Map();
  const replace = (parent, index, node, entry) => {
    markers.push(entry);
    if (entry.prepared) restored.push({ parent, index, node });
    parent.children[index] = { type: "raw", value: entry.marker, position: node.position };
  };
  const markSources = (parent, owner) => {
    if (!parent.children?.length) return;
    const children = [];
    for (const node of parent.children) {
      const occurrence = occurrenceAt?.(node.position),
        root = occurrence !== undefined && occurrence !== owner;
      let index;
      if (root) {
        index = sourceRoots.length;
        const local = sourceCounts.get(occurrence) ?? 0;
        sourceCounts.set(occurrence, local + 1);
        sourceRoots.push(`${occurrence}:literal:${local}`);
        children.push({ type: "raw", value: `<!--airi-source-start:${index}-->` });
      }
      markSources(node, occurrence ?? owner);
      children.push(node);
      if (root) children.push({ type: "raw", value: `<!--airi-source-end:${index}-->` });
    }
    sourceParents.push({ parent, children: parent.children });
    parent.children = children;
  };
  const mark = (parent, blocked = false) => {
    for (let i = 0; i < (parent.children?.length ?? 0); i++) {
      const node = parent.children[i];
      if (node.type === SLOT) {
        const ordinal = node.ordinal ?? node.data?.ordinal;
        const marker = "<!--airi-semantic-slot:" + ordinal + "-->";
        replace(parent, i, node, { ordinal, marker });
      } else {
        const unsafeParent = blocked || unsafe.has(node.tagName);
        const prepared = structuredProse && !unsafeParent ? prepareStructuredProse(node) : null;
        if (prepared)
          replace(parent, i, node, {
            prepared,
            marker: "<!--airi-structured-prose:" + markers.length + "-->",
          });
        else mark(node, unsafeParent);
      }
    }
  };
  let serialized;
  try {
    mark(skeleton);
    if (occurrenceAt) markSources(skeleton);
    serialized = toHtml(skeleton, { allowDangerousHtml: true });
  } finally {
    for (const { parent, children } of sourceParents) parent.children = children;
    for (const { parent, index, node } of restored) parent.children[index] = node;
  }
  const parts = [];
  let cursor = 0,
    index = 0,
    emitted = 0,
    literal = { kind: "literal", text: "" };
  const scopes = [];
  let separator;
  const append = (text) => {
    const owner = scopes.at(-1) ?? separator,
      from = literal.text.length;
    literal.text += text;
    if (owner && text.length) {
      const ranges = (literal.sourceOccurrences ??= { version: 1, ranges: [] }).ranges,
        offset = emitted - owner.start,
        previous = ranges.at(-1);
      if (
        previous?.occurrence === owner.occurrence &&
        previous.to === from &&
        previous.offset + previous.to - previous.from === offset
      )
        previous.to += text.length;
      else ranges.push({ from, to: literal.text.length, occurrence: owner.occurrence, offset });
    }
    emitted += text.length;
  };
  // One ordered scan: per-marker uniqueness searches made many cheap prose
  // nodes quadratic in the serialized document size.
  for (const match of serialized.matchAll(
    /<!--airi-(semantic-slot|structured-prose|source-start|source-end):(\d+)-->/gu,
  )) {
    append(serialized.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    if (match[1] === "source-start") {
      scopes.push({ occurrence: sourceRoots[Number(match[2])], start: emitted });
      continue;
    }
    if (match[1] === "source-end") {
      const owner = scopes.pop();
      separator = { occurrence: "after:" + owner.occurrence, start: emitted };
      continue;
    }
    const expected = markers[index++];
    if (!expected || expected.marker !== match[0]) throw Error("semantic slot collision");
    const { ordinal, prepared } = expected;
    if (prepared) {
      const from = literal.text.length;
      append(prepared.html);
      (literal.structuredProse ??= []).push({ from, to: literal.text.length, prepared });
    } else {
      parts.push(literal, { kind: "slot", ordinal });
      literal = { kind: "literal", text: "" };
    }
  }
  if (index !== markers.length) throw Error("semantic slot lost");
  append(serialized.slice(cursor));
  parts.push(literal);
  return parts;
}
