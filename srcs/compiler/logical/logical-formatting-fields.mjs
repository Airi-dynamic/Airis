import {
  nativeFormattingTextRoot,
  nativeInlineFormattingRoot,
} from "../../src/shared/logical/logical-structure-policy.mjs";
import { serializeOuter } from "parse5";
import { searchOwnerInsertionId } from "../../src/shared/search/search-owner-id.mjs";
import { logicalNativeTextPolicy } from "../../src/shared/logical/logical-text-policy.mjs";
import { captureReadingLayout } from "../../render/reader/reading-presentation.mjs";

export const logicalSourceChildren = (node) =>
  (node.tagName === "template" ? node.content?.childNodes : node.childNodes) ?? [];

/** Small formatting fields already have an exact native recipe. Keep the
 * field's logical identity and all owner aliases, rather than describing every
 * syntax span and Text as a separately fetched native element. A larger field
 * keeps its ordinary range tree; this is a representation choice, not a limit.
 * Do not hide active component descendants inside a text-only recipe. */
export const literalFormattingTags = new Set([
  "div",
  "p",
  "pre",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "span",
  "code",
  "strong",
  "em",
  "s",
  "a",
  "br",
  "wbr",
  "i",
  "b",
  "small",
  "mark",
  "sub",
  "sup",
  "kbd",
  "samp",
  "var",
  "q",
  "abbr",
  "cite",
  "del",
  "ins",
  "u",
  "svg",
  "g",
  "path",
  "rect",
  "line",
  "polyline",
  "polygon",
  "circle",
  "ellipse",
  "title",
  "desc",
]);
const staticSvgTags = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "line",
  "polyline",
  "polygon",
  "circle",
  "ellipse",
  "title",
  "desc",
]);
export function logicalLiteralFormattingRoot(source) {
  if (
    nativeInlineFormattingRoot(
      source.tagName,
      (name) => source.attrs?.find((row) => row.name === name)?.value,
    )
  )
    return true;
  if (["p", "pre", "h1", "h2", "h3", "h4", "h5", "h6"].includes(source.tagName)) return true;
  const classes = (source.attrs?.find((row) => row.name === "class")?.value ?? "").split(/\s+/u);
  return (
    (source.tagName === "span" &&
      classes.some((name) => ["reader-list-line", "section-topic", "section-metadata"].includes(name))) ||
    (source.tagName === "div" && classes.includes("section-summary"))
  );
}
export function nativeFormattingTextUnits(source, structure, budget, literal = false) {
  if (
    literal
      ? !logicalLiteralFormattingRoot(source)
      : !nativeFormattingTextRoot(
          source.tagName,
          (name) => source.attrs?.find((row) => row.name === name)?.value,
          structure,
        )
  )
    return null;
  const location = source.sourceCodeLocation;
  if (!location || location.endOffset - location.startOffset > budget) return null;
  let units = 0;
  const pending = [{ node: source, ignored: false, svg: false }];
  while (pending.length) {
    const { node, ignored, svg } = pending.pop();
    if (
      node.compiledPruned ||
      (literal &&
        node.attrs?.some((row) =>
          ["data-code-artifact", "data-search-window", "data-shard"].includes(row.name),
        )) ||
      ["details", "summary", "button", "input", "select", "textarea"].includes(node.tagName) ||
      node.attrs?.some(
        (row) =>
          [
            "hidden",
            "data-search-folded",
            "data-section-body",
            "data-context-body",
            "data-reader-section",
            "data-native-structure",
            "data-diagram",
            "data-chain",
            "data-figure",
            "data-gantt",
            "data-review-diff",
            "data-context-collapse",
            "data-context-stage",
            "data-dsl-detail-owner",
            "data-dsl-detail-trigger",
            "tabindex",
            "contenteditable",
            "aria-controls",
          ].includes(row.name) ||
          (row.name.startsWith("data-dg-") && (node !== source || structure !== "diagram")) ||
          (row.name === "role" && ["button", "checkbox", "switch", "textbox"].includes(row.value)),
      ) ||
      ((svg || node.tagName === "svg") && node.tagName && !staticSvgTags.has(node.tagName))
    )
      return null;
    if (literal && node.tagName && !literalFormattingTags.has(node.tagName)) return null;
    if (node.nodeName === "#text") {
      if (!ignored) units += node.value.length;
      continue;
    }
    if (node.nodeName === "#comment") continue;
    const policy = logicalNativeTextPolicy(
      node.tagName,
      (name) => node.attrs?.find((row) => row.name === name)?.value,
      node.attrs?.map((row) => row.name),
      structure,
    );
    if (policy === "component") return null;
    for (const child of logicalSourceChildren(node))
      pending.push({
        node: child,
        ignored: ignored || policy === "ignore",
        svg: svg || node.tagName === "svg",
      });
  }
  return units;
}

