import { htmlSearchAdapter } from "./search-html-adapter.mjs";

/** Execution strategy for the build-only DOM locator pass. Both paths address
 * the original parse5 childNodes, including non-searchable siblings. */
export function htmlSearchLocators(mode = "lazy") {
  if (mode !== "lazy" && mode !== "eager") throw Error("unknown HTML search locator strategy: " + mode);
  const indices = new WeakMap();
  const indexedParents = new WeakSet();
  const children = (node) => {
    const children = node.childNodes ?? [];
    for (let i = 0; i < children.length; i++) indices.set(children[i], i);
    return children;
  };
  const adapter = mode === "eager" ? { ...htmlSearchAdapter, children } : htmlSearchAdapter;
  const pathOf = (node, owner) => {
    const parts = [];
    while (node !== owner) {
      const parent = node.parentNode;
      if (!parent) throw Error("search locator owner is not an ancestor");
      const siblings = parent.childNodes;
      let index;
      if (mode === "lazy" && siblings.length <= 64) index = siblings.indexOf(node);
      else {
        if (mode === "lazy" && !indexedParents.has(parent)) {
          children(parent);
          indexedParents.add(parent);
        }
        index = indices.get(node);
      }
      if (!Number.isInteger(index) || index < 0) throw Error("search locator node is absent from its parent");
      parts.push(index);
      node = parent;
    }
    return parts.reverse();
  };
  return { adapter, pathOf };
}
