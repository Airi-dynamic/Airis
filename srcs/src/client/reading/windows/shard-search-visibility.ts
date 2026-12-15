import type { Segment } from "../../search/engine/types";
import { setTreeSourceVisibility } from "../../dsl/dsl-tree-sources";
/** Versioned search state for controls inside an unloaded content shard.
 * This stores only small semantic state, never source DOM or text payloads.
 */
interface TreeState {
  visible: boolean;
  owners?: string[];
  updates?: { owner: string; segments: Segment[] }[];
}
interface WindowState {
  trees: TreeState[];
  byOwner: Map<string, TreeState>;
}
const states = new WeakMap<HTMLElement, WindowState>();
function state(root: HTMLElement): WindowState {
  let value = states.get(root);
  if (value) return value;
  const raw = JSON.parse(root.dataset.windowSearchVisibility ?? '{"v":1,"trees":[]}');
  if (
    ![1, 2].includes(raw.v) ||
    !Array.isArray(raw.trees) ||
    !raw.trees.every(
      (tree: TreeState) =>
        typeof tree.visible === "boolean" &&
        (raw.v === 1
          ? Array.isArray(tree.owners) && tree.owners.every((id) => typeof id === "string")
          : Array.isArray(tree.updates) &&
            tree.updates.every(
              (update) =>
                typeof update.owner === "string" &&
                Array.isArray(update.segments) &&
                update.segments.every(
                  (segment) =>
                    typeof segment.id === "string" &&
                    typeof segment.txt === "string" &&
                    segment.o === update.owner &&
                    Array.isArray(segment.a) &&
                    segment.a.every((index) => Number.isSafeInteger(index) && index >= 0),
                ),
            )),
    )
  )
    throw Error("invalid content shard search visibility");
  const trees: TreeState[] = raw.trees;
  const byOwner = new Map<string, TreeState>();
  for (const tree of trees)
    for (const owner of tree.owners ?? []) {
      if (byOwner.has(owner)) throw Error("ambiguous content shard search visibility");
      byOwner.set(owner, tree);
    }
  value = { trees, byOwner };
  states.set(root, value);
  return value;
}
/** A development patch rewrote this root's visibility manifest. */
export function forgetWindowVisibility(root: HTMLElement): void {
  states.delete(root);
}
export function windowOwnerHidden(root: HTMLElement, id: string): boolean {
  const tree = state(root).byOwner.get(id);
  return tree !== undefined && !tree.visible;
}
function controls(root: HTMLElement, trees: TreeState[]): HTMLElement[] {
  const blocks = [
    ...root.querySelectorAll<HTMLElement>(".custom-block:is(.has-tree-sources,.timeline,.matrix)"),
  ];
  if (blocks.length !== trees.length) throw Error("content shard search visibility topology changed");
  return blocks;
}
export function snapshotWindowVisibility(root: HTMLElement): void {
  const { trees } = state(root);
  if (!trees.length) return;
  controls(root, trees).forEach((block, index) => {
    trees[index].visible = block.classList.contains("is-tree-source-visible");
  });
}
export function restoreWindowVisibility(root: HTMLElement): void {
  const { trees } = state(root);
  if (!trees.length) return;
  controls(root, trees).forEach((block, index) => {
    setTreeSourceVisibility(block, trees[index].visible);
  });
}

/** Current compiled projections, including empty replacements for wholly hidden
 * owners. Keep source-panel state in the small manifest across eviction. */
export function windowSearchProjections(root: HTMLElement) {
  const { trees } = state(root),
    mounted = root.childElementCount > 0;
  if (mounted && trees.length) snapshotWindowVisibility(root);
  return trees.flatMap((tree) =>
    (tree.updates ?? []).map((update) => ({
      owner: update.owner,
      segments: tree.visible ? undefined : update.segments,
      mounted,
    })),
  );
}
