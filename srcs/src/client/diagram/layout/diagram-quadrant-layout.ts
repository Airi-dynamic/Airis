import { quadrantPlotWidth } from "../../../shared/figures/quadrant-geometry.mjs";
import { DiagramLayoutInput, type DiagramInputNode, type DiagramInputGroup } from "./diagram-layout-input";
import type { DiagramMeasuredMember } from "./diagram-measurement";
import type { DiagramBox, DiagramPoint } from "./diagram-layout-types";
import type { DiagramEdgePaint } from "../scene/diagram-edge-scene";
import { FigureSpatialPages } from "../../figures/figure-spatial-pages";
import { FigureSpatialForest } from "../../figures/figure-spatial-forest";
import { intersects, shapeBoundary } from "../../../shared/figures/figure-geometry.mjs";

type Member = (
  kind: "node" | "group",
  id: string,
  native: DiagramMeasuredMember & { x?: number; y?: number },
  box: DiagramBox,
) => Promise<void>;

/** Authored point positions never move. The original four label candidates
 * and external-legend order use native measured boxes; only collision and
 * output records live in the common operation's external work directory. */
export async function layoutPagedQuadrant(
  input: DiagramLayoutInput,
  signal: AbortSignal,
  member: Member,
  progress?: (completed: number, total: number) => void,
) {
  const store = input.workspace,
    header = await input.header(signal),
    captions = new Map<string, DiagramInputGroup>();
  for await (const group of input.ordered<DiagramInputGroup>("group-order", "group", signal)) {
    if (!group.quadrant) throw Error("象限图标题缺少领域坐标");
    captions.set(group.quadrant.slot, group);
  }
  const x = 62,
    width = quadrantPlotWidth(header.availableWidth),
    y = Math.max(56, 24 + captions.get("y-axis")!.measure.height + 16),
    height = Math.max(380, Math.min(540, width * 0.6)),
    bounds = { x, y, width, height },
    fixed: DiagramBox[] = [],
    slots = ["top-left", "top-right", "bottom-left", "bottom-right"];
  let completed = 0,
    routeOrdinal = 0,
    right = x + width + 24,
    bottom = y + height + 72;
  const total = header.counts.node + header.counts.group,
    place = async (kind: "node" | "group", value: DiagramInputNode | DiagramInputGroup, box: DiagramBox) => {
      await member(kind, value.id, value.measure, box);
      right = Math.max(right, box.x + box.width + 24);
      bottom = Math.max(bottom, box.y + box.height + 24);
      progress?.(++completed, total);
    },
    route = async (id: string, source: string, target: string, points: DiagramPoint[], primary = false) => {
      const ordinal = routeOrdinal++;
      await store.put(
        ["route", ordinal],
        {
          id,
          source,
          target,
          ordinal,
          kind: primary ? "bidirectional" : "weak",
          noArrow: !primary,
          decorative: true,
          points,
        } satisfies DiagramEdgePaint,
        signal,
      );
    };
  for (const [ordinal, slot] of slots.entries()) {
    const caption = captions.get(slot)!,
      box = {
        x: x + ((ordinal % 2) * width) / 2,
        y: y + (Math.floor(ordinal / 2) * height) / 2,
        width: width / 2,
        height: height / 2,
      };
    await place("group", caption, box);
    fixed.push({ ...box, height: Math.max(36, 12 + caption.measure.height + 10) });
  }
  for (const slot of ["y-axis", "x-axis", "min-y", "max-y", "max-x"]) {
    const caption = captions.get(slot)!,
      own = caption.measure,
      position =
        slot === "y-axis"
          ? { x, y: 24 }
          : slot === "x-axis"
            ? { x: x + (width - own.width) / 2, y: y + height + 40 }
            : slot === "min-y"
              ? { x: x - 16 - own.width, y: y + height - own.height / 2 }
              : slot === "max-y"
                ? { x: x - 16 - own.width, y }
                : { x: x + width - own.width, y: y + height + 8 };
    await place("group", caption, { ...position, width: own.width, height: own.height });
  }
  const axis = captions.get("y-axis")!.id;
  for (const [ordinal, points] of [
    [
      { x, y },
      { x, y: y + height },
      { x: x + width, y: y + height },
    ],
    [
      { x: x + width / 2, y },
      { x: x + width / 2, y: y + height },
    ],
    [
      { x, y: y + height / 2 },
      { x: x + width, y: y + height / 2 },
    ],
  ].entries())
    await route("@quadrant-axis:" + ordinal, axis, axis, points, ordinal === 0);

  const marks = async function* () {
    for await (const node of input.ordered<DiagramInputNode>("quadrant-mark-order", "node", signal)) {
      const domain = node.quadrant!,
        box = {
          x: x + domain.x * width - node.measure.width / 2,
          y: y + (1 - domain.y) * height - node.measure.height / 2,
          width: node.measure.width,
          height: node.measure.height,
        };
      await place("node", node, box);
      yield { value: box, boxes: [box] };
    }
  };
  const obstacles = await FigureSpatialPages.build(marks(), signal, bounds, store.namespace),
    placed = new FigureSpatialForest(bounds, store.namespace);
  let legendHeight = 0,
    legendSumY = 0,
    legendCount = 0;
  for await (const node of input.ordered<DiagramInputNode>("quadrant-label-order", "node", signal)) {
    const domain = node.quadrant!,
      px = x + domain.x * width,
      py = y + (1 - domain.y) * height,
      own = node.measure,
      mark = (await store.read<DiagramInputNode>(["node", domain.marker!], signal))!,
      dx = Math.max(16, mark.measure.width / 2 + 8),
      dy = Math.max(16, mark.measure.height / 2 + 8),
      candidates = [
        { x: px + dx, y: py - own.height / 2 },
        { x: px - own.width - dx, y: py - own.height / 2 },
        ...[0, 24, 48, 72].map((offset) => ({ x: px - own.width / 2, y: py + dy + offset })),
        ...[0, 24, 48, 72].map((offset) => ({ x: px - own.width / 2, y: py - own.height - dy - offset })),
      ].map((position) => ({ ...position, width: own.width, height: own.height })),
      blocked = await obstacles.intersectsBoundsMany(
        candidates.map((box) => ({
          x: box.x - 8,
          y: box.y - 8,
          width: box.width + 16,
          height: box.height + 16,
        })),
        signal,
        (mark, at) => intersects(mark, candidates[at], 8),
      );
    candidates.forEach((box, at) => {
      blocked[at] ||=
        box.x < x ||
        box.x + box.width > x + width ||
        box.y < y + 36 ||
        box.y + box.height > y + height ||
        fixed.some((fixed) => intersects(fixed, box, 8));
    });
    await placed.block(candidates, blocked, signal, 8);
    const radius = Math.max(18, mark.measure.width * 3);
    let neighbors = 0;
    for await (const _mark of obstacles.range(
      { x: px - radius, y: py - radius, width: radius * 2, height: radius * 2 },
      signal,
    )) {
      if (++neighbors > 1) break;
    }
    const fit = neighbors > 1 ? undefined : candidates.find((_, at) => !blocked[at]);
    if (!fit) {
      await store.put(["quadrant-external-label", -domain.y, domain.ordinal!], node, signal);
      legendHeight += own.height + 8;
      legendSumY += py;
      legendCount++;
      continue;
    }
    const box = fit;
    await place("node", node, box);
    await placed.append(box, signal);
    await route("@quadrant-leader:" + domain.ordinal, mark.id, node.id, [
      { x: px, y: py },
      shapeBoundary(box, { x: px, y: py }),
    ]);
  }
  let legendY = Math.max(
    y,
    Math.min(y + height - legendHeight, legendSumY / Math.max(1, legendCount) - legendHeight / 2),
  );
  for await (const { value: node } of store.entries<DiagramInputNode>(["quadrant-external-label"], signal)) {
    const domain = node.quadrant!,
      own = node.measure,
      box = { x: x + width + 30, y: legendY, width: own.width, height: own.height },
      px = x + domain.x * width,
      py = y + (1 - domain.y) * height;
    await place("node", node, box);
    legendY += own.height + 8;
    await route("@quadrant-leader:" + domain.ordinal, domain.marker!, node.id, [
      { x: px, y: py },
      shapeBoundary(box, { x: px, y: py }),
    ]);
  }
  return { width: right, height: bottom };
}
