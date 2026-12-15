/** Preserve exact line identity through later folding/sharding without DOM-wide lookup on click. */
export function rehypeSymbols() {
  return (tree) => {
    const stack = [[tree, null]];
    while (stack.length) {
      const [node, parent] = stack.pop();
      const context =
        (node.properties?.dataSymbolsMap ?? node.properties?.["data-symbols-map"]) ? { next: 0 } : parent;
      const classes = node.properties?.className ?? node.properties?.class ?? [];
      if (
        context &&
        node.type === "element" &&
        (Array.isArray(classes) ? classes : String(classes).split(/\s+/u)).includes("line")
      )
        node.properties.dataSymbolLine = context.next++;
      for (const child of [...(node.children ?? [])].reverse()) stack.push([child, context]);
    }
  };
}
