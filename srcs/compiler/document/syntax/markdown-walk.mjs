/** Visit the native syntax tree in source order, retaining only its ancestor
 * path. A wide document does not require a second pending-node array. */
export function* walkMarkdownNodes(root) {
  const path = [{ node: root, parent: null, index: 0, child: -1 }];
  while (path.length) {
    const frame = path.at(-1);
    if (frame.child === -1) {
      frame.child = 0;
      yield { node: frame.node, parent: frame.parent, index: frame.index };
    }
    const children = frame.node.children ?? [];
    if (frame.child < children.length) {
      const index = frame.child++;
      path.push({ node: children[index], parent: frame.node, index, child: -1 });
    } else path.pop();
  }
}
