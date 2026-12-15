import { DiagramLayoutInput, type DiagramInputNode, type DiagramInputGroup } from "./diagram-layout-input";
import type { DiagramMeasuredMember } from "./diagram-measurement";
import type { DiagramBox, DiagramPoint } from "./diagram-layout-types";
import type { DiagramEdgePaint } from "../scene/diagram-edge-scene";
import { GaugeGapLanes } from "../../figures/gauge-gap-lanes";

type Member = (
  kind: "node" | "group",
  id: string,
  native: DiagramMeasuredMember & { x?: number; y?: number },
  box: DiagramBox,
) => Promise<void>;
type Placement = { lane: number; left: number };
type ObjectRow = { top: number; height: number; bottom: number };

/** Time coordinates remain authored. Native text boxes and closed lane
 * summaries use the operation's external work store, including narrow labels
 * and each object's independent interval run. */
export async function layoutPagedTiming(
  input: DiagramLayoutInput,
  signal: AbortSignal,
  member: Member,
  progress?: (completed: number, total: number) => void,
) {
  const store = input.workspace,
    header = await input.header(signal),
    axisId = (await store.read<string>(["timing-axis"], signal))!,
    axis = (await store.read<DiagramInputGroup>(["group", axisId], signal))!,
    min = axis.timing!.min!,
    max = axis.timing!.max!,
    nodes = (order: string | (string | number)[]) => input.ordered<DiagramInputNode>(order, "node", signal),
    groups = (order: string) => input.ordered<DiagramInputGroup>(order, "group", signal);
  let nameWidth = Math.max(100, axis.measure.width);
  for await (const object of groups("timing-object-order"))
    nameWidth = Math.max(nameWidth, object.measure.width);
  const plotLeft = nameWidth + 20,
    plotWidth = Math.max(560, Math.min(1100, header.availableWidth - plotLeft - 32)),
    at = (time: number) => plotLeft + ((time - min) / (max - min)) * plotWidth,
    tags = new GaugeGapLanes(store, "timing-constraint-lanes", plotWidth, signal);
  const laneHeight = async (table: string, lane: number, height: number) => {
    const prior = await store.read<number>([table, lane], signal);
    await store.put([table, lane], Math.max(prior ?? 0, height), signal);
  };
  const prefix = async (table: string, output: string) => {
    let bottom = 0;
    for await (const { key, value } of store.entries<number>([table], signal)) {
      await store.put([output, key[1]], bottom, signal);
      bottom += value;
    }
    return bottom;
  };
  for await (const node of nodes("timing-constraint-order")) {
    if (node.timing!.until === undefined) continue;
    const left = Math.max(
        0,
        Math.min(
          plotWidth - node.measure.width,
          at(
            node.timing!.until === undefined
              ? node.timing!.at!
              : (node.timing!.at! + node.timing!.until!) / 2,
          ) -
            plotLeft -
            node.measure.width / 2,
        ),
      ),
      start = at(node.timing!.at!) - plotLeft,
      end = node.timing!.until === undefined ? start : at(node.timing!.until!) - plotLeft,
      occupiedLeft = Math.min(left, start),
      placed = await tags.fixed(occupiedLeft, Math.max(left + node.measure.width, end) - occupiedLeft);
    await store.put(["timing-placement", node.id], { lane: placed.lane, left }, signal);
    await laneHeight("timing-tag-height", placed.lane, node.measure.height + 24);
  }
  const tagHeight = await prefix("timing-tag-height", "timing-tag-top"),
    axisY = 12 + tagHeight + 28,
    plotTop = axisY + 28;
  let completed = 0,
    ordinal = 0,
    bottom = plotTop,
    right = plotLeft + plotWidth + 24;
  const place = async (
    kind: "node" | "group",
    value: DiagramInputNode | DiagramInputGroup,
    box: DiagramBox,
  ) => {
    await member(
      kind,
      value.id,
      kind === "node" ? { ...value.measure, maxWidth: `${box.width}px` } : value.measure,
      box,
    );
    progress?.(++completed, header.counts.node + header.counts.group);
    right = Math.max(right, box.x + box.width + 24);
  };
  const route = async (
    id: string,
    owner: string,
    points: DiagramPoint[],
    weak = true,
    arrow: boolean | "both" = false,
  ) => {
    await store.put(
      ["route", ordinal],
      {
        id,
        source: owner,
        target: owner,
        ordinal: ordinal++,
        points,
        kind: arrow === "both" ? "bidirectional" : weak ? "weak" : "normal",
        noArrow: !arrow,
        decorative: true,
      } satisfies DiagramEdgePaint,
      signal,
    );
  };
  const paintGroup = async (table: string, point: string, box: DiagramBox) => {
    const id = (await store.read<string>([table, point], signal))!,
      group = (await store.read<DiagramInputGroup>(["group", id], signal))!;
    await place("group", group, box);
  };
  await place("group", axis, {
    x: 12,
    y: axisY - axis.measure.height,
    width: axis.measure.width,
    height: axis.measure.height,
  });
  for await (const object of groups("timing-object-order")) {
    const intervals = () => nodes(["timing-interval-order", object.id]);
    const lanes = new GaugeGapLanes(store, "timing-interval-lanes:" + object.id, plotWidth, signal);
    for await (const node of intervals()) {
      const start = at(node.timing!.start!) - plotLeft,
        end = at(node.timing!.end!) - plotLeft,
        labelLeft = Math.max(
          0,
          Math.min(plotWidth - node.measure.width, (start + end - node.measure.width) / 2),
        ),
        left = Math.min(start, labelLeft),
        width = Math.max(end, labelLeft + node.measure.width) - left,
        placed = await lanes.fixed(left, width);
      await store.put(["timing-interval-place", node.id], { lane: placed.lane, labelLeft }, signal);
      await laneHeight("timing-row-height:" + object.id, placed.lane, node.measure.height + 14);
    }
    const rowHeight = await prefix("timing-row-height:" + object.id, "timing-row-top:" + object.id),
      rowTop = bottom,
      end = rowTop + Math.max(rowHeight, object.measure.height) + 20;
    await store.put(
      ["timing-object-y", object.id],
      { top: rowTop, height: end - rowTop - 20, bottom: end } satisfies ObjectRow,
      signal,
    );
    await place("group", object, {
      x: 12,
      y: rowTop,
      labelWidth: nameWidth,
      width: plotLeft + plotWidth - 12,
      height: end - rowTop - 8,
    });
    for await (const node of intervals()) {
      const domain = node.timing!,
        own = node.measure,
        x = at(domain.start!),
        width = at(domain.end!) - x,
        placed = (await store.read<{ lane: number; labelLeft: number }>(
          ["timing-interval-place", node.id],
          signal,
        ))!,
        y = rowTop + (await store.read<number>(["timing-row-top:" + object.id, placed.lane], signal))!,
        left = own.width <= width ? x : plotLeft + placed.labelLeft,
        box = {
          x: left,
          y,
          width: Math.max(width, own.width),
          height: own.height,
          timeSpan: { left: x - left, width, valuesWidth: own.timeValuesWidth },
        };
      await place("node", node, box);
    }
    bottom = end;
  }
  const plotBottom = bottom;
  let noteX = 12,
    noteY = plotBottom + 20,
    noteHeight = 0,
    hasNotes = false;
  for await (const node of nodes("timing-constraint-order")) {
    if (node.timing!.until !== undefined) continue;
    const own = node.measure;
    if (noteX > 12 && noteX + own.width > plotLeft + plotWidth) {
      noteX = 12;
      noteY += noteHeight + 12;
      noteHeight = 0;
    }
    await store.put(
      ["timing-note-place", node.id],
      { x: noteX, y: noteY, width: own.width, height: own.height },
      signal,
    );
    noteX += own.width + 16;
    noteHeight = Math.max(noteHeight, own.height);
    hasNotes = true;
  }
  if (hasNotes) bottom = noteY + noteHeight + 12;
  for await (const tick of groups("timing-tick-order")) {
    const time = tick.timing!.time!,
      x = at(time),
      own = tick.measure;
    await place("group", tick, {
      x: time === min ? x : time === max ? x - own.width : x - own.width / 2,
      y: axisY - own.height,
      width: own.width,
      height: own.height,
    });
    await route("@timing-grid:" + tick.id, tick.id, [
      { x, y: axisY + 7 },
      { x, y: plotBottom - 10 },
    ]);
  }
  for await (const node of nodes("timing-constraint-order")) {
    const domain = node.timing!,
      own = node.measure,
      point = domain.until === undefined,
      placement = point ? undefined : (await store.read<Placement>(["timing-placement", node.id], signal))!,
      y = point ? 0 : 12 + (await store.read<number>(["timing-tag-top", placement!.lane], signal))!,
      box = point
        ? (await store.read<{ x: number; y: number; width: number; height: number }>(
            ["timing-note-place", node.id],
            signal,
          ))!
        : { x: plotLeft + placement!.left, y, width: own.width, height: own.height },
      exact = at(domain.at!),
      until = domain.until === undefined ? exact : at(domain.until);
    await place("node", node, box);
    const bracketY = box.y + box.height + 10;
    if (domain.until !== undefined) {
      await paintGroup("timing-band", node.id, {
        x: exact,
        y: plotTop,
        width: until - exact,
        height: Math.max(0, plotBottom - plotTop - 10),
      });
      await route(
        "@timing-bracket:" + node.id,
        node.id,
        [
          { x: exact, y: bracketY },
          { x: until, y: bracketY },
        ],
        false,
        "both",
      );
      for (const [side, x] of [
        ["start", exact],
        ["end", until],
      ] as const)
        await route("@timing-range-" + side + ":" + node.id, node.id, [
          { x, y: bracketY + 2 },
          { x, y: axisY + 9 },
        ]);
    } else
      await route("@timing-constraint:" + node.id, node.id, [
        { x: exact, y: axisY - 3 },
        { x: exact, y: axisY + 9 },
      ]);
    if (domain.from) {
      const from = (await store.read<ObjectRow>(["timing-object-y", domain.from], signal))!,
        to = (await store.read<ObjectRow>(["timing-object-y", domain.to!], signal))!;
      await route(
        "@timing-direction:" + node.id,
        node.id,
        [
          { x: exact, y: from.top + (to.top > from.top ? from.height : 0) },
          { x: exact, y: to.top + (to.top > from.top ? 0 : to.height) },
        ],
        true,
        true,
      );
    } else if (!point)
      await route("@timing-at:" + node.id, node.id, [
        { x: exact, y: axisY + 9 },
        { x: exact, y: plotBottom - 10 },
      ]);
  }
  return { width: right, height: bottom + 16 };
}
