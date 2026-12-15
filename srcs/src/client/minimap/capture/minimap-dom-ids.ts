/** A mirror owns a private reference namespace, including restored cached DOM.
 * Rewriting attributes alone misses SVG paint servers declared in style blocks. */
import { namespaceMirrorStyle } from "./minimap-css";
let serial = 0;
export function namespaceMirror(root: ParentNode, canonical = false): void {
  const ids = new Map<string, string>(),
    prefix = canonical ? "minimap-prepared-" : `minimap-${++serial}-`;
  const nodes = [...root.querySelectorAll<Element>("*")];
  if (root instanceof Element) nodes.unshift(root);
  for (const node of nodes)
    if (node.id) {
      if (!canonical && !node.hasAttribute("data-minimap-origin-id"))
        node.setAttribute("data-minimap-origin-id", node.id);
      const next = prefix + (canonical ? ids.size : (node.getAttribute("data-minimap-origin-id") ?? node.id));
      ids.set(node.id, next);
      node.id = next;
    }
  const url = (value: string) =>
    value.replace(/url\(\s*(["']?)#([^\s)'" ]+)\1\s*\)/gu, (all, quote, id) =>
      ids.has(id) ? `url(${quote}#${ids.get(id)}${quote})` : all,
    );
  const references = new Set([
    "for",
    "aria-controls",
    "aria-labelledby",
    "aria-describedby",
    "aria-owns",
    "aria-activedescendant",
    "headers",
  ]);
  for (const node of nodes) {
    for (const attr of [...node.attributes]) {
      let value = url(attr.value);
      if (
        (attr.name === "href" || attr.name === "xlink:href") &&
        value.startsWith("#") &&
        ids.has(value.slice(1))
      )
        value = "#" + ids.get(value.slice(1));
      else if (references.has(attr.name))
        value = value
          .split(/\s+/u)
          .map((id) => ids.get(id) ?? id)
          .join(" ");
      else if (attr.name === "begin" || attr.name === "end")
        value = value.replace(/(^|;)\s*([^.;]+)\./gu, (all, start, id) =>
          ids.has(id) ? start + ids.get(id) + "." : all,
        );
      if (value !== attr.value) node.setAttribute(attr.name, value);
    }
    if (node.localName === "style") {
      node.textContent = namespaceMirrorStyle(url(node.textContent ?? ""), ids);
    }
  }
}
