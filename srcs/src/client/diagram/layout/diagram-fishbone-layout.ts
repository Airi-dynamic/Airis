import { DiagramLayoutInput, type DiagramInputNode, type DiagramInputEdge } from "./diagram-layout-input";
import type { DiagramMeasuredMember } from "./diagram-measurement";
import type { DiagramBox, DiagramPoint } from "./diagram-layout-types";
import type { DiagramEdgePaint } from "../scene/diagram-edge-scene";

type Size = { width: number; height: number };
type ChildrenSize = { width: number; height: number };
type Position = { color: string; nextY: number } & (
  { root: true; end: DiagramPoint; join: DiagramPoint } | { root: false; right: number; branch: DiagramPoint }
);
type NativeMember = (id: string, measure: DiagramMeasuredMember, box: DiagramBox) => Promise<void>;

/** Fishbone keeps the original alternating trunks and indented twigs. Reverse
 * author order reduces child extents on disk; forward order places each cause
 * using only its completed parent record, never a resident recursive tree. */
export async function layoutPagedFishbone(
  input: DiagramLayoutInput,
  signal: AbortSignal,
  member: NativeMember,
  progress?: (completed: number, total: number) => void,
): Promise<Size> {
  const store = input.workspace,
    header = await input.header(signal),
    total = header.counts.node * 2 - 1;
  let completed = 0;
  for await (const node of input.ordered<DiagramInputNode>("fish-reverse", "node", signal)) {
    const children = await store.read<ChildrenSize>(["fish-children-size", node.id], signal),
      size = {
        width: Math.max(node.measure.width, children?.width ?? 0),
        height: node.measure.height + (children?.height ?? 0),
      };
    await store.put(["fish-size", node.id], size, signal);
    const parent = node.fishbone!.parent;
    if (parent) {
      const prior = await store.read<ChildrenSize>(["fish-children-size", parent], signal);
      await store.put(
        ["fish-children-size", parent],
        {
          width: Math.max(prior?.width ?? 0, size.width + 24),
          height: (prior?.height ?? 0) + size.height + 14,
        },
        signal,
      );
    }
    progress?.(++completed, total);
  }

  let up = 100,
    down = 100,
    left = 24,
    ordinal = 0,
    pair: { id: string; size: Size }[] = [];
  const column = async () => {
    const width = Math.max(...pair.map(({ size }) => size.width)) + 130;
    for (const { id } of pair) await store.put(["fish-column", id], { left, width }, signal);
    left += width;
    pair = [];
  };
  for await (const { value: id } of store.entries<string>(["fish-root"], signal)) {
    const size = (await store.read<Size>(["fish-size", id], signal))!;
    if (ordinal++ % 2) down = Math.max(down, size.height + 70);
    else up = Math.max(up, size.height + 70);
    pair.push({ id, size });
    if (pair.length === 2) await column();
  }
  if (pair.length) await column();
  const cy = up + 24,
    endX = left;

  for await (const node of input.ordered<DiagramInputNode>("node-order", "node", signal)) {
    const domain = node.fishbone!;
    if (domain.role === "effect") continue;
    const size = (await store.read<Size>(["fish-size", node.id], signal))!,
      own = node.measure;
    let box: DiagramBox, points: DiagramPoint[], position: Position;
    if (domain.root !== undefined) {
      const column = (await store.read<{ left: number; width: number }>(["fish-column", node.id], signal))!,
        upper = domain.root % 2 === 0,
        top = upper ? cy - size.height - 56 : cy + 56,
        tip = { x: column.left + column.width - 90, y: upper ? top + own.height : top },
        join = { x: column.left + column.width - 24, y: cy },
        end = upper ? tip : { x: tip.x, y: top + size.height - own.height };
      box = {
        x: tip.x - own.width / 2,
        y: upper ? top : top + size.height - own.height,
        width: own.width,
        height: own.height,
      };
      points = [end, join];
      position = {
        root: true,
        end,
        join,
        color: domain.color || ["operation", "overview", "source"][domain.root % 3],
        nextY: upper ? top + own.height + 18 : top,
      };
    } else {
      const parent = (await store.read<Position>(["fish-position", domain.parent!], signal))!,
        y = parent.nextY;
      parent.nextY += size.height + 14;
      await store.put(["fish-position", domain.parent!], parent, signal);
      let target: DiagramPoint, right: number;
      if (parent.root) {
        const center = y + own.height / 2,
          ratio = (center - parent.end.y) / (parent.join.y - parent.end.y || 1);
        target = { x: parent.end.x + (parent.join.x - parent.end.x) * ratio, y: center };
        right = target.x - 18;
      } else {
        target = parent.branch;
        right = parent.right - 24;
      }
      box = { x: right - own.width, y, width: own.width, height: own.height };
      const mid = y + own.height / 2,
        branch = { x: right + 10, y: mid };
      points = [{ x: right, y: mid }, branch, target];
      position = {
        root: false,
        right,
        branch,
        color: domain.color || parent.color,
        nextY: y + own.height + 14,
      };
    }
    await member(node.id, own, box);
    await store.put(["fish-position", node.id], position, signal);
    const edge = (await store.read<DiagramInputEdge>(["edge", own.ordinal], signal))!;
    await store.put(
      ["route", edge.ordinal],
      {
        ...edge,
        points,
        attributes: { ...edge.attributes, color: position.color },
      } satisfies DiagramEdgePaint,
      signal,
    );
    progress?.(++completed, total);
  }

  const effectId = (await store.read<string>(["fish-effect"], signal))!,
    effect = (await store.read<DiagramInputNode>(["node", effectId], signal))!;
  await member(effect.id, effect.measure, {
    x: endX,
    y: cy - effect.measure.height / 2,
    width: effect.measure.width,
    height: effect.measure.height,
  });
  const count = header.counts.edge;
  await store.put(
    ["route", count],
    {
      id: "@fish-spine",
      ordinal: count,
      source: effect.id,
      target: effect.id,
      kind: "normal",
      decorative: true,
      points: [
        { x: 24, y: cy },
        { x: endX, y: cy },
      ],
    } satisfies DiagramEdgePaint,
    signal,
  );
  progress?.(completed + 1, total);
  return { width: endX + effect.measure.width + 24, height: cy + down + 24 };
}
