/** Compiler-owned generated trees. Serialization does not carry this authority. */
const generated = new WeakSet();
/** Lowerers own inline interpretation as well as the generated structure.
 * Ownership is process-local and never restored from serialized flags. */
export function markGeneratedWebUnit(node) {
  generated.add(node);
  return node;
}
export function isGeneratedWebUnit(node) {
  return generated.has(node);
}
const phrasing = new Set([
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
  "button",
  "output",
  "img",
]);
const flow = new Set([
  "p",
  "div",
  "article",
  "section",
  "figure",
  "figcaption",
  "details",
  "summary",
  "ul",
  "ol",
  "li",
]);
const svg = new Set(["svg", "path", "circle", "line", "polygon", "defs", "marker", "g"]);
/** Restrict bypass to closed, canonical flow content. Unknown/new constructs
 * conservatively retain HTML5 normalization until their boundary is proven. */
export function reusableGeneratedWebChildren(node) {
  if (!generated.has(node) || node.type !== "element" || !["div", "figure", "section"].includes(node.tagName))
    return 0;
  let count = 0;
  const visit = (current, parent = null, inline = false, inLink = false, inButton = false, inSvg = false) => {
    count++;
    if (current.data?.localWebReferences) return false;
    if (current.type === "text") return typeof current.value === "string" && !/[\0\r]/u.test(current.value);
    if (current.type !== "element") return false;
    const tag = current.tagName;
    for (const value of Object.values(current.properties ?? {})) {
      const values = Array.isArray(value) ? value : [value];
      if (
        values.some(
          (part) =>
            !["string", "boolean", "number"].includes(typeof part) ||
            (typeof part === "number" && !Number.isFinite(part)) ||
            (typeof part === "string" && /[\0\r]/u.test(part)),
        )
      )
        return false;
    }
    if (tag === "script") {
      const properties = current.properties ?? {};
      if (
        !["div", "figure"].includes(parent) ||
        inline ||
        inSvg ||
        properties.type !== "application/json" ||
        Object.keys(properties).some((key) => !["type", "className", "dataSearchIgnore"].includes(key)) ||
        current.children?.length !== 1 ||
        current.children[0].type !== "text"
      )
        return false;
      const json = current.children[0].value;
      if (typeof json !== "string" || /[<\0\r]/u.test(json)) return false;
      try {
        JSON.parse(json);
      } catch {
        return false;
      }
      count++;
      return true;
    }
    if (!phrasing.has(tag) && !flow.has(tag) && !svg.has(tag)) return false;
    if (inline && flow.has(tag)) return false;
    if ((tag === "a" && inLink) || (tag === "button" && inButton)) return false;
    if ((tag === "li" && !["ul", "ol"].includes(parent)) || (tag === "summary" && parent !== "details"))
      return false;
    if (["ul", "ol"].includes(parent) && tag !== "li") return false;
    if ((svg.has(tag) && tag !== "svg" && !inSvg) || (inSvg && !svg.has(tag))) return false;
    if (["br", "wbr", "img", "path", "circle", "line", "polygon"].includes(tag) && current.children?.length)
      return false;
    return (current.children ?? []).every((child) =>
      visit(
        child,
        tag,
        inline || phrasing.has(tag) || tag === "p",
        inLink || tag === "a",
        inButton || tag === "button",
        inSvg || tag === "svg",
      ),
    );
  };
  return visit(node) ? count : 0;
}
