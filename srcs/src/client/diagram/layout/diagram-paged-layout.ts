import { FigureRouteChannels } from "../../figures/figure-route-channels";
import { shapeBoundary, routeFigureEdge } from "../../../shared/figures/figure-geometry.mjs";
import { layoutAnalytic } from "../../../shared/figures/analytic-layout.mjs";
import { planRelationLabelsAsync } from "../../../shared/figures/relation-label-layout.mjs";
import { logicalDirectoryCache } from "../../logical/logical-range";
import { cachedDiagramPartition } from "./diagram-layout-cache";
import {
  DiagramLayoutInput,
  type DiagramInputReference,
  type DiagramInputHeader,
  type DiagramInputNode,
  type DiagramInputGroup,
  type DiagramInputEdge,
} from "./diagram-layout-input";
import { FigureSpatialPages } from "../../figures/figure-spatial-pages";
import { FigurePagedLabelIndex } from "../../figures/figure-spatial-forest";
import { DiagramEdgeScene, type DiagramEdgePaint } from "../scene/diagram-edge-scene";
import {
  DiagramMemberScene,
  routeClearTitleX,
  type DiagramMemberPaint,
  type DiagramMemberSnapshot,
} from "../scene/diagram-member-scene";
import type { FigureSpatialSnapshot } from "../../figures/figure-spatial-pages";
import type { DiagramMeasuredMember } from "./diagram-measurement";
import { layoutPagedFishbone } from "./diagram-fishbone-layout";
import { layoutPagedGmatrix } from "./diagram-gmatrix-layout";
import { layoutPagedGauge } from "./diagram-gauge-layout";
import { layoutPagedQuadrant } from "./diagram-quadrant-layout";
import { layoutPagedTiming } from "./diagram-timing-layout";
import { layoutPagedGantt } from "./diagram-gantt-layout";
import type {
  DiagramBox as Box,
  DiagramPoint as Point,
  DiagramLayoutRequest,
  DiagramLayoutResult,
} from "./diagram-layout-types";

type Frame = Box & {
  id: number;
  children: number[];
  parent?: number;
  worldX: number;
  worldY: number;
  nodeId?: string;
  shape?: string;
  interface?: boolean;
  outlineOnly?: true;
  groupId?: string;
  native?: DiagramMeasuredMember;
  title?: Box;
};
type Member = Omit<DiagramMemberPaint, "focusFrom">;
export type DiagramLayoutProgress = { phase: string; completed: number; total?: number };
export type DiagramPagedResult = {
  width: number;
  height: number;
  layout: NonNullable<DiagramLayoutResult["layout"]>;
  edges: FigureSpatialSnapshot;
  members: DiagramMemberSnapshot;
  firstNode?: Point;
  nearOrigin: boolean;
  phases: Record<string, number>;
};
type Options = {
  signal: AbortSignal;
  runtime?: string;
  progress?: (value: DiagramLayoutProgress) => void;
};
const NODE_BUDGET = 32,
  EDGE_BUDGET = 96,
  STRUCTURE_NODE_BUDGET = 256,
  STRUCTURE_EDGE_BUDGET = 128;
type WholeStructure = {
  width: number;
  height: number;
  boxes: (Box & { id: string; mark: string; interfaceEnd?: true; heading?: Box })[];
  lines: { id: string; points: Point[]; label?: Box }[];
};

/** Translate one complete placement so its ink starts at the origin. */
function normalized<T extends { boxes: Box[]; points: Point[] }>(scene: T) {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const box of scene.boxes) {
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.width);
    bottom = Math.max(bottom, box.y + box.height);
  }
  for (const point of scene.points) {
    left = Math.min(left, point.x);
    top = Math.min(top, point.y);
    right = Math.max(right, point.x);
    bottom = Math.max(bottom, point.y);
  }
  if (!Number.isFinite(left)) left = top = right = bottom = 0;
  for (const value of [...scene.boxes, ...scene.points]) {
    value.x -= left;
    value.y -= top;
  }
  return { width: right - left, height: bottom - top };
}

/** Fixed producer batches share one storage read without changing authored
 * route/label order or retaining the full relation set. */
