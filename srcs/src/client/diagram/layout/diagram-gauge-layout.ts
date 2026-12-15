import { DiagramLayoutInput, type DiagramInputNode, type DiagramInputGroup } from "./diagram-layout-input";
import type { DiagramMeasuredMember } from "./diagram-measurement";
import type { DiagramBox, DiagramPoint } from "./diagram-layout-types";
import type { DiagramEdgePaint } from "../scene/diagram-edge-scene";
import { GaugeGapLanes } from "../../figures/gauge-gap-lanes";

type Placement = { lane: number; left: number };
type Member = (
  kind: "node" | "group",
  id: string,
  native: DiagramMeasuredMember & { x?: number; y?: number },
  box: DiagramBox,
) => Promise<void>;

/** Cards, markers and interval labels share the native record/geometry path.
 * Closed lane summaries and placements stay in the owning work directory. */
export async function layoutPagedGauge(
  input: DiagramLayoutInput,
  signal: AbortSignal,
  member: Member,
  progress?: (completed: number, total: number) => void,
) {
  const store = input.workspace,
    header = await input.header(signal),
    axis = (await store.read<DiagramInputGroup>(["group", "@gauge-axis-label"], signal))!;
  let width = Math.max(760, header.availableWidth - 78, axis.measure.width);
  for await (const node of input.ordered<DiagramInputNode>("node-order", "node", signal))
    width = Math.max(width, node.measure.width + 24);
  const cards = new GaugeGapLanes(store, "gauge-card-gaps", width, signal),
    spans = new GaugeGapLanes(store, "gauge-span-gaps", width, signal);
  // Sort the actual CSS-pixel positions, including multiplication ties, just
  // as the original native packer did; percentage order alone is insufficient.
  for await (const node of input.ordered<DiagramInputNode>("gauge-card-order", "node", signal))
    await store.put(
      ["gauge-card-world-order", (node.gauge!.position! / 100) * width, node.measure.ordinal],
      node.id,
      signal,
    );
  let completed = 0;
  const total = header.counts.node + header.counts.group;
  const height = async (table: string, lane: number, own: number, padding: number) => {
    const prior = await store.read<number>([table, lane], signal);
    await store.put([table, lane], Math.max(prior ?? 0, own + padding), signal);
  };
  for await (const node of input.ordered<DiagramInputNode>("gauge-card-world-order", "node", signal)) {
    const placement = await cards.place((node.gauge!.position! / 100) * width, node.measure.width, 80);
    await store.put(["gauge-placement", node.id], placement, signal);
    await height("gauge-card-height", placement.lane, node.measure.height, 16);
  }
  for await (const node of input.ordered<DiagramInputNode>("gauge-span-order", "node", signal)) {
    const domain = node.gauge!,
      a = (domain.start! / 100) * width,
      b = (domain.end! / 100) * width,
      left = Math.max(0, Math.min(width - node.measure.width, (a + b - node.measure.width) / 2)),
      start = Math.min(a, left),
      end = Math.max(b, left + node.measure.width),
      placement = await spans.fixed(start, end - start);
    // A lane owns the complete bracket as well as its label, so overlapping
    // ranges retain distinct endpoint pairs even when their labels are apart.
    await store.put(["gauge-placement", node.id], { lane: placement.lane, left }, signal);
    await height("gauge-span-height", placement.lane, node.measure.height, 26);
  }
  const prefix = async (table: string, output: string) => {
    let end = 0;
    for await (const { key, value } of store.entries<number>([table], signal)) {
      await store.put([output, key[1]], end, signal);
      end += value;
    }
    return end;
  };
  const cardHeight = await prefix("gauge-card-height", "gauge-card-top"),
    spanHeight = await prefix("gauge-span-height", "gauge-span-top"),
    origin = axis.measure.height + 12,
    axisY = origin + cardHeight + 8,
    spanY = axisY + 48;
  let ordinal = 0;
  const route = async (
    id: string,
    source: string,
    target: string,
    points: DiagramPoint[],
    weak = false,
    arrow = false,
    gauge?: DiagramEdgePaint["gauge"],
  ) => {
    await store.put(
      ["route", ordinal],
      {
        id,
        source,
        target,
        ordinal: ordinal++,
        kind: weak ? "weak" : "normal",
        noArrow: !arrow,
        decorative: true,
        ...(gauge ? { gauge } : {}),
        points,
      } satisfies DiagramEdgePaint,
      signal,
    );
  };
  await member("group", axis.id, axis.measure, {
    x: 6,
    y: 0,
    width: axis.measure.width,
    height: axis.measure.height,
  });
  progress?.(++completed, total);
  for await (const node of input.ordered<DiagramInputNode>("node-order", "node", signal)) {
    const domain = node.gauge!,
      own = node.measure;
    let left: number, top: number;
    if (domain.kind === "scale") {
      const x = 6 + (domain.position! / 100) * width;
      left = domain.position === 0 ? x : domain.position === 100 ? x - own.width : x - own.width / 2;
      top = axisY + 10;
      await route("@gauge-scale:" + node.id, node.id, node.id, [
        { x, y: axisY - 5 },
        { x, y: axisY + 6 },
      ]);
    } else if (domain.kind === "marker") {
      left = 6 + (domain.position! / 100) * width - own.width / 2;
      top = axisY - own.height / 2;
    } else {
      const placement = (await store.read<Placement>(["gauge-placement", node.id], signal))!;
      left = 6 + placement.left;
      const offset = (await store.read<number>(
        [domain.kind === "card" ? "gauge-card-top" : "gauge-span-top", placement.lane],
        signal,
      ))!;
      top = (domain.kind === "card" ? origin : spanY + 8) + offset;
      if (domain.kind === "card") {
        const marker = (await store.read<string>(["gauge-marker", domain.key], signal))!;
        await route(
          "@gauge-leader:" + domain.key,
          node.id,
          marker,
          [
            { x: 6 + (domain.position! / 100) * width, y: axisY },
            { x: left + own.width / 2, y: top + own.height },
          ],
          true,
          false,
          domain,
        );
      } else {
        const a = 6 + (domain.start! / 100) * width,
          b = 6 + (domain.end! / 100) * width,
          y = spanY + offset;
        await route(
          "@gauge-bracket:" + domain.key,
          node.id,
          node.id,
          [
            { x: a, y },
            { x: a, y: y + 5 },
            { x: b, y: y + 5 },
            { x: b, y },
          ],
          false,
          false,
          domain,
        );
      }
    }
    await member("node", node.id, own, { x: left, y: top, width: own.width, height: own.height });
    progress?.(++completed, total);
  }
  await route(
    "@gauge-axis",
    axis.id,
    axis.id,
    [
      { x: -2, y: axisY },
      { x: 6 + width + 20, y: axisY },
    ],
    false,
    true,
  );
  return { width: width + 28, height: spanY + spanHeight + 12 };
}
