/** Preserve fenced-code info-string metadata across mdast -> hast. */
export default function remarkCodeMetadata() {
  return (tree) => {
    const pending = [tree];
    while (pending.length) {
      const node = pending.pop();
      if (node.type === "code") {
        node.data ??= {};
        node.data.hProperties ??= {};
        if (node.meta) node.data.hProperties.dataCodeMeta = node.meta;
      }
      pending.push(...(node.children ?? []));
    }
  };
}
