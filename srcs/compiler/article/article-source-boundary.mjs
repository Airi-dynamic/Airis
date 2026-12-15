const flow = new Set([
  "article",
  "section",
  "div",
  "main",
  "aside",
  "nav",
  "header",
  "footer",
  // Native fences may retain their original Markdown quote container.
  "blockquote",
  "details",
  "figure",
  "figcaption",
  "li",
  "dd",
  "dt",
  "ul",
  "ol",
  "dl",
]);
const voids = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const attr = (node, name) => node.attrs?.find((field) => field.name === name)?.value;

export function articleUnitLocationValid(node, row, tree) {
  const loc = node.sourceCodeLocation;
  if (!row || loc?.startOffset !== row.from || loc?.endOffset !== row.to) return false;
  for (let parent = node.parentNode; parent && parent !== tree; parent = parent.parentNode)
    if (!flow.has(parent.tagName) || /\b(?:custom-block|source-context)\b/u.test(attr(parent, "class") ?? ""))
      return false;
  return true;
}
export const articleLiteralBoundaryValid = (node) =>
  !node.tagName ||
  Boolean(node.sourceCodeLocation?.startTag && (voids.has(node.tagName) || node.sourceCodeLocation.endTag));
