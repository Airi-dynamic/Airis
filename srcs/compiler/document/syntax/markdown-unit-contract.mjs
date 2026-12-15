/** Closed Markdown containers use the same directory/region protocol as DSL
 * units. Raw HTML, nested code and images retain their existing larger boundary
 * until their external dependencies have an explicit contribution. Tables keep
 * the HTML5 repair boundary: whitespace can be foster-parented out of a table. */
export const markdownUnitKinds = Object.freeze(["paragraph", "list", "blockquote"]);
const allowed = new Set([
  ...markdownUnitKinds,
  "listItem",
  "tableRow",
  "tableCell",
  "text",
  "inlineCode",
  "emphasis",
  "strong",
  "delete",
  "link",
  "linkReference",
  "break",
]);
export function markdownUnitDependencies(node, definitions) {
  if (!markdownUnitKinds.includes(node.type)) return null;
  const dependencies = [],
    pending = [node];
  while (pending.length) {
    const child = pending.pop();
    if (!allowed.has(child.type)) return null;
    if (child.type === "linkReference")
      dependencies.push([child.identifier, definitions.get(child.identifier) ?? null]);
    if (child.children) pending.push(...child.children);
  }
  return dependencies;
}
