/** Sticky offsets move pixels without advancing the surrounding flow. Sample
 * the private native tree with only those offsets released, then restore its
 * real presentation before any asynchronous work or paint inspection. */
export function measureNativeFlow<T>(root: HTMLElement, nodes: Iterable<HTMLElement>, read: () => T): T {
  const visited = new Set<HTMLElement>(),
    selectors: string[] = [];
  for (const node of nodes)
    for (let ancestor: HTMLElement | null = node; ancestor; ancestor = ancestor.parentElement) {
      if (visited.has(ancestor)) break;
      visited.add(ancestor);
      if (getComputedStyle(ancestor).position === "sticky") {
        // The prepared root is the only article in this shadow tree. A native
        // wrapper need not invent a logical identity merely to be measured.
        const path: string[] = [];
        for (let element: Element = ancestor; element !== root; element = element.parentElement!)
          path.unshift(`:nth-child(${[...element.parentElement!.children].indexOf(element) + 1})`);
        selectors.push(
          `[data-logical-node="${CSS.escape(root.dataset.logicalNode!)}"]` +
            (path.length ? " > " + path.join(" > ") : ""),
        );
      }
      if (ancestor === root) break;
    }
  if (!selectors.length) return read();
  const owner = root.getRootNode() as ShadowRoot,
    previous = [...owner.adoptedStyleSheets],
    sheet = new CSSStyleSheet();
  sheet.replaceSync(
    selectors.join(",") + "{inset-block-start:auto!important;inset-block-end:auto!important}",
  );
  owner.adoptedStyleSheets = [...previous, sheet];
  try {
    return read();
  } finally {
    owner.adoptedStyleSheets = previous;
  }
}
