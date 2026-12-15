/** Decorative mirrors must never take ownership of document/search anchors.
 * Give local SVG/ARIA references a private namespace instead of deleting their
 * targets (which would break math/icons using clip paths or <use>). */
let sequence = 0;

export function clonePinnedHeader(heads: HTMLElement): HTMLElement {
  const clone = heads.cloneNode(true) as HTMLElement;
  const nodes = [clone, ...clone.querySelectorAll<HTMLElement>("*")];
  const replacements = new Map<string, string>();
  for (const node of nodes) {
    if (node.id) {
      const old = node.id;
      let id: string;
      do id = `airi-pinned-mirror-${++sequence}`;
      while (heads.ownerDocument.getElementById(id));
      node.id = id;
      replacements.set(old, id);
    }
    node.removeAttribute("data-search-owner");
    node.removeAttribute("data-search-boundary");
  }
  for (const node of nodes)
    for (const attr of Array.from(node.attributes)) {
      if (attr.name === "id") continue;
      let value = attr.value;
      if (["href", "xlink:href"].includes(attr.name) && value.startsWith("#"))
        value = replacements.has(value.slice(1)) ? `#${replacements.get(value.slice(1))}` : value;
      if (
        ["aria-labelledby", "aria-describedby", "aria-controls", "aria-owns", "for", "headers"].includes(
          attr.name,
        )
      )
        value = value
          .split(/\s+/u)
          .map((id) => replacements.get(id) ?? id)
          .join(" ");
      value = value.replace(/url\(\s*(['"]?)#([^\s)'"\\]+)\1\s*\)/gu, (original, quote, id) =>
        replacements.has(id) ? `url(${quote}#${replacements.get(id)}${quote})` : original,
      );
      if (value !== attr.value) node.setAttributeNS(attr.namespaceURI, attr.name, value);
    }
  clone.inert = true;
  clone.setAttribute("aria-hidden", "true");
  clone.setAttribute("data-search-ignore", "");
  return clone;
}
