import { DiagramLayoutInput, type DiagramInputNode, type DiagramInputGroup } from "./diagram-layout-input";
import type { DiagramMeasuredMember } from "./diagram-measurement";
import type { DiagramBox, DiagramPoint } from "./diagram-layout-types";
import type { DiagramEdgePaint } from "../scene/diagram-edge-scene";
import { defaultGanttPresentation, ganttTrackClosed } from "../../figures/gantt/gantt-native-state";
import { figureTicks } from "../../../shared/figures/figure-time.mjs";

type Member = (
  kind: "node" | "group",
  id: string,
  native: DiagramMeasuredMember & { x?: number; y?: number },
  box: DiagramBox,
  suppressed?: true,
) => Promise<void>;

/** Original task times and sample values are immutable. Track packing,
 * dependencies and curves stream through the shared external layout owner. */
export async function layoutPagedGantt(
  input: DiagramLayoutInput,
  signal: AbortSignal,
  member: Member,
  progress?: (completed: number, total: number) => void,
) {
  const store = input.workspace,
    header = await input.header(signal),
    axisId = (await store.read<string>(["timing-axis"], signal))!,
    axis = (await store.read<DiagramInputGroup>(["group", axisId], signal))!,
    state = header.gantt ?? defaultGanttPresentation(),
    min = state.from ?? axis.timing!.min!,
    max = state.to ?? axis.timing!.max!,
    targets = new Set(header.targets ?? []),
    nodes = (order: (string | number)[]) => input.ordered<DiagramInputNode>(order, "node", signal),
    groups = (order: string) => input.ordered<DiagramInputGroup>(order, "group", signal);
  const registerWidth = Math.max(280, Math.min(360, Math.round(header.availableWidth * 0.32)));
  let nameWidth = registerWidth,
    completed = 0;
  for await (const track of groups("timing-track-order"))
    nameWidth = Math.max(nameWidth, registerWidth + (track.timing?.depth ?? 0) * 12);
  const plotLeft = nameWidth,
    plotWidth = Math.max(560, Math.min(1400, header.availableWidth - plotLeft - 24)),
    at = (time: number) => plotLeft + ((time - min) / (max - min)) * plotWidth;
  let bottom = 42,
    right = plotLeft + plotWidth + 12,
    ordinal = 0;
  const place = async (
    kind: "node" | "group",
    value: DiagramInputNode | DiagramInputGroup,
    box: DiagramBox,
    suppressed?: true,
  ) => {
    await member(
      kind,
      value.id,
      kind === "node" ? { ...value.measure, maxWidth: `${box.width}px` } : value.measure,
      box,
      suppressed,
    );
    if (!suppressed) right = Math.max(right, box.x + box.width + 24);
    progress?.(++completed, header.counts.node + header.counts.group);
  };
  const route = async (
    id: string,
    owner: string,
    points: DiagramPoint[],
    attributes?: DiagramEdgePaint["attributes"],
  ) => {
    await store.put(
      ["route", ordinal],
      {
        id,
        ordinal: ordinal++,
        source: owner,
        target: owner,
        points,
        kind: attributes?.color ? "normal" : "weak",
        decorative: true,
        noArrow: true,
        ...(attributes ? { attributes } : {}),
      } satisfies DiagramEdgePaint,
      signal,
    );
  };
  for await (const track of groups("timing-track-order")) {
    const tasks = () => nodes(["gantt-task-order", track.id]),
      hidden = track.timing!.parent
        ? Boolean(await store.read<boolean>(["gantt-track-blocked", track.timing!.parent], signal))
        : false,
      closed = await ganttTrackClosed(state, track.id, signal);
    await store.put(["gantt-track-blocked", track.id], hidden || closed, signal);
    const headerTop = bottom,
      headerHeight = Math.max(28, track.measure.height),
      rowTop = headerTop + headerHeight;
    await place(
      "group",
      track,
      {
        x: (track.timing!.depth ?? 0) * 12,
        y: headerTop,
        labelWidth: nameWidth - (track.timing!.depth ?? 0) * 12,
        width: plotLeft + plotWidth - (track.timing!.depth ?? 0) * 12,
        height: headerHeight,
      },
      hidden && !targets.has(track.measure.key) ? true : undefined,
    );
    const summaryId = await store.read<string>(["timing-summary", track.id], signal);
    if (summaryId) {
      const summary = (await store.read<DiagramInputGroup>(["group", summaryId], signal))!,
        visible = !hidden && track.timing!.start! <= max && track.timing!.end! >= min;
      await place(
        "group",
        summary,
        visible
          ? {
              x: at(Math.max(min, track.timing!.start!)),
              y: headerTop + (headerHeight - 14) / 2,
              width: at(Math.min(max, track.timing!.end!)) - at(Math.max(min, track.timing!.start!)),
              height: 14,
            }
          : { x: 0, y: 0, width: 0, height: 0 },
        visible ? undefined : true,
      );
    }
    let rowY = rowTop;
    for await (const task of tasks()) {
      const time = task.timing!,
        active = targets.has(task.measure.key),
        visible = !hidden && !closed && time.start! <= max && time.end! >= min,
        suppressed = !visible && !active,
        identityId = (await store.read<string>(["timing-task-key", task.id], signal))!,
        identity = (await store.read<DiagramInputGroup>(["group", identityId], signal))!,
        rowHeight = Math.max(32, identity.measure.height, task.measure.height + 8),
        point = time.kind === "milestone" || time.start === time.end,
        start = at(Math.max(min, Math.min(max, time.start!))),
        end = at(Math.max(min, Math.min(max, time.end!))),
        width = point ? 10 : Math.max(2, end - start),
        x = point ? start - width / 2 : start;
      await place(
        "group",
        identity,
        {
          x: (track.timing!.depth ?? 0) * 12,
          y: rowY,
          labelWidth: nameWidth - (track.timing!.depth ?? 0) * 12,
          width: plotLeft + plotWidth - (track.timing!.depth ?? 0) * 12,
          height: rowHeight,
        },
        suppressed ? true : undefined,
      );
      await place(
        "node",
        task,
        suppressed
          ? { x: 0, y: 0, width: 0, height: 0 }
          : {
              x,
              y: rowY + (rowHeight - task.measure.height) / 2,
              width,
              height: task.measure.height,
              timeSpan: {
                left: 0,
                width,
                hidden: !visible,
                clippedStart: time.start! < min,
                clippedEnd: time.end! > max,
              },
            },
        suppressed ? true : undefined,
      );
      if (!suppressed) {
        right = Math.max(right, x + Math.max(width, task.measure.width) + 24);
        rowY += rowHeight;
      }
    }
    if (!hidden || rowY > rowTop || targets.has(track.measure.key)) bottom = rowY;
  }
  for await (const counter of groups("timing-counter-order")) {
    const time = counter.timing!,
      rowTop = bottom,
      rowHeight = Math.max(96, counter.measure.height + 12),
      y = (value: number) =>
        rowTop + rowHeight - 14 - ((value - time.low!) / (time.high! - time.low!)) * (rowHeight - 26);
    await place("group", counter, {
      x: 0,
      y: rowTop,
      labelWidth: nameWidth,
      width: plotLeft + plotWidth,
      height: rowHeight,
    });
    const plotId = (await store.read<string>(["timing-counter-plot", counter.id], signal))!,
      plot = (await store.read<DiagramInputGroup>(["group", plotId], signal))!;
    await place("group", plot, { x: plotLeft, y: rowTop, width: plotWidth, height: rowHeight });
    let previous: { id: string; point: DiagramPoint } | undefined;
    for await (const sample of nodes(["gantt-sample-order", counter.id])) {
      const point = { x: at(sample.timing!.time!), y: y(sample.timing!.value!) },
        visible = sample.timing!.time! >= min && sample.timing!.time! <= max,
        active = targets.has(sample.measure.key);
      await place(
        "node",
        sample,
        {
          x: visible ? point.x - sample.measure.width / 2 : plotLeft + plotWidth + 30,
          y: point.y - sample.measure.height / 2,
          width: sample.measure.width,
          height: sample.measure.height,
        },
        !visible && !active ? true : undefined,
      );
      if (previous && point.x >= plotLeft && previous.point.x <= plotLeft + plotWidth) {
        const before = previous.point,
          clip = (x: number) => ({
            x,
            y: before.y + ((point.y - before.y) * (x - before.x)) / (point.x - before.x),
          });
        await route(
          "@gantt-sample-line:" + previous.id,
          sample.id,
          [clip(Math.max(plotLeft, before.x)), clip(Math.min(plotLeft + plotWidth, point.x))],
          { color: "source" },
        );
      }
      previous = { id: sample.id, point };
    }
    bottom += rowHeight;
  }
  await place("group", axis, { x: 10, y: 12, width: axis.measure.width, height: axis.measure.height });
  const plotId = (await store.read<string>(["timing-time-plot"], signal))!,
    plot = (await store.read<DiagramInputGroup>(["group", plotId], signal))!;
  await place("group", plot, { x: plotLeft, y: 42, width: plotWidth, height: Math.max(32, bottom - 42) });
  for await (const tick of groups("timing-tick-order")) {
    const time = figureTicks(min, max, axis.timing!.unit)[tick.timing!.ordinal!];
    if (time === undefined) {
      await place("group", tick, { x: 0, y: 0, width: 0, height: 0 }, true);
      continue;
    }
    const x = at(time),
      own = tick.measure;
    await place("group", tick, {
      x: time === min ? x : time === max ? x - own.width : x - own.width / 2,
      y: 12,
      width: own.width,
      height: own.height,
    });
    await route("@gantt-grid:" + tick.id, tick.id, [
      { x, y: 36 },
      { x, y: bottom },
    ]);
  }
  await route("@gantt-ruler", axis.id, [
    { x: 0, y: 40 },
    { x: plotLeft + plotWidth, y: 40 },
  ]);
  const ticks = figureTicks(min, max, axis.timing!.unit);
  for (let i = 1; i < ticks.length; i++)
    for (let part = 1; part < 5; part++) {
      const x = at(ticks[i - 1] + ((ticks[i] - ticks[i - 1]) * part) / 5);
      await route("@gantt-minor:" + i + ":" + part, axis.id, [
        { x, y: 35 },
        { x, y: 40 },
      ]);
    }
  // Authored prerequisites remain addressable records and task-side identifiers.
  // Time tracks do not paint cross-track dependency wires.
  return { width: right, height: bottom };
}
