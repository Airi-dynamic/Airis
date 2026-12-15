import { prepareVirtualFlow } from "../virtual/virtual-flow";
import type { MinimapSubflow } from "../minimap/minimap-subflows";

/** Resolve native phase ordinals once per committed topology. A partial or
 * unmaterialized source tree is never assigned somebody else's phase sizes. */
export function createSourceSubflows() {
  const groups = new Map<
    HTMLElement,
    { rows: MinimapSubflow[]; nodes: HTMLElement[]; valid: boolean; dirty?: boolean }
  >();
  const states = new WeakMap<HTMLElement, { row: MinimapSubflow; visible: boolean }>();
  const reserved = new Set<HTMLElement>();
  const release = (node: HTMLElement) => {
    states.delete(node);
    reserved.delete(node);
    return prepareVirtualFlow(node, 1, false, true);
  };
  const releaseGroup = (root: HTMLElement) => {
    const group = groups.get(root);
    groups.delete(root);
    return group ? group.nodes.filter((node) => reserved.has(node)).map(release) : [];
  };
  return {
    invalidate(root: HTMLElement) {
      const group = groups.get(root);
      if (group) group.dirty = true;
    },
    prune(roots: Set<HTMLElement>) {
      return [...groups.keys()].flatMap((root) => (roots.has(root) ? [] : releaseGroup(root)));
    },
    prepare(
      root: HTMLElement,
      rows: MinimapSubflow[] | undefined,
      exact: boolean,
      from: number,
      to: number,
    ): (() => void)[] {
      const operations: (() => void)[] = [];
      if (!exact || !rows?.length) {
        return releaseGroup(root);
      }
      let group = groups.get(root);
      if (group?.rows !== rows || group.dirty) {
        const nodes = [...root.querySelectorAll<HTMLElement>(".ctx-phase")];
        const live = new Set(nodes);
        if (group)
          for (const node of group.nodes)
            if (reserved.has(node) && !live.has(node)) operations.push(release(node));
        group = { rows, nodes, valid: nodes.length === rows.length && rows.every((row, i) => row[0] === i) };
        groups.set(root, group);
      }
      if (!group.valid) {
        for (const node of group.nodes) if (reserved.has(node)) operations.push(release(node));
        return operations;
      }
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i],
          node = group.nodes[i],
          visible = row[1] + row[2] >= from && row[1] <= to,
          previous = states.get(node);
        if (previous?.row === row && previous.visible === visible) continue;
        operations.push(prepareVirtualFlow(node, row[2], true, visible, row[4]));
        states.set(node, { row, visible });
        if (visible) reserved.delete(node);
        else reserved.add(node);
      }
      return operations;
    },
    release() {
      const operations = [...reserved].map(release);
      groups.clear();
      return operations;
    },
  };
}
