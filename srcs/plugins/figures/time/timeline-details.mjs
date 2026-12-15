/** Preserve authored preorder without consuming the JavaScript call stack.
 * Only the current ancestor path is additional traversal state; the returned
 * domain tree still belongs to the caller. */
export function mapTimelineDetails(nodes, create) {
  const result = [],
    pending = [{ nodes, result, index: 0 }];
  while (pending.length) {
    const current = pending.at(-1);
    if (current.index === current.nodes.length) {
      pending.pop();
      continue;
    }
    const source = current.nodes[current.index++],
      target = create(source);
    current.result.push(target);
    if (source.children.length) pending.push({ nodes: source.children, result: target.children, index: 0 });
  }
  return result;
}