async function* batches<T>(source: AsyncIterable<T>): AsyncGenerator<T[]> {
  let batch: T[] = [];
  for await (const row of source) {
    batch.push(row);
    if (batch.length === 32) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

/** The global phase retains one bounded ELK task, current ancestor paths and
 * paged work records. Complete models, Frame trees and Result arrays never
 * cross the Worker boundary or become the live controller's working set. */
class PagedPartitionLayout {
  private input: DiagramLayoutInput;
  private header!: DiagramInputHeader;
  private nextFrame = 0;
  private nextList = 0;
  private channels?: FigureRouteChannels;
  private work: NonNullable<DiagramLayoutResult["layout"]> = {
    kind: "partitioned",
    tasks: 0,
    reused: 0,
    maxNodes: 0,
    maxEdges: 0,
  };
  private lastProgress = { phase: "", completed: -64 };
  /** One complete placement already wrote final members, routes and labels. */
  private whole = false;

  constructor(
    reference: DiagramInputReference,
    private layout: (request: DiagramLayoutRequest) => Promise<DiagramLayoutResult>,
    private options: Options,
  ) {
    this.input = new DiagramLayoutInput(reference);
  }
  private get store() {
    return this.input.workspace;
  }
  private get signal() {
    return this.options.signal;
  }
  private progress(phase: string, completed: number, total?: number) {
    if (
      phase === this.lastProgress.phase &&
      completed - this.lastProgress.completed < 64 &&
      completed !== total
    )
      return;
    this.lastProgress = { phase, completed };
    this.options.progress?.({ phase, completed, ...(total === undefined ? {} : { total }) });
  }
  private frameKey(id: number) {
    return "diagram-work-frame:" + this.store.namespace + ":" + id;
  }
  private async save(frame: Frame) {
    await this.store.put(["frame", frame.id], frame, this.signal);
    logicalDirectoryCache.putValue(this.frameKey(frame.id), frame, JSON.stringify(frame).length * 2);
  }
  private async frames(ids: number[]): Promise<Frame[]> {
    const result = ids.map((id) => logicalDirectoryCache.getValue<Frame>(this.frameKey(id))),
      missing = ids.flatMap((id, index) => (result[index] ? [] : [{ id, index }]));
    if (missing.length) {
      const values = await this.store.readMany<Frame>(
        missing.map(({ id }) => ["frame", id]),
        this.signal,
      );
      missing.forEach(({ id, index }, at) => {
        const value = values[at];
        if (!value) throw Error("图形布局分区记录缺失");
        result[index] = value;
        logicalDirectoryCache.putValue(this.frameKey(id), value, JSON.stringify(value).length * 2);
      });
    }
    return result as Frame[];
  }
  private async frame(id: number): Promise<Frame> {
    return (await this.frames([id]))[0];
  }
  private async create(width: number, height: number, children: number[]): Promise<Frame> {
    const value: Frame = { id: this.nextFrame++, x: 0, y: 0, width, height, children, worldX: 0, worldY: 0 };
    await this.save(value);
    return value;
  }
  private async *ids(prefix: (string | number)[]): AsyncGenerator<number> {
    for await (const { value } of this.store.entries<number>(prefix, this.signal)) yield value;
  }
  private async *nodeIds(prefix: (string | number)[]): AsyncGenerator<number> {
    for await (const { key } of this.store.entries<string>(prefix, this.signal)) yield key.at(-1) as number;
  }
  private async *ordered<T>(order: string, table: string): AsyncGenerator<T> {
    yield* this.input.ordered<T>(order, table, this.signal);
  }
  private async combine(ids: number[]): Promise<number> {
    if (ids.length === 1) return ids[0];
    const children = await this.frames(ids),
      edges: DiagramLayoutRequest["spec"]["edges"] = [],
      names = new Map(children.map((child, i) => [child.nodeId, "@" + i]));
    if (children.every((child) => child.nodeId !== undefined)) {
      const pairs = new Set<string>();
      for (const child of children) {
        for await (const { value: target } of this.store.entries<string>(
          ["outgoing", child.nodeId!],
          this.signal,
        )) {
          if (edges.length === EDGE_BUDGET) break;
          if (!names.has(target)) continue;
          const source = names.get(child.nodeId)!,
            destination = names.get(target)!,
            pair = source + ":" + destination;
          if (pairs.has(pair)) continue;
          pairs.add(pair);
          edges.push({ id: "@edge:" + edges.length, source, target: destination });
        }
        if (edges.length === EDGE_BUDGET) break;
      }
    } else
      for (let i = 1; i < children.length; i++)
        edges.push({ id: "@order:" + i, source: "@" + (i - 1), target: "@" + i });
    const request: DiagramLayoutRequest = {
      type: "layout",
      requestId: 0,
      layoutRuntime: this.options.runtime,
      availableWidth: this.header.availableWidth,
      spec: {
        profile: "statechart",
        direction: this.header.direction,
        nodes: children.map((child, i) => ({
          id: "@" + i,
          ...(!this.header.domain &&
          this.header.profile === "statechart" &&
          (child.nodeId === "start" || child.nodeId === "end")
            ? { boundary: child.nodeId }
            : {}),
        })),
        groups: [],
        edges,
      },
      nodes: children.map((child, i) => ({ id: "@" + i, width: child.width, height: child.height })),
      labels: [],
      groupLabels: [],
    };
    const result = await this.task(request, () => this.layout(request), children.length, edges.length);
    const parent = await this.create(result.width, result.height, ids),
      positions = new Map(result.nodes.map((node) => [node.id, node]));
    for (let i = 0; i < children.length; i++) {
      const child = children[i],
        position = positions.get("@" + i)!;
      child.x = position.x;
      child.y = position.y;
      child.parent = parent.id;
      await this.save(child);
    }
    return parent.id;
  }
  /** One bounded placement task, reused across reloads by its exact input. */
  private async task<T>(key: unknown, compute: () => Promise<T>, nodes: number, edges: number): Promise<T> {
    let computed = false;
    const run = () => {
      computed = true;
      return compute();
    };
    const result = this.options.runtime ? await cachedDiagramPartition(key, run) : await run();
    this.work.tasks++;
    if (!computed) this.work.reused++;
    this.work.maxNodes = Math.max(this.work.maxNodes, nodes);
    this.work.maxEdges = Math.max(this.work.maxEdges, edges);
    this.progress("placing", this.work.tasks);
    return result;
  }
  private async compose(
    input: AsyncIterable<number>,
    combine: (ids: number[]) => Promise<number> = (ids) => this.combine(ids),
  ): Promise<number | undefined> {
    let source = input;
    for (;;) {
      const list = this.nextList++;
      let batch: number[] = [],
        count = 0,
        last: number | undefined;
      const close = async () => {
        last = await combine(batch);
        batch = [];
        await this.store.put(["layout-list", list, count++], last, this.signal);
      };
      for await (const id of source) {
        batch.push(id);
        if (batch.length === NODE_BUDGET) await close();
      }
      if (batch.length) await close();
      if (count < 2) return last;
      source = this.ids(["layout-list", list]);
    }
  }
  private async align(
    ids: number[],
    direction: "right" | "down",
    gap: number,
    wrapSingle = false,
  ): Promise<number> {
    if (ids.length === 1 && !wrapSingle) return ids[0];
    const children = await this.frames(ids);
    let width = 0,
      height = 0;
    for (const child of children) {
      child.x = direction === "right" ? width + 24 : 24;
      child.y = direction === "down" ? height + 24 : 24;
      if (direction === "right") {
        width += child.width + gap;
        height = Math.max(height, child.height);
      } else {
        height += child.height + gap;
        width = Math.max(width, child.width);
      }
    }
    if (direction === "right") width -= gap;
    else height -= gap;
    // Ancestor routing uses every side of this frame as an exit. Keep the
    // vertical corridor too: a child touching the top/bottom boundary covers
    // that exit and makes an otherwise valid cross-container edge impossible.
    const parent = await this.create(width + 48, height + 48, ids);
    for (const child of children) {
      child.parent = parent.id;
      await this.save(child);
    }
    return parent.id;
  }

  /** Authored event roles remain rows and authored stages remain columns.
   * Only fixed row summaries and one stage's frame paths are resident. The
   * same bounded corridor/routing and complete native member producer follows. */
  private async eventCell(stage: number, role: string, gap: number): Promise<number | undefined> {
    const prefix = ["event-stage-node", stage, role],
      members = () => this.ids(prefix);
    let count = 0,
      cellWidth = 0;
    for await (const id of members()) {
      count++;
      cellWidth = Math.max(cellWidth, (await this.frame(id)).width);
    }
    await this.store.put(["event-cell-count", stage, role], count, this.signal);
    if (count < 5) return this.compose(members(), (ids) => this.align(ids, "down", gap));
    const columns = Math.min(8, Math.ceil(Math.sqrt(count))),
      alignRow = async (ids: number[]) => {
        const children = await this.frames(ids),
          height = Math.max(...children.map((child) => child.height)),
          parent = await this.create(columns * cellWidth + (columns - 1) * 96 + 96, height, ids);
        for (let at = 0; at < children.length; at++) {
          const child = children[at];
          child.x = 48 + at * (cellWidth + 96);
          child.y = 0;
          child.parent = parent.id;
          await this.save(child);
        }
        return parent.id;
      };
    await this.store.put(["event-cell-width", stage, role], cellWidth, this.signal);
    const rows = async function* () {
      let row: number[] = [];
      for await (const id of members()) {
        row.push(id);
        if (row.length === columns) {
          yield await alignRow(row);
          row = [];
        }
      }
      if (row.length) yield await alignRow(row);
    };
    const id = (await this.compose(rows(), (ids) => this.align(ids, "down", Math.max(152, gap * 2 + 56))))!;
    const frame = await this.frame(id);
    for (const child of await this.frames(frame.children)) {
      child.y += 40;
      await this.save(child);
    }
    frame.height += 80;
    await this.save(frame);
    await this.store.put(["event-cell-frame", stage, role], id, this.signal);
    return id;
  }

  private async eventTree(): Promise<Frame> {
    const roles: string[] = [],
      baseHeights: number[] = [];
    let roleWidth = 0;
    for (const role of ["trigger", "command", "event", "view"]) {
      const caption = await this.store.read<DiagramInputGroup>(["group", "@event-role:" + role], this.signal);
      if (!caption) continue;
      roles.push(role);
      baseHeights.push(caption.measure.height + 10);
      roleWidth = Math.max(roleWidth, caption.measure.width + 12);
    }
    let stageCount = 0;
    for await (const row of this.store.entries<boolean>(["event-stage-order"], this.signal))
      if (row.value) stageCount++;
    const gap = 48,
      bandSize = stageCount > 6 ? 3 : Math.max(1, stageCount);
    let rowGap = 28,
      ordinal = 0;
    for await (const size of this.ordered<DiagramMeasuredMember>("label-order", "label"))
      rowGap = Math.max(rowGap, size.height + 18);
    // A role is one horizontal reading row across all phase bands. Each cell
    // supplies its content height; grouping must not add implicit padding to
    // only the phases that happen to contain several nodes.
    const roleHeights = [...baseHeights];
    for await (const { key } of this.store.entries<boolean>(["event-stage-order"], this.signal)) {
      const stage = key.at(-1) as number,
        band = Math.floor(ordinal / bandSize),
        rows: (number | null)[] = [],
        heights = (await this.store.read<number[]>(["event-band-heights", band], this.signal)) ?? [
          ...baseHeights,
        ];
      let width = 120;
      for (let at = 0; at < roles.length; at++) {
        const id = await this.eventCell(stage, roles[at], rowGap);
        rows.push(id ?? null);
        if (id !== undefined) {
          const frame = await this.frame(id);
          width = Math.max(width, frame.width);
          heights[at] = Math.max(heights[at], frame.height + 8);
          roleHeights[at] = Math.max(roleHeights[at], heights[at]);
        }
      }
      await this.store.put(["event-stage-frame", stage], { rows, width }, this.signal);
      await this.store.put(["event-band-heights", band], heights, this.signal);
      await this.store.put(["event-band-stages", band, ordinal++], stage, this.signal);
    }
    for await (const { key } of this.store.entries<number[]>(["event-band-heights"], this.signal)) {
      const band = key.at(-1) as number,
        heights = roleHeights;
      for await (const { key: column, value: stage } of this.store.entries<number>(
        ["event-band-stages", band],
        this.signal,
      )) {
        const value = (await this.store.read<{ rows: (number | null)[]; width: number }>(
            ["event-stage-frame", stage],
            this.signal,
          ))!,
          caption = (await this.store.read<DiagramInputGroup>(
            ["group", "@event-stage:" + stage],
            this.signal,
          ))!,
          children = await this.frames(value.rows.filter((id): id is number => id !== null));
        let y = 42,
          next = 0;
        for (let at = 0; at < roles.length; at++) {
          if (value.rows[at] !== null) {
            const child = children[next++];
            child.x = 12 + (value.width - child.width) / 2;
            child.y = y + (heights[at] - child.height) / 2;
          }
          y += heights[at] + rowGap;
        }
        const frame = await this.create(
          Math.max(value.width + 24, caption.measure.x + caption.measure.width + 12),
          y - rowGap + 12,
          children.map((child) => child.id),
        );
        frame.groupId = caption.id;
        frame.native = caption.measure;
        frame.title = {
          x: caption.measure.x,
          y: caption.measure.y,
          width: frame.width - caption.measure.x - 14,
          height: caption.measure.height,
        };
        for (const child of children) {
          child.parent = frame.id;
          await this.save(child);
        }
        await this.save(frame);
        await this.store.put(["event-band-columns", band, column.at(-1)!], frame.id, this.signal);
      }
      const columns = (await this.compose(this.ids(["event-band-columns", band]), (ids) =>
          this.align(ids, "right", gap, true),
        ))!,
        grid = await this.frame(columns),
        root = await this.create(grid.width + roleWidth, grid.height, [grid.id]);
      grid.x = roleWidth;
      grid.parent = root.id;
      await this.save(grid);
      let y = 58;
      for (let at = 0; at < roles.length; at++) {
        const caption = (await this.store.read<DiagramInputGroup>(
            ["group", "@event-role:" + (band ? band + ":" : "") + roles[at]],
            this.signal,
          ))!,
          frame = await this.create(root.width - 24, heights[at] + rowGap - 8, []);
        frame.x = 12;
        frame.y = y;
        frame.parent = root.id;
        frame.groupId = caption.id;
        frame.native = caption.measure;
        frame.title = {
          x: 0,
          y: (heights[at] - caption.measure.height) / 2,
          width: caption.measure.width,
          height: caption.measure.height,
        };
        root.children.push(frame.id);
        await this.save(frame);
        y += heights[at] + rowGap;
      }
      await this.save(root);
      await this.store.put(["event-bands", band], root.id, this.signal);
    }
    const root = await this.compose(this.ids(["event-bands"]), (ids) => this.align(ids, "right", gap));
    if (root === undefined) throw Error("事件模型没有阶段节点");
    return this.frame(root);
  }

  private async structureTree(): Promise<Frame> {
    const members = async function* (this: PagedPartitionLayout, owner: string): AsyncGenerator<number> {
      for await (const { value } of this.store.entries<{ kind: "node" | "group"; id: string }>(
        ["structure-members", owner],
        this.signal,
      )) {
        const id = await this.store.read<number>(
          [value.kind === "node" ? "node-frame" : "structure-group-frame", value.id],
          this.signal,
        );
        if (id === undefined) throw Error("结构对象的包含记录缺失");
        yield id;
      }
    };
    // Parent declarations precede descendants in the accepted domain. Reverse
    // order closes each enclosure after its children; each compose frontier
    // retains at most NODE_BUDGET frames regardless of sibling count or depth.
    for await (const group of this.ordered<DiagramInputGroup>("structure-group-reverse", "group")) {
      const bodyId = await this.compose(members.call(this, group.id), (ids) => this.align(ids, "down", 28));
      if (bodyId === undefined) throw Error("结构对象没有原始标题");
      const body = await this.frame(bodyId),
        enclosure = await this.create(body.width + 48, body.height + 48, [body.id]);
      enclosure.groupId = group.id;
      enclosure.native = group.measure;
      enclosure.outlineOnly = true;
      body.x = 24;
      body.y = 24;
      body.parent = enclosure.id;
      await this.save(body);
      await this.save(enclosure);
      await this.store.put(["structure-group-frame", group.id], enclosure.id, this.signal);
    }
    const bodyId = await this.compose(members.call(this, ""), (ids) => this.align(ids, "right", 80));
    if (bodyId === undefined) throw Error("结构交互图没有原始对象");
    const body = await this.frame(bodyId),
      root = await this.create(body.width + 48, body.height + 48, [body.id]);
    body.x = body.y = 24;
    body.parent = root.id;
    await this.save(body);
    return root;
  }

  /** A figure within one bounded task keeps the complete hierarchical
   * placement, shared ports and label-aware routing of a single layered pass.
   * Partition composition is only for figures beyond that working set. */
  private async wholeGraph(): Promise<Frame | undefined> {
    const { counts, profile } = this.header;
    if (counts.node > NODE_BUDGET || counts.edge > EDGE_BUDGET) return;
    if (profile !== "topology" && counts.group) return;
    const nodes: DiagramInputNode[] = [],
      groups: DiagramInputGroup[] = [],
      edges: DiagramInputEdge[] = [];
    for await (const node of this.ordered<DiagramInputNode>("node-order", "node")) nodes.push(node);
    for await (const group of this.ordered<DiagramInputGroup>("group-order", "group")) groups.push(group);
    for await (const { value } of this.store.entries<DiagramInputEdge>(["edge"], this.signal))
      edges.push(value);
    const labels = await this.store.readMany<DiagramMeasuredMember>(
        edges.map((edge) => ["label", edge.id]),
        this.signal,
      ),
      known = new Set(groups.map((group) => group.id));
    const request: DiagramLayoutRequest = {
      type: "layout",
      requestId: 0,
      layoutRuntime: this.options.runtime,
      availableWidth: this.header.availableWidth,
      spec: {
        profile,
        direction: this.header.direction,
        nodes: nodes.map((node) => ({
          id: node.id,
          ...(node.groupId && known.has(node.groupId) ? { groupId: node.groupId } : {}),
        })),
        groups: groups.map((group) => ({
          id: group.id,
          nodeIds: nodes.filter((node) => node.groupId === group.id).map((node) => node.id),
        })),
        edges: edges.map((edge) => ({ id: edge.id, source: edge.source, target: edge.target })),
      },
      nodes: nodes.map((node) => ({ id: node.id, width: node.measure.width, height: node.measure.height })),
      labels: edges.flatMap((edge, at) =>
        labels[at] ? [{ id: edge.id, width: labels[at]!.width, height: labels[at]!.height }] : [],
      ),
      groupLabels: groups.map((group) => ({
        id: group.id,
        x: group.measure.x,
        y: group.measure.y,
        width: group.measure.width,
        height: group.measure.height,
      })),
    };
    const result = await this.task(request, () => this.layout(request), nodes.length, edges.length),
      placedNodes = new Map(result.nodes.map((node) => [node.id, node])),
      placedGroups = new Map(result.groups.map((group) => [group.id, group])),
      routes = new Map(result.edges.map((edge) => [edge.id, edge]));
    if (
      nodes.some((node) => !placedNodes.has(node.id)) ||
      groups.some((group) => !placedGroups.has(group.id)) ||
      edges.some((edge) => !routes.get(edge.id)?.points.length)
    )
      return;
    const size = normalized({
      boxes: [
        ...result.nodes,
        ...result.groups,
        ...result.edges.flatMap((edge) => (edge.label ? [edge.label] : [])),
      ],
      points: result.edges.flatMap((edge) => edge.points),
    });
    for (const node of nodes) {
      const { x, y, width, height } = placedNodes.get(node.id)!;
      await this.member("node", node.id, node.measure, { x, y, width, height });
    }
    const paths = result.edges.map((edge) => edge.points),
      edgeLabels = result.edges.flatMap((edge) => (edge.label ? [edge.label] : []));
    for (const group of groups) {
      const { x, y, width, height } = placedGroups.get(group.id)!,
        title = group.measure,
        inset = routeClearTitleX({ x, y, width, height }, title, paths, edgeLabels);
      await this.member(
        "group",
        group.id,
        { ...title, titleShift: inset - title.x },
        { x, y, width, height },
      );
      await this.store.put(
        ["group-title", title.ordinal],
        { x: x + inset, y: y + title.y, width: title.width, height: title.height },
        this.signal,
      );
    }
    for (let at = 0; at < edges.length; at++) {
      const edge = edges[at],
        { points, label } = routes.get(edge.id)!;
      await this.store.put(
        ["route", edge.ordinal],
        { ...edge, points, ...(label ? { label } : {}) } satisfies DiagramEdgePaint,
        this.signal,
      );
      if (label && labels[at]) await this.member("label", edge.id, labels[at]!, label);
    }
    this.whole = true;
    return this.create(size.width, size.height, []);
  }

  /** Structure interaction figures keep the domain placement they were
   * designed with: object enclosures stacked beside their interface banks,
   * declared reading order across rows, and separately routed wires. */
  private async wholeStructure(): Promise<Frame | undefined> {
    const { counts } = this.header;
    if (counts.node > STRUCTURE_NODE_BUDGET || counts.edge > STRUCTURE_EDGE_BUDGET) return;
    const nodes: DiagramInputNode[] = [],
      groups = new Map<string, DiagramInputGroup>(),
      edges: DiagramInputEdge[] = [];
    for await (const node of this.ordered<DiagramInputNode>("node-order", "node")) nodes.push(node);
    for await (const group of this.ordered<DiagramInputGroup>("group-order", "group"))
      groups.set(group.id, group);
    for await (const { value } of this.store.entries<DiagramInputEdge>(["edge"], this.signal))
      edges.push(value);
    nodes.sort((a, b) => a.structure!.ordinal - b.structure!.ordinal);
    const owner = new Map<string, string>(),
      container = new Map<string, string>();
    for (const node of nodes) {
      const group = node.groupId ? groups.get(node.groupId) : undefined;
      if (group && group.structure?.ordinal === node.structure!.ordinal) {
        owner.set(group.id, node.id);
        container.set(node.id, group.id);
      }
    }
    const parentOf = (node: DiagramInputNode) => {
      if (!node.groupId) return undefined;
      if (container.has(node.id)) {
        const parent = groups.get(node.groupId)!.structure?.parent;
        return parent ? owner.get(parent) : undefined;
      }
      return owner.get(node.groupId);
    };
    const labels = await this.store.readMany<DiagramMeasuredMember>(
        edges.map((edge) => ["label", edge.id]),
        this.signal,
      ),
      measures: Record<string, { width: number; height: number }> = {};
    for (const node of nodes)
      measures["node:" + node.id] = {
        width: node.measure.width,
        height: node.measure.height,
      };
    edges.forEach((edge, at) => {
      if (labels[at]) measures["label:" + edge.id] = { width: labels[at]!.width, height: labels[at]!.height };
    });
    const model = {
        dialect: "structure",
        nodes: nodes.map((node) => ({
          id: node.id,
          type: node.structure!.kind,
          ...(parentOf(node) ? { parent: parentOf(node) } : {}),
          label: "",
          attributes: {},
        })),
        edges: edges.map((edge, at) => ({
          id: edge.id,
          source: edge.source,
          target: edge.target,
          label: labels[at] ? edge.id : "",
        })),
      },
      available = this.header.availableWidth;
    const compute = async (): Promise<WholeStructure | null> => {
      try {
        const scene = layoutAnalytic(model, { available, measures });
        return {
          width: scene.width,
          height: scene.height,
          boxes: scene.boxes.map((box: any) => ({
            id: box.item.id,
            mark: box.mark,
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
            ...(box.heading ? { heading: box.heading } : {}),
            ...(box.portAnchorOffset ? { interfaceEnd: true as const } : {}),
          })),
          lines: scene.lines.map((line: any) => ({
            id: line.item.id,
            points: line.points,
            ...(line.labelBox
              ? {
                  label: {
                    x: line.labelBox.x,
                    y: line.labelBox.y,
                    width: line.labelBox.width,
                    height: line.labelBox.height,
                    leader: line.labelBox.leader,
                  },
                }
              : {}),
          })),
        };
      } catch {
        // No complete route exists; the bounded enclosure tree still places it.
        return null;
      }
    };
    const scene = await this.task(
      { kind: "structure", model, measures, available, runtime: this.options.runtime },
      compute,
      nodes.length,
      edges.length,
    );
    if (!scene) return;
    const lines = new Map(scene.lines.map((line) => [line.id, line]));
    if (edges.some((edge) => !lines.get(edge.id)?.points.length)) return;
    const size = normalized({
      boxes: [...scene.boxes, ...scene.lines.flatMap((line) => (line.label ? [line.label] : []))],
      points: scene.lines.flatMap((line) => line.points),
    });
    const byId = new Map(nodes.map((node) => [node.id, node]));
    for (const box of scene.boxes) {
      const node = byId.get(box.id)!,
        { x, y, width, height } = box,
        group = container.get(node.id);
      if (group) {
        const heading = box.heading!;
        await this.member("group", group, groups.get(group)!.measure, { x, y, width, height }, true);
        await this.member("node", node.id, node.measure, {
          x: x + heading.x,
          y: y + heading.y,
          width: heading.width,
          height: heading.height,
        });
      } else
        await this.member(
          "node",
          node.id,
          node.measure,
          { x, y, width, height },
          undefined,
          undefined,
          box.interfaceEnd,
        );
    }
    for (let at = 0; at < edges.length; at++) {
      const edge = edges[at],
        { points, label } = lines.get(edge.id)!;
      await this.store.put(
        ["route", edge.ordinal],
        { ...edge, points, ...(label ? { label } : {}) } satisfies DiagramEdgePaint,
        this.signal,
      );
      if (label && labels[at]) await this.member("label", edge.id, labels[at]!, label);
    }
    this.whole = true;
    return this.create(size.width, size.height, []);
  }

  private async tree(): Promise<Frame> {
    this.nextFrame = this.header.counts.node;
    if (this.header.domain === "gantt") {
      const size = await layoutPagedGantt(
        this.input,
        this.signal,
        (kind, id, native, box, suppressed) => this.member(kind, id, native, box, undefined, suppressed),
        (completed, total) => this.progress("placing", completed, total),
      );
      return this.create(size.width, size.height, []);
    }
    if (this.header.domain === "intervals") {
      const size = await layoutPagedTiming(
        this.input,
        this.signal,
        (kind, id, native, box) => this.member(kind, id, native, box),
        (completed, total) => this.progress("placing", completed, total),
      );
      return this.create(size.width, size.height, []);
    }
    if (this.header.domain === "quadrant") {
      const size = await layoutPagedQuadrant(
        this.input,
        this.signal,
        (kind, id, native, box) => this.member(kind, id, native, box),
        (completed, total) => this.progress("placing", completed, total),
      );
      return this.create(size.width, size.height, []);
    }
    if (this.header.domain === "scale") {
      const size = await layoutPagedGauge(
        this.input,
        this.signal,
        (kind, id, native, box) => this.member(kind, id, native, box),
        (completed, total) => this.progress("placing", completed, total),
      );
      return this.create(size.width, size.height, []);
    }
    if (this.header.domain === "mathmatrix") {
      const size = await layoutPagedGmatrix(
        this.input,
        this.signal,
        (kind, id, native, box) => this.member(kind, id, native, box),
        (completed, total) => this.progress("placing", completed, total),
      );
      return this.create(size.width, size.height, []);
    }
    if (this.header.domain === "fishbone") {
      const size = await layoutPagedFishbone(
        this.input,
        this.signal,
        (id, native, box) => this.member("node", id, native, box),
        (completed, total) => this.progress("placing", completed, total),
      );
      return this.create(size.width, size.height, []);
    }
    const whole =
      this.header.domain === "structure"
        ? await this.wholeStructure()
        : this.header.domain
          ? undefined
          : await this.wholeGraph();
    if (whole) return whole;
    for await (const node of this.ordered<DiagramInputNode>("node-order", "node")) {
      const frame: Frame = {
        id: node.measure.ordinal,
        nodeId: node.id,
        ...(node.shape ? { shape: node.shape } : {}),
        ...(node.structure?.kind === "port" ? { interface: true } : {}),
        native: node.measure,
        x: 0,
        y: 0,
        width: node.measure.width,
        height: node.measure.height,
        children: [],
        worldX: 0,
        worldY: 0,
      };
      await this.save(frame);
      await this.store.put(["node-frame", node.id], frame.id, this.signal);
    }
    if (this.header.domain === "eventmodel") return this.eventTree();
    if (this.header.domain === "structure") return this.structureTree();
    let component = 0;
    for await (const group of this.ordered<DiagramInputGroup>("group-order", "group")) {
      const bodyId = await this.compose(this.nodeIds(["group-node", group.id])),
        body = bodyId === undefined ? await this.create(0, 0, []) : await this.frame(bodyId),
        title = group.measure,
        header = Math.max(40, title.y + title.height + 12),
        container = await this.create(
          Math.max(body.width + 48, title.x + title.width + 24),
          header + body.height + 24,
          [body.id],
        );
      body.x = 24;
      body.y = header;
      body.parent = container.id;
      container.groupId = group.id;
      container.native = title;
      container.title = { x: title.x, y: title.y, width: title.width, height: title.height };
      await this.save(body);
      await this.save(container);
      await this.store.put(["components", component++], container.id, this.signal);
    }
    const free = await this.compose(this.nodeIds(["free-node"]));
    if (free !== undefined) await this.store.put(["components", component], free, this.signal);
    const id = await this.compose(this.ids(["components"]));
    if (id === undefined) throw Error("图形布局没有原始节点");
    let root = await this.frame(id);
    if (root.nodeId !== undefined) {
      const node = root;
      root = await this.create(node.width + 48, node.height + 48, [node.id]);
      node.x = 24;
      node.y = 24;
      node.parent = root.id;
      await this.save(node);
    }
    return root;
  }
  private async member(
    kind: "node" | "group" | "label",
    id: string,
    native: DiagramMeasuredMember & { x?: number; y?: number; titleShift?: number },
    box: Box,
    outlineOnly?: true,
    suppressed?: true,
    interfaceEnd?: true,
  ) {
    const value: Member = {
      kind,
      id,
      key: native.key,
      box,
      ordinal: native.ordinal,
      focusCount: native.focusCount,
      ...(native.maxWidth ? { maxWidth: native.maxWidth } : {}),
      ...(native.signature ? { signature: native.signature } : {}),
      ...(kind === "group" && native.x !== undefined && native.y !== undefined
        ? {
            titleInset: {
              x: native.x,
              y: native.y,
              ...(native.titleShift ? { shift: native.titleShift } : {}),
            },
          }
        : {}),
      ...(native.range ? { range: native.range } : {}),
      ...(outlineOnly ? { outlineOnly } : {}),
      ...(suppressed ? { suppressed, focusCount: 0 } : {}),
      ...(interfaceEnd ? { interfaceEnd } : {}),
    };
    await this.store.put(["member", kind, native.ordinal], value, this.signal);
  }
  private async world(root: Frame) {
    const stack: { frame: Frame; children?: Frame[]; next: number }[] = [{ frame: root, next: 0 }];
    while (stack.length) {
      const current = stack.at(-1)!,
        frame = current.frame;
      if (!current.children) {
        if (frame.native) {
          const box = { x: frame.worldX, y: frame.worldY, width: frame.width, height: frame.height };
          if (frame.nodeId !== undefined) await this.member("node", frame.nodeId, frame.native, box);
          if (frame.groupId !== undefined) {
            await this.member(
              "group",
              frame.groupId,
              {
                ...frame.native,
                ...(frame.title ? { x: frame.title.x, y: frame.title.y } : {}),
              },
              box,
              frame.outlineOnly,
            );
            if (frame.title)
              await this.store.put(
                ["group-title", frame.native.ordinal],
                { ...frame.title, x: frame.worldX + frame.title.x, y: frame.worldY + frame.title.y },
                this.signal,
              );
          }
        }
        current.children = await this.frames(frame.children);
      }
      const child = current.children[current.next++];
      if (!child) {
        stack.pop();
        continue;
      }
      child.worldX = frame.worldX + child.x;
      child.worldY = frame.worldY + child.y;
      await this.save(child);
      stack.push({ frame: child, next: 0 });
    }
  }
  private port(parent: Frame, face: number): Frame {
    return {
      id: -1 - face,
      width: 0,
      height: 0,
      children: [],
      worldX: 0,
      worldY: 0,
      x: face === 0 ? parent.width : face === 1 ? 0 : parent.width / 2,
      y: face === 2 ? parent.height : face === 3 ? 0 : parent.height / 2,
    };
  }
  private async corridor(
    parent: Frame,
    a: Frame,
    b: Frame,
    aFace: number,
    bFace: number | null,
  ): Promise<Point[]> {
    const children = await this.frames(parent.children);
    a = children.find((child) => child.id === a.id) ?? a;
    b = children.find((child) => child.id === b.id) ?? b;
    const endpoint = (frame: Frame) =>
      frame.interface
        ? {
            ...frame,
            x: frame.x - 4,
            y: frame.y + frame.height / 2 - 4,
            width: 8,
            height: 8,
          }
        : frame;
    const obstacles = children.map((child) =>
      child.interface
        ? {
            ...child,
            x: child.x + 12,
            width: Math.max(0, child.width - 12),
          }
        : child,
    );
    return this.channels!.route(
      (paths, offset) =>
        routeFigureEdge(
          endpoint(a),
          endpoint(b),
          parent.title ? [...obstacles, parent.title] : obstacles,
          parent.width,
          parent.height,
          [],
          {
            sourceFaces: a.interface || a.children.length ? [aFace] : null,
            targetFaces: (b.interface || b.children.length) && bFace !== null ? [bFace] : null,
            sourceCentered: a.children.length > 0,
            targetCentered: b.children.length > 0,
            offset,
            paths: paths.map((path) =>
              path.map((point) => ({ x: point.x - parent.worldX, y: point.y - parent.worldY })),
            ),
            separateWires: "prefer",
          },
        ).map((point) => ({ x: point.x + parent.worldX, y: point.y + parent.worldY })),
      this.signal,
    );
  }

  private async ascend(from: Frame, common: Frame, face: number) {
    let child = from;
    const points: Point[] = [];
    while (child.parent !== common.id) {
      const parent = await this.frame(child.parent!);
      points.push(...(await this.corridor(parent, child, this.port(parent, face), face, null)));
      child = parent;
    }
    return { child, points };
  }
  private compact(input: Point[]): Point[] {
    const points: Point[] = [];
    for (const point of input) {
      const b = points.at(-1),
        a = points.at(-2);
      if (b?.x === point.x && b.y === point.y) continue;
      if (
        a &&
        b &&
        ((a.x === b.x && b.x === point.x) || (a.y === b.y && b.y === point.y)) &&
        (b.x - a.x) * (point.x - b.x) + (b.y - a.y) * (point.y - b.y) > 0
      )
        points.pop();
      points.push(point);
    }
    return points;
  }
  private async routes(include: (x: number, y: number) => void, root: Frame) {
    // Phase columns are alignment guides, not containing objects. Local event
    // relationships route against real members through the shared channel owner.
    const store = this.store,
      signal = this.signal;
    const eventRows = async function* () {
      for await (const { value } of store.entries<Member>(["member", "node"], signal))
        if (!value.suppressed) yield { value: value.box, boxes: [value.box] };
      for await (const { value } of store.entries<Box>(["group-title"], signal))
        yield { value, boxes: [value] };
    };
    const eventObstacles =
      this.header.domain === "eventmodel"
        ? await FigureSpatialPages.build(
            eventRows(),
            signal,
            { x: 0, y: 0, width: root.width, height: root.height },
            store.namespace,
          )
        : undefined;
    let completed = 0;
    for await (const batch of batches(this.store.entries<DiagramInputEdge>(["edge"], this.signal))) {
      const endpoints = await this.store.readMany<number>(
        batch.flatMap(({ value: edge }) => [
          ["node-frame", edge.source],
          ["node-frame", edge.target],
        ]),
        this.signal,
      );
      for (let at = 0; at < batch.length; at++) {
        const edge = batch[at].value,
          [source, target] = await this.frames(endpoints.slice(at * 2, at * 2 + 2) as number[]),
          ancestors = new Set<number>();
        let points: Point[] | undefined, labelRoute: Point[] | undefined;
        if (eventObstacles) {
          const [from, to] = await this.store.readMany<DiagramInputNode>(
              [
                ["node", edge.source],
                ["node", edge.target],
              ],
              signal,
            ),
            stage = from?.event?.stage,
            fanOut = from?.event?.role === "trigger" && to?.event?.role === "command",
            fanIn = from?.event?.role === "command" && to?.event?.role === "event";
          if (
            stage !== undefined &&
            stage === to?.event?.stage &&
            (fanOut || fanIn) &&
            ((await this.store.read<number>(["event-cell-count", stage, "command"], signal)) ?? 0) >= 5
          ) {
            const a = { ...source, x: source.worldX, y: source.worldY },
              b = { ...target, x: target.worldX, y: target.worldY },
              ax = a.x + a.width / 2,
              bx = b.x + b.width / 2,
              offset = { normal: 0, emphasis: 6, weak: 12, bidirectional: 18 }[edge.kind],
              cellWidth = (await this.store.read<number>(["event-cell-width", stage, "command"], signal))!;
            if (fanOut) {
              const branchY = b.y - 24,
                inletX = b.x - 20 - offset;
              const cell = await this.frame(
                (await this.store.read<number>(["event-cell-frame", stage, "command"], signal))!,
              );
              const busY = cell.worldY - 20 - offset;
              points = [
                shapeBoundary(a, { x: ax, y: busY }),
                { x: ax, y: busY },
                { x: inletX, y: busY },
                { x: inletX, y: branchY },
                { x: bx, y: branchY },
                shapeBoundary(b, { x: bx, y: branchY }),
              ];
              labelRoute = points.slice(-3);
            } else {
              const branchY = a.y + a.height + 24,
                outletX = a.x + cellWidth + 20 + offset,
                busY = b.y - 20 - offset;
              points = [
                shapeBoundary(a, { x: ax, y: branchY }),
                { x: ax, y: branchY },
                { x: outletX, y: branchY },
                { x: outletX, y: busY },
                { x: bx, y: busY },
                shapeBoundary(b, { x: bx, y: busY }),
              ];
              labelRoute = points.slice(0, 3);
            }
            await this.channels!.reserve(points, signal);
          }
        }
        if (eventObstacles && !points) {
          const a = { ...source, x: source.worldX, y: source.worldY },
            b = { ...target, x: target.worldX, y: target.worldY },
            area = {
              x: Math.min(a.x, b.x) - 32,
              y: Math.min(a.y, b.y) - 32,
              width: Math.max(a.x + a.width, b.x + b.width) - Math.min(a.x, b.x) + 64,
              height: Math.max(a.y + a.height, b.y + b.height) - Math.min(a.y, b.y) + 64,
            },
            obstacles: Box[] = [];
          for await (const box of eventObstacles.range(area, signal)) {
            obstacles.push(box);
            if (obstacles.length > NODE_BUDGET) break;
          }
          if (obstacles.length <= NODE_BUDGET) {
            const horizontal = a.x + a.width <= b.x || b.x + b.width <= a.x,
              forward = horizontal ? b.x >= a.x : b.y >= a.y,
              face = horizontal ? (forward ? 0 : 1) : forward ? 2 : 3;
            points = await this.channels!.route(
              (paths, offset) =>
                routeFigureEdge(a, b, obstacles, root.width, root.height, [], {
                  sourceFaces: [face],
                  targetFaces: [face ^ 1],
                  paths,
                  offset,
                  separateWires: "prefer",
                }),
              signal,
            );
          }
        }
        if (!points) {
          for (let id = source.parent; id !== undefined;) {
            ancestors.add(id);
            id = (await this.frame(id)).parent;
          }
          let common = await this.frame(target.parent!);
          while (!ancestors.has(common.id)) common = await this.frame(common.parent!);
          const horizontal =
            this.header.domain === "eventmodel"
              ? Math.abs(target.worldX - source.worldX) > 24
              : this.header.direction === "right";
          const forward = horizontal ? target.worldX >= source.worldX : target.worldY >= source.worldY,
            sourceFace = source.interface
              ? source.id === target.id
                ? 3
                : 1
              : horizontal
                ? forward
                  ? 0
                  : 1
                : forward
                  ? 2
                  : 3,
            targetFace = target.interface
              ? source.id === target.id
                ? 2
                : 1
              : source.id === target.id
                ? (sourceFace + 2) % 4
                : sourceFace ^ 1,
            start = await this.ascend(source, common, sourceFace),
            end = await this.ascend(target, common, targetFace),
            routed = this.compact([
              ...start.points,
              ...(await this.corridor(common, start.child, end.child, sourceFace, targetFace)),
              ...end.points.reverse(),
            ]);
          points = routed;
        }
        for (const point of points) include(point.x, point.y);
        await this.store.put(
          ["route", edge.ordinal],
          { ...edge, points, ...(labelRoute ? { labelRoute } : {}) } satisfies DiagramEdgePaint,
          this.signal,
        );
        this.progress("routing", ++completed, this.header.counts.edge);
      }
    }
  }
  async run(): Promise<DiagramPagedResult> {
    const phases: Record<string, number> = {};
    let phaseStarted = performance.now();
    const complete = (phase: string) => {
      const now = performance.now();
      phases[phase] = now - phaseStarted;
      phaseStarted = now;
    };
    this.header = await this.input.header(this.signal);
    const root = await this.tree();
    this.channels = new FigureRouteChannels(
      { x: 0, y: 0, width: root.width, height: root.height },
      this.store.namespace,
    );
    complete("placingMs");
    const manual =
      this.whole ||
      this.header.domain === "fishbone" ||
      this.header.domain === "mathmatrix" ||
      this.header.domain === "scale" ||
      this.header.domain === "quadrant" ||
      this.header.domain === "intervals" ||
      this.header.domain === "gantt";
    if (!manual) await this.world(root);
    complete("worldMs");
    let left = 0,
      top = 0,
      right = root.width,
      bottom = root.height;
    const include = (x: number, y: number) => {
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    };
    if (manual) {
      for await (const { value } of this.store.entries<Member>(["member"], this.signal)) {
        if (value.suppressed) continue;
        include(value.box.x, value.box.y);
        include(value.box.x + value.box.width, value.box.y + value.box.height);
      }
      for await (const { value } of this.store.entries<DiagramEdgePaint>(["route"], this.signal))
        for (const point of value.points) include(point.x, point.y);
    } else await this.routes(include, root);
    complete("routingMs");
    const bounds = { x: 0, y: 0, width: root.width, height: root.height },
      store = this.store,
      signal = this.signal,
      header = this.header;
    const obstacles = async function* () {
      for await (const { value } of store.entries<Member>(["member", "node"], signal))
        if (!value.suppressed) yield { value: value.box, boxes: [value.box] };
      for await (const { value } of store.entries<Box>(["group-title"], signal))
        yield { value, boxes: [value] };
    };
    const segments = async function* () {
      for await (const { value: edge } of store.entries<DiagramEdgePaint>(["route"], signal))
        for (let i = 1; i < edge.points.length; i++) {
          const a = edge.points[i - 1],
            b = edge.points[i],
            box = {
              x: Math.min(a.x, b.x),
              y: Math.min(a.y, b.y),
              width: Math.abs(a.x - b.x),
              height: Math.abs(a.y - b.y),
            };
          yield { value: [a, b], boxes: [box] };
        }
    };
    // Unlabelled relations still retain their complete routes and final scene
    // index. They have no consumer for a second obstacle/segment directory.
    const collision =
      header.counts.label && !this.whole
        ? new FigurePagedLabelIndex(
            await FigureSpatialPages.build(obstacles(), this.signal, bounds, this.store.namespace),
            await FigureSpatialPages.build(segments(), this.signal, bounds, this.store.namespace),
            this.signal,
            bounds,
            this.store.namespace,
          )
        : null;
    complete("collisionIndexMs");
    let labeled = 0;
    if (collision)
      for await (const batch of batches(this.store.entries<DiagramEdgePaint>(["route"], this.signal))) {
        const sizes = await this.store.readMany<DiagramMeasuredMember>(
          batch.map(({ value: edge }) => ["label", edge.id]),
          this.signal,
        );
        const placements = await planRelationLabelsAsync(
          batch.flatMap(({ value: edge }, at) =>
            sizes[at]
              ? [
                  {
                    id: edge.id,
                    size: sizes[at],
                    fullPoints: edge.points,
                    points: edge.labelRoute ?? edge.points,
                  },
                ]
              : [],
          ),
          collision,
        );
        for (let at = 0; at < batch.length; at++) {
          const edge = batch[at].value,
            size = sizes[at];
          if (!size) continue;
          edge.label = placements.get(edge.id);
          for (const p of edge.points) include(p.x, p.y);
          include(edge.label!.x, edge.label!.y);
          include(edge.label!.x + edge.label!.width, edge.label!.y + edge.label!.height);
          await this.store.put(["route", edge.ordinal], edge, this.signal);
          await this.member("label", edge.id, size, edge.label!);
          this.progress("labels", ++labeled, this.header.counts.label);
        }
      }
    complete("labelsMs");
    const dx = 24 - left,
      dy = 24 - top,
      width = right + dx + 24,
      height = bottom + dy + 24,
      finalBounds = { x: 0, y: 0, width, height };
    let firstNode: Point | undefined,
      nearOrigin = false;
    const members = async function* (): AsyncGenerator<DiagramMemberPaint> {
      let focusFrom = 0;
      for (const kind of ["group", "node", "label"] as const)
        for await (const { value } of store.entries<Member>(["member", kind], signal)) {
          const box = { ...value.box, x: value.box.x + dx, y: value.box.y + dy };
          if (kind === "node" && !value.suppressed) {
            firstNode ??= { x: box.x, y: box.y };
            nearOrigin ||= box.x < header.availableWidth && box.y < header.viewportHeight;
          }
          yield { ...value, box, focusFrom };
          focusFrom += value.focusCount;
        }
    };
    const edges = async function* (): AsyncGenerator<DiagramEdgePaint> {
      for await (const { value } of store.entries<DiagramEdgePaint>(["route"], signal))
        yield {
          ...value,
          points: value.points.map((point) => ({ x: point.x + dx, y: point.y + dy })),
          ...(value.labelRoute
            ? { labelRoute: value.labelRoute.map((point) => ({ x: point.x + dx, y: point.y + dy })) }
            : {}),
          ...(value.label ? { label: { ...value.label, x: value.label.x + dx, y: value.label.y + dy } } : {}),
        };
    };
    this.progress("indexes", 0, 2);
    const memberScene = await DiagramMemberScene.build(
      members(),
      this.signal,
      finalBounds,
      this.store.namespace,
    );
    complete("memberIndexMs");
    this.progress("indexes", 1, 2);
    const edgeScene = await DiagramEdgeScene.build(edges(), this.signal, finalBounds, this.store.namespace);
    complete("edgeIndexMs");
    this.progress("indexes", 2, 2);
    return {
      width,
      height,
      layout: this.work,
      edges: edgeScene.snapshot(),
      members: memberScene.snapshotReference(),
      firstNode,
      nearOrigin,
      phases,
    };
  }
}

export function layoutPagedDiagram(
  reference: DiagramInputReference,
  layout: (request: DiagramLayoutRequest) => Promise<DiagramLayoutResult>,
  options: Options,
): Promise<DiagramPagedResult> {
  return new PagedPartitionLayout(reference, layout, options).run();
}
