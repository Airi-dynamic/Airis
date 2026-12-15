/** 门户终端 `tree` 的纯逻辑：解出构建期载荷（compiler/portal/portal-tree.mjs），把文档的
 *  章节大纲摆成一棵盒线树。
 *
 * 这里不碰 DOM、不认识命令解析，因此可以直接单测；路径解析与输出预算留在 portal.ts，
 * 那两件事与终端本身耦合，搬进来只会让这个模块也要跟着 mock 一个终端。
 */
import { PORTAL_TREE_VERSION, treeSlug } from "../../shared/terminal/portal-tree.mjs";
import type { TreeNode } from "../../shared/terminal/terminal-tree";

/** 载荷里章节写成 [depth, label]：文档里上千个节点，字段名比数据本身还贵。 */
export type TreeOutline = [number, string][];
export interface TreeProjection {
  v: number;
  docs: Record<string, TreeOutline>;
}

export function decodeTreeProjection(source: string): TreeProjection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw Error("门户结构数据无法解析");
  }
  const projection = parsed as Partial<TreeProjection> | null;
  if (
    !projection ||
    projection.v !== PORTAL_TREE_VERSION ||
    typeof projection.docs !== "object" ||
    !projection.docs
  )
    throw Error("门户结构数据版本不兼容");
  for (const [slug, outline] of Object.entries(projection.docs)) {
    if (!Array.isArray(outline) || outline.some((node) => !isNode(node)))
      throw Error(`门户结构数据形状无效: ${slug}`);
  }
  return projection as TreeProjection;
}

const isNode = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === 2 &&
  Number.isInteger(value[0]) &&
  value[0] >= 1 &&
  value[0] <= 6 &&
  typeof value[1] === "string";

/** 把扁平的 (depth, label) 序列按层级折成树。深度只作为层级用，不要求从 1 开始，
 *  也不要求逐级递增 —— 文档里真的存在直接从 H2 起笔的章节。 */
export function outlineToTree(outline: TreeOutline): TreeNode[] {
  const roots: TreeNode[] = [];
  const stack: { depth: number; node: TreeNode }[] = [];
  for (const [depth, label] of outline) {
    const node: TreeNode = { label, children: [] };
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
    if (stack.length) stack[stack.length - 1].node.children.push(node);
    else roots.push(node);
    stack.push({ depth, node });
  }
  return roots;
}

/** 取一篇文档的大纲。键格式由本模块与 src/shared/terminal/portal-tree.mjs 一起定，调用方
 *  只给集合与文档 id，不需要知道载荷里叫什么。 */
export function outlineFor(projection: TreeProjection, collection: string, id: string): TreeOutline {
  return projection.docs[treeSlug(collection, id)] ?? [];
}
