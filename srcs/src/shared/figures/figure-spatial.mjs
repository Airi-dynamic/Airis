const area = (box) => box.width * box.height;
const union = (a, b) => {
  const x = Math.min(a.x, b.x),
    y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
};
const touches = (a, b, gap) =>
  a.x <= b.x + b.width + gap &&
  a.x + a.width + gap >= b.x &&
  a.y <= b.y + b.height + gap &&
  a.y + a.height + gap >= b.y;
const bounds = (entries) => {
  let box = entries[0].box;
  for (let index = 1; index < entries.length; index++) box = union(box, entries[index].box);
  return box;
};

/** Balanced rectangle directory. Long edges occupy one record rather than
 * every crossed grid cell. Queries retain touching, zero-width segments;
 * renderers perform their existing exact shape/segment test on candidates. */
export class FigureSpatialIndex {
  #root = { leaf: true, entries: [], box: null };
  constructor(fanout = 16) {
    this.fanout = fanout;
  }
  get bounds() {
    return this.#root.box;
  }
  insert(box, value) {
    const path = [],
      entry = { box: { x: box.x, y: box.y, width: box.width, height: box.height }, value };
    let node = this.#root;
    while (!node.leaf) {
      path.push(node);
      let next = node.entries[0],
        growth = Infinity,
        size = Infinity;
      for (const candidate of node.entries) {
        const before = area(candidate.box),
          delta = area(union(candidate.box, box)) - before;
        if (delta < growth || (delta === growth && before < size)) {
          next = candidate;
          growth = delta;
          size = before;
        }
      }
      node = next;
    }
    node.entries.push(entry);
    for (;;) {
      node.box = bounds(node.entries);
      let sibling;
      if (node.entries.length > this.fanout) {
        const axis = node.box.width >= node.box.height ? "x" : "y";
        const dimension = axis === "x" ? "width" : "height";
        node.entries.sort((a, b) => a.box[axis] + a.box[dimension] / 2 - b.box[axis] - b.box[dimension] / 2);
        const entries = node.entries.splice(Math.ceil(node.entries.length / 2));
        sibling = { leaf: node.leaf, entries, box: bounds(entries) };
        node.box = bounds(node.entries);
      }
      const parent = path.pop();
      if (!parent) {
        if (sibling)
          this.#root = { leaf: false, entries: [node, sibling], box: union(node.box, sibling.box) };
        return;
      }
      if (sibling) parent.entries.push(sibling);
      node = parent;
    }
  }
  *query(box, gap = 0) {
    if (!this.#root.box || !touches(this.#root.box, box, gap)) return;
    const stack = [{ node: this.#root, at: 0 }];
    while (stack.length) {
      const current = stack.at(-1),
        entry = current.node.entries[current.at++];
      if (!entry) {
        stack.pop();
        continue;
      }
      if (!touches(entry.box, box, gap)) continue;
      if (current.node.leaf) yield entry.value;
      else stack.push({ node: entry, at: 0 });
    }
  }

  /** Seal the same balanced directory into caller-owned immutable pages.
   * Completed subtrees release their resident entries during the traversal;
   * the returned root retains only one page reference and its exact bounds. */
  async drain(write) {
    const visit = async (node) => {
      const rows = [];
      for (const entry of node.entries)
        rows.push(node.leaf ? { box: entry.box, value: entry.value } : await visit(entry));
      const reference = await write(rows, node.leaf);
      node.entries.length = 0;
      return { box: node.box, reference };
    };
    const root = await visit(this.#root);
    this.#root = { leaf: true, entries: [], box: null };
    return root;
  }
}
