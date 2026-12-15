import { DiagramLayoutInput, type DiagramInputNode, type DiagramInputGroup } from "./diagram-layout-input";
import type { DiagramMeasuredMember } from "./diagram-measurement";
import type { DiagramBox } from "./diagram-layout-types";
import type { DiagramEdgePaint } from "../scene/diagram-edge-scene";
import { logicalDirectoryCache } from "../../logical/logical-range";

type Track = { at: number; size: number };
type Flow = {
  kind: string;
  id: string;
  x: number;
  width: number;
  height: number;
  headerHeight?: number;
  bodyWidth?: number;
  bodyHeight?: number;
  cellsWidth?: number;
  bracketWidth?: number;
};
type Member = (
  kind: "node" | "group",
  id: string,
  native: DiagramMeasuredMember & { x?: number; y?: number },
  box: DiagramBox,
) => Promise<void>;

/** Native sizes reduce into external row/column tracks. Only the current
 * reduction key and operand are resident, even for a single huge matrix. */
export async function layoutPagedGmatrix(
  input: DiagramLayoutInput,
  signal: AbortSignal,
  member: Member,
  progress?: (completed: number, total: number) => void,
) {
  const store = input.workspace,
    header = await input.header(signal);
  const reduce = async (table: string, output: string, dimensions: number, minimum = 0) => {
    let prior: (string | number)[] | undefined,
      size = minimum;
    const flush = async () => {
      if (prior) await store.put([output, ...prior], size, signal);
    };
    for await (const { key, value } of store.entries<number>([table], signal)) {
      const current = key.slice(1, dimensions + 1);
      if (!prior || current.some((part, index) => part !== prior![index])) {
        await flush();
        prior = current;
        size = minimum;
      }
      size = Math.max(size, value);
    }
    await flush();
  };
  await reduce("gm-col-cell", "gm-column-size", 2, 26);
  await reduce("gm-row-member", "gm-row-size", 2, 24);
  await reduce("gm-meaning-width", "gm-meaning-size", 1);
  await reduce("gm-detail-width", "gm-detail-size", 1);
  const prefix = async (axis: string, gap: number) => {
    let flow: string | number | undefined,
      end = 0;
    const flush = async () => {
      if (flow !== undefined)
        await store.put(["gm-" + axis + "-extent", flow], Math.max(0, end - gap), signal);
    };
    for await (const { key, value: size } of store.entries<number>(["gm-" + axis + "-size"], signal)) {
      if (key[1] !== flow) {
        await flush();
        flow = key[1];
        end = 0;
      }
      await store.put(["gm-" + axis + "-at", flow!, key[2]], { at: end, size }, signal);
      end += size + gap;
    }
    await flush();
  };
  await prefix("column", 14);
  await prefix("row", 6);
  let x = 24,
    height = 0,
    headerHeight = 0,
    bodyHeight = 0;
  for await (const { key, value } of store.entries<{ kind: string; id: string }>(["gm-flow"], signal)) {
    const flow = key[1];
    let box: Flow;
    if (value.kind === "operator") {
      const node = (await store.read<DiagramInputNode>(["node", value.id], signal))!;
      box = { ...value, x, width: node.measure.width, height: node.measure.height };
    } else {
      const group = (await store.read<DiagramInputGroup>(["group", value.id], signal))!,
        cellsWidth = (await store.read<number>(["gm-column-extent", flow], signal))!,
        bodyHeight = (await store.read<number>(["gm-row-extent", flow], signal))!,
        detail = await store.read<number>(["gm-detail-size", flow], signal),
        meaning = await store.read<number>(["gm-meaning-size", flow], signal),
        bracketWidth = 12 + cellsWidth + Math.max(12, detail ? detail + 8 : 0),
        bodyWidth = bracketWidth + (meaning ? meaning + 10 : 0);
      box = {
        ...value,
        x,
        width: Math.max(bodyWidth, group.measure.width),
        height: group.measure.height + bodyHeight + 15,
        headerHeight: group.measure.height,
        bodyWidth,
        bodyHeight,
        cellsWidth,
        bracketWidth,
      };
    }
    await store.put(["gm-placement", flow], box, signal);
    headerHeight = Math.max(headerHeight, box.headerHeight ?? 0);
    bodyHeight = Math.max(bodyHeight, box.bodyHeight ?? box.height);
    height = headerHeight + 20 + bodyHeight;
    x += box.width + 18;
  }
  let completed = 0,
    ordinal = 0;
  const total = header.counts.node + header.counts.group;
  let currentFlow: { flow: number; box: Flow } | undefined;
  const placement = async (flow: number) => {
    if (currentFlow?.flow !== flow)
      currentFlow = { flow, box: (await store.read<Flow>(["gm-placement", flow], signal))! };
    const box = currentFlow.box,
      y = 24 + headerHeight - (box.headerHeight ?? 0);
    return {
      ...box,
      y,
      bodyX: box.x + (box.width - (box.bodyWidth ?? 0)) / 2,
      bodyY: 24 + headerHeight + 20 + (bodyHeight - (box.bodyHeight ?? box.height)) / 2,
    };
  };
  const track = async (axis: "row" | "column", flow: number, index: number): Promise<Track> => {
    signal.throwIfAborted();
    // These tracks are closed before placement. Repeated cells share the
    // existing byte-budgeted directory cache, scoped to this private producer.
    const key = JSON.stringify(["gm-track", store.namespace, axis, flow, index]),
      known = logicalDirectoryCache.getValue<Track>(key);
    if (known) return known;
    const value = (await store.read<Track>(["gm-" + axis + "-at", flow, index], signal))!;
    logicalDirectoryCache.putValue(key, value, (key.length + JSON.stringify(value).length) * 2);
    return value;
  };
  for await (const node of input.ordered<DiagramInputNode>("node-order", "node", signal)) {
    const domain = node.gmatrix!,
      own = node.measure,
      box = await placement(domain.flow);
    let left: number, top: number;
    if (domain.kind === "operator") {
      left = box.x;
      top = box.bodyY;
    } else {
      const row = await track("row", domain.flow, domain.row!);
      top = box.bodyY + row.at;
      if (domain.kind === "cell") {
        const column = await track("column", domain.flow, domain.column!);
        left = box.bodyX + 12 + column.at + (column.size - own.width) / 2;
        top += (row.size - own.height) / 2;
      } else if (domain.kind === "meaning") left = box.bodyX + box.bracketWidth! + 10;
      else {
        left = box.bodyX + 12 + box.cellsWidth! + 2;
        top += 3;
      }
    }
    await member("node", node.id, own, { x: left, y: top, width: own.width, height: own.height });
    progress?.(++completed, total);
  }
  for await (const group of input.ordered<DiagramInputGroup>("group-order", "group", signal)) {
    const domain = group.gmatrix!,
      own = group.measure,
      box = await placement(domain.flow);
    if (domain.kind === "matrix") {
      await member("group", group.id, own, {
        x: box.x + (box.width - own.width) / 2,
        y: box.y,
        width: own.width,
        height: own.height,
      });
      const left = box.bodyX,
        right = left + box.bracketWidth!,
        top = box.bodyY - 5,
        bottom = box.bodyY + box.bodyHeight! + 5;
      for (const [side, points] of [
        [
          "left",
          [
            { x: left + 7, y: top },
            { x: left, y: top },
            { x: left, y: bottom },
            { x: left + 7, y: bottom },
          ],
        ],
        [
          "right",
          [
            { x: right - 7, y: top },
            { x: right, y: top },
            { x: right, y: bottom },
            { x: right - 7, y: bottom },
          ],
        ],
      ] as const)
        await store.put(
          ["route", ordinal],
          {
            id: "@matrix-bracket:" + domain.flow + ":" + side,
            ordinal: ordinal++,
            source: group.id,
            target: group.id,
            kind: "normal",
            noArrow: true,
            decorative: true,
            points: [...points],
          } satisfies DiagramEdgePaint,
          signal,
        );
    } else {
      const row = await track("row", domain.flow, domain.row!);
      await member("group", group.id, own, {
        x: box.bodyX + 12,
        y: box.bodyY + row.at,
        width: box.cellsWidth!,
        height: row.size,
      });
    }
    progress?.(++completed, total);
  }
  return { width: x + 6, height: height + 48 };
}
