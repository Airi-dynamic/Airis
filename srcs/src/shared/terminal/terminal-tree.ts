export interface TreeNode {
  label: string;
  children: TreeNode[];
}

/** Keep each display line associated with its node so tables can add metadata. */
export function layoutTree<Node extends { label: string; children: Node[] }>(
  nodes: Node[],
  {
    depthLimit = Number.POSITIVE_INFINITY,
    budget = Number.POSITIVE_INFINITY,
  }: { depthLimit?: number; budget?: number } = {},
) {
  const lines: { text: string; node: Node }[] = [];
  const walk = (level: Node[], prefix: string, depth: number) => {
    level.forEach((node, index) => {
      const last = index === level.length - 1;
      const deeper = node.children.length > 0;
      lines.push({
        text: `${prefix}${last ? "└── " : "├── "}${node.label}${deeper && depth >= depthLimit ? " …" : ""}`,
        node,
      });
      if (deeper && depth < depthLimit) walk(node.children, `${prefix}${last ? "    " : "│   "}`, depth + 1);
    });
  };
  walk(nodes, "", 1);
  // Keep the root end of the tree when the terminal has a line budget.
  return { lines: lines.slice(0, budget), omitted: Math.max(0, lines.length - budget) };
}