export function inlineRecipe(source, edits) {
  const aliases = [];
  const clone = (node) => {
    aliases.push(...(node.compiledFormattingOwnerIds ?? []));
    const attributes = node.tagName ? logicalSourceAttributes(node, edits) : undefined,
      id = attributes?.find((row) => row.name === "id")?.value;
    if (id) aliases.push(id);
    return {
      nodeName: node.nodeName,
      ...(node.tagName
        ? {
            tagName: node.tagName,
            namespaceURI: node.namespaceURI,
            attrs: attributes,
          }
        : {}),
      ...(node.value !== undefined ? { value: node.value } : {}),
      ...(node.data !== undefined ? { data: node.data } : {}),
      childNodes: [],
    };
  };
  const root = clone(source),
    pending = [{ source, target: root }];
  while (pending.length) {
    const { source, target } = pending.pop();
    for (const child of logicalSourceChildren(source)) {
      const targetChild = clone(child);
      // Parsing <pre> consumes one immediately following LF. The accepted
      // tree has already consumed the author's escape LF; restore it in the
      // recipe so a later native parse retains the actual first text node.
      if (
        target.tagName === "pre" &&
        target.childNodes.length === 0 &&
        targetChild.nodeName === "#text" &&
        targetChild.value.startsWith("\n")
      )
        targetChild.value = "\n" + targetChild.value;
      target.childNodes.push(targetChild);
      pending.push({ source: child, target: targetChild });
    }
  }
  return { markup: serializeOuter(root), aliases: [...new Set(aliases)] };
}

/** Prose and static code are native reading blocks, not a directory of token
 * spans. Keep their exact HTML inside the existing 128 KiB delivery boundary;
 * labels retain their smaller field budget. Active controls and actual source
 * artifacts keep their ordinary range tree and independently prepared state. */
export async function logicalLiteralFormattingView(
  source,
  edits,
  structure,
  signal,
  budget = ["p", "pre", "code"].includes(source.tagName) ? 131072 : 4096,
) {
  if (
    !logicalLiteralFormattingRoot(source) ||
    !source.sourceCodeLocation ||
    source.sourceCodeLocation.endOffset - source.sourceCodeLocation.startOffset > budget
  )
    return null;
  // Source composition streams children from its disk spool. Materialize only
  // this proven short field, with a second budget for placed IDs/attributes;
  // rejected candidates retain their ordinary streaming child traversal.
  const rejected = {},
    maxBytes = budget * 8;
  let bytes = 0;
  const capture = async (node) => {
    signal?.throwIfAborted();
    if (node.tagName && !literalFormattingTags.has(node.tagName)) throw rejected;
    const copy = {
      nodeName: node.nodeName,
      ...(node.tagName ? { tagName: node.tagName, namespaceURI: node.namespaceURI, attrs: node.attrs } : {}),
      ...(node.value !== undefined ? { value: node.value } : {}),
      ...(node.data !== undefined ? { data: node.data } : {}),
      sourceCodeLocation: node.sourceCodeLocation,
      ...(node.compiledFormattingOwnerIds
        ? { compiledFormattingOwnerIds: node.compiledFormattingOwnerIds }
        : {}),
      childNodes: [],
    };
    bytes += 64 + Buffer.byteLength(JSON.stringify([node.tagName, node.attrs, node.value, node.data]));
    if (bytes > maxBytes) throw rejected;
    for await (const child of logicalSourceChildren(node)) copy.childNodes.push(await capture(child));
    return copy;
  };
  let captured;
  try {
    captured = await capture(source);
  } catch (error) {
    if (error === rejected) return null;
    throw error;
  }
  const units = nativeFormattingTextUnits(captured, structure, budget, true);
  if (units === null) return null;
  const recipe = inlineRecipe(captured, edits);
  if (["p", "pre", "code"].includes(source.tagName) && Buffer.byteLength(recipe.markup) > budget) return null;
  const layout = captureReadingLayout(captured);
  return {
    root: {
      logicalKind: "markup",
      nodeName: source.nodeName,
      tagName: source.tagName,
      attrs: logicalSourceAttributes(source, edits),
      from: 0,
      to: recipe.markup.length,
      logicalTextUnits: layout.units,
      logicalTextBreaks: layout.breaks,
    },
    *children() {},
    *fragments() {
      yield recipe.markup;
    },
    *aliases() {
      yield* recipe.aliases;
    },
  };
}

/** Generated symbol metadata still renders its exact HTML and delegated
 * controls. Its spans are formatting, not independent reading owners. The
 * existing text-field codec ranges a larger field without token identities. */
export function logicalSectionMetadataView(source, structure, signal) {
  const classes = (source.attrs?.find((row) => row.name === "class")?.value ?? "").split(/\s+/u),
    location = source.sourceCodeLocation;
  if (source.tagName !== "span" || !classes.includes("section-metadata") || !location) return null;
  return logicalLiteralFormattingView(
    source,
    [],
    structure,
    signal,
    Math.max(4096, location.endOffset - location.startOffset),
  );
}

/** Apply the insertions from the accepted native placement at this exact tag.
 * No spelling resembling a generated owner is rebound by this projection. */
export function logicalSourceAttributes(source, edits) {
  const at = source.sourceCodeLocation?.startTag?.endOffset - 1;
  let low = 0,
    high = edits.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (edits[mid].at < at) low = mid + 1;
    else high = mid;
  }
  const addition = edits[low]?.at === at ? edits[low].text : "",
    id = searchOwnerInsertionId(addition);
  return [
    ...(source.attrs ?? []),
    ...(addition.includes(" data-search-owner") ? [{ name: "data-search-owner", value: "" }] : []),
    ...(id ? [{ name: "id", value: id }] : []),
  ];
}
