/** Compare authenticated tree structure before reading values. Unchanged
 * subtrees are skipped; leaf splits/merges compare value identities, not row
 * positions. The caller still reads changed values through the checked tree. */
export async function indexTreeChangedKeys(tree, before, after) {
  const left = before ? [before] : [],
    right = after ? [after] : [],
    a = new Map(),
    b = new Map();
  const expand = async (queue, rows) => {
    const descriptor = queue.shift(),
      node = await tree.inspect({ ...descriptor, layout: tree.layout });
    if (node.kind === "branch") queue.unshift(...node.children);
    else for (const row of node.rows) rows.set(row.key, row.value);
  };
  while (left.length || right.length) {
    const x = left[0],
      y = right[0];
    if (x && y && x.ref === y.ref) {
      left.shift();
      right.shift();
      continue;
    }
    if (!y || (x && x.last < y.first)) {
      await expand(left, a);
      continue;
    }
    if (!x || y.last < x.first) {
      await expand(right, b);
      continue;
    }
    // Expand the wider interval first so a newly split ancestor can meet the
    // unchanged child descriptors of the other generation.
    if (x.first <= y.first && x.last >= y.last) await expand(left, a);
    else await expand(right, b);
  }
  return [...new Set([...a.keys(), ...b.keys()])].filter((key) => a.get(key) !== b.get(key)).sort();
}
