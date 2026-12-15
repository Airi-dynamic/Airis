/** A layout pass owns these indexes only while the existing full-model
 * consumer is active. Adjacency replaces repeated all-node/all-edge scans;
 * this is not a paged model or a persistent cache of visited components. */
export function indexStructureLayout(model, label, measureLabel) {
  const byId = new Map(),
    byParent = new Map(),
    empty = [],
    internal = new Map(),
    labels = new Map(),
    portGaps = new Map(),
    rootById = new Map();
  for (const node of model.nodes) {
    byId.set(node.id, node);
    const parent = node.parent || null;
    let rows = byParent.get(parent);
    if (!rows) byParent.set(parent, (rows = []));
    rows.push(node);
  }
  const children = (parent) => byParent.get(parent) ?? empty,
    roots = children(null),
    rootOrdinal = new Map();
  for (let index = 0; index < roots.length; index++) rootOrdinal.set(roots[index], index);
  const rootOf = (id) => {
    const known = rootById.get(id);
    if (known) return known;
    let node = byId.get(id),
      root;
    const path = [];
    while (node) {
      root = rootById.get(node.id);
      if (root) break;
      path.push(node);
      if (!node.parent) {
        root = node;
        break;
      }
      node = byId.get(node.parent);
    }
    for (const node of path) rootById.set(node.id, root);
    return root;
  };
  const rowClearance = new Map();
  const ancestorPath = (id) => {
    const chain = [];
    for (let node = byId.get(id); node; node = byId.get(node.parent)) chain.push(node);
    return chain.reverse();
  };
  const order = new Map(model.nodes.map((node, at) => [node.id, at]));
  const outgoing = new Map();
  let edgeGap = 80,
    rowGap = 48;
  for (const edge of model.edges) {
    const parent = byId.get(edge.source)?.parent;
    if (parent && parent === byId.get(edge.target)?.parent) {
      let rows = internal.get(parent);
      if (!rows) internal.set(parent, (rows = []));
      rows.push(edge);
    }
    if (label(edge)) {
      const size = measureLabel(edge);
      labels.set(edge.id, size);
      const a = ancestorPath(edge.source),
        b = ancestorPath(edge.target);
      let split = 0;
      while (split < a.length && split < b.length && a[split] === b[split]) split++;
      if (!split) {
        edgeGap = Math.max(edgeGap, Math.min(size.width + 24, 144));
        rowGap = Math.max(rowGap, size.height + 24);
      } else if (a[split] && b[split]) {
        // Members precede the interface bank inside each enclosure.
        const left = a[split],
          right = b[split];
        const first =
          left.type === "port" && right.type !== "port"
            ? right
            : right.type === "port" && left.type !== "port"
              ? left
              : order.get(left.id) < order.get(right.id)
                ? left
                : right;
        rowClearance.set(first.id, Math.max(rowClearance.get(first.id) ?? 28, size.height + 20));
      }
      for (const id of [edge.source, edge.target])
        portGaps.set(id, Math.max(portGaps.get(id) ?? 24, size.height + 24));
    }
    const source = rootOf(edge.source),
      target = rootOf(edge.target);
    if (source && target && source !== target) {
      let targets = outgoing.get(source);
      if (!targets) outgoing.set(source, (targets = new Set()));
      targets.add(target);
    }
  }
  for (const [source, targets] of outgoing)
    outgoing.set(
      source,
      [...targets].sort((a, b) => rootOrdinal.get(a) - rootOrdinal.get(b)),
    );
  const remaining = new Set(roots),
    ordered = [];
  while (remaining.size) {
    // Preserve the existing rule: earliest declared remaining target of the
    // previous root; otherwise the earliest remaining declaration. Edge source
    // order must not silently change the document's visual reading order.
    let next;
    for (const target of outgoing.get(ordered.at(-1)) ?? empty)
      if (remaining.has(target)) {
        next = target;
        break;
      }
    next ??= remaining.values().next().value;
    remaining.delete(next);
    ordered.push(next);
  }
  // Root ordering is complete. Do not keep its temporary lookup and duplicate
  // endpoint/root references alive during native sizing and wire routing.
  byId.clear();
  rootById.clear();
  rootOrdinal.clear();
  outgoing.clear();
  return {
    children,
    internal: (parent) => internal.get(parent) ?? empty,
    labelSize: (edge) => labels.get(edge.id),
    memberGap: (id) => rowClearance.get(id) ?? 28,
    portGap: (port) => portGaps.get(port.id) ?? 24,
    edgeGap,
    rowGap,
    ordered,
  };
}
