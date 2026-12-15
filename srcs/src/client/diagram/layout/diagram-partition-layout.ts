import { routeFigureEdge } from "../../../shared/figures/figure-geometry.mjs";
import {
  createRelationLabelIndex,
  planRelationLabels,
} from "../../../shared/figures/relation-label-layout.mjs";
import { cachedDiagramPartition } from "./diagram-layout-cache";
import type {
  DiagramPoint as Point,
  DiagramBox as Box,
  DiagramLayoutRequest as Request,
  DiagramLayoutResult as Result,
} from "./diagram-layout-types";

// Execution budgets, never limits on an authored diagram. The hierarchy can
// have arbitrarily many levels; every original edge is routed after placement.
const NODE_BUDGET = 32,
  EDGE_BUDGET = 96;
type Frame = Box & {
  id: string;
  children: Frame[];
  parent?: Frame;
  worldX: number;
  worldY: number;
  nodeId?: string;
  groupId?: string;
  title?: Box;
};
type Layout = (request: Request) => Promise<Result>;
export const needsDiagramPartitions = (nodes: number, edges: number, groups = 0) =>
  nodes > NODE_BUDGET || edges > EDGE_BUDGET || groups > NODE_BUDGET;
export const partitionDiagram = (request: Request) =>
  needsDiagramPartitions(request.nodes.length, request.spec.edges.length);

/** Bounded ELK placement, hierarchical corridors and complete authored edges.
 * Domain groups remain real containers. Extra layout constraints affect only
 * placement; they never replace, filter or synthesize authored relationships. */
export async function layoutDiagramPartitions(request: Request, layout: Layout): Promise<Result> {
  const measures = new Map(request.nodes.map((node) => [node.id, node])),
    groupTitles = new Map(request.groupLabels.map((title) => [title.id, title])),
    outgoing = new Map<string, Request["spec"]["edges"]>(),
    nodes = new Map<string, Frame>();
  for (const edge of request.spec.edges) {
    let list = outgoing.get(edge.source);
    if (!list) outgoing.set(edge.source, (list = []));
    list.push(edge);
  }
  for (const item of request.nodes)
    nodes.set(item.id, {
      id: item.id,
      nodeId: item.id,
      x: 0,
      y: 0,
      worldX: 0,
      worldY: 0,
      width: item.width,
      height: item.height,
      children: [],
    });
  let serial = 0;
  const work = { kind: "partitioned" as const, tasks: 0, reused: 0, maxNodes: 0, maxEdges: 0 };
  const frame = (width: number, height: number, children: Frame[]): Frame => ({
    id: "@partition:" + serial++,
    x: 0,
    y: 0,
    worldX: 0,
    worldY: 0,
    width,
    height,
    children,
  });
  const combine = async (children: Frame[]): Promise<Frame> => {
    if (children.length === 1) return children[0];
    const ids = new Map(children.map((child, index) => [child.id, "@" + index])),
      edges: Request["spec"]["edges"] = [],
      pairs = new Set<string>();
    if (children.every((child) => child.nodeId)) {
      // Parallel edges remain in the original domain. A bounded set of local
      // constraints is enough to place this block; all routes follow below.
      for (const child of children) {
        for (const edge of outgoing.get(child.nodeId!) ?? []) {
          if (edges.length === EDGE_BUDGET) break;
          if (!ids.has(edge.target)) continue;
          const source = ids.get(edge.source)!,
            target = ids.get(edge.target)!,
            pair = source + ":" + target;
          if (pairs.has(pair)) continue;
          pairs.add(pair);
          edges.push({ id: "@edge:" + edges.length, source, target });
        }
        if (edges.length === EDGE_BUDGET) break;
      }
    } else
      for (let index = 1; index < children.length; index++)
        edges.push({
          id: "@order:" + index,
          source: "@" + (index - 1),
          target: "@" + index,
        });
    const input: Request = {
      type: "layout",
      requestId: 0,
      layoutRuntime: request.layoutRuntime,
      availableWidth: request.availableWidth,
      spec: {
        profile: "statechart",
        direction: request.spec.direction,
        nodes: children.map((child, index) => ({
          id: "@" + index,
          ...(request.spec.profile === "statechart" && (child.nodeId === "start" || child.nodeId === "end")
            ? { boundary: child.nodeId }
            : {}),
        })),
        groups: [],
        edges,
      },
      nodes: children.map((child, index) => ({ id: "@" + index, width: child.width, height: child.height })),
      labels: [],
      groupLabels: [],
    };
    work.tasks++;
    work.maxNodes = Math.max(work.maxNodes, children.length);
    work.maxEdges = Math.max(work.maxEdges, edges.length);
    let computed = false;
    const compute = () => {
      computed = true;
      return layout(input);
    };
    const result = request.layoutRuntime ? await cachedDiagramPartition(input, compute) : await compute();
    if (!computed) work.reused++;
    const positions = new Map(result.nodes.map((node) => [node.id, node])),
      parent = frame(result.width, result.height, children);
    children.forEach((child, index) => {
      const position = positions.get("@" + index)!;
      child.x = position.x;
      child.y = position.y;
      child.parent = parent;
    });
    return parent;
  };
  const compose = async (items: Frame[]): Promise<Frame> => {
    let level = items;
    while (level.length > 1) {
      const parents: Frame[] = [];
      for (let from = 0; from < level.length; from += NODE_BUDGET)
        parents.push(await combine(level.slice(from, from + NODE_BUDGET)));
      level = parents;
    }
    return level[0];
  };
  const grouped = new Set<string>(),
    components: Frame[] = [];
  for (const group of request.spec.groups) {
    const children = group.nodeIds.map((id) => {
        grouped.add(id);
        return nodes.get(id)!;
      }),
      body = await compose(children),
      title = groupTitles.get(group.id),
      header = Math.max(40, (title?.y ?? 12) + (title?.height ?? 16) + 12),
      container = frame(
        Math.max(body.width + 48, (title?.x ?? 12) + (title?.width ?? 0) + 24),
        header + body.height + 24,
        [body],
      );
    body.x = 24;
    body.y = header;
    body.parent = container;
    container.groupId = group.id;
    if (title) container.title = { x: title.x, y: title.y, width: title.width, height: title.height };
    components.push(container);
  }
  const free = request.spec.nodes.filter((node) => !grouped.has(node.id)).map((node) => nodes.get(node.id)!);
  if (free.length) components.push(await compose(free));
  let root = await compose(components);
  if (root.nodeId) {
    const node = root;
    root = frame(node.width + 48, node.height + 48, [node]);
    node.x = 24;
    node.y = 24;
    node.parent = root;
  }
  const groups: Result["groups"] = [],
    titles: Box[] = [];
  const visit = [{ node: root, next: 0 }];
  while (visit.length) {
    const current = visit.at(-1)!;
    if (current.next === 0 && current.node.groupId) {
      const { node } = current;
      groups.push({
        id: node.groupId!,
        x: node.worldX,
        y: node.worldY,
        width: node.width,
        height: node.height,
      });
      if (node.title)
        titles.push({ ...node.title, x: node.worldX + node.title.x, y: node.worldY + node.title.y });
    }
    const child = current.node.children[current.next++];
    if (!child) {
      visit.pop();
      continue;
    }
    child.worldX = current.node.worldX + child.x;
    child.worldY = current.node.worldY + child.y;
    visit.push({ node: child, next: 0 });
  }
  const channels = new Map<string, Point[][]>();
  const port = (parent: Frame, face: number): Frame => ({
    id: "@port:" + face,
    width: 0,
    height: 0,
    children: [],
    worldX: 0,
    worldY: 0,
    x: face === 0 ? parent.width : face === 1 ? 0 : parent.width / 2,
    y: face === 2 ? parent.height : face === 3 ? 0 : parent.height / 2,
  });
  const corridor = (parent: Frame, a: Frame, b: Frame, aFace: number, bFace: number | null): Point[] => {
    const paths = channels.get(parent.id) ?? [];
    const points = routeFigureEdge(
      a,
      b,
      parent.title ? [...parent.children, parent.title] : parent.children,
      parent.width,
      parent.height,
      [],
      {
        sourceFaces: [aFace],
        targetFaces: bFace === null ? null : [bFace],
        sourceCentered: a.children.length > 0,
        targetCentered: b.children.length > 0,
        paths,
        separateWires: "prefer",
      },
    );
    paths.push(points);
    channels.set(parent.id, paths);
    return points.map((point) => ({ x: point.x + parent.worldX, y: point.y + parent.worldY }));
  };
  const compact = (input: Point[]) => {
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
  };
  const ascend = (from: Frame, common: Frame, face: number) => {
    let child = from;
    const points: Point[] = [];
    while (child.parent !== common) {
      const parent = child.parent!;
      points.push(...corridor(parent, child, port(parent, face), face, null));
      child = parent;
    }
    return { child, points };
  };
  const edges: Result["edges"] = [];
  for (const edge of request.spec.edges) {
    const source = nodes.get(edge.source)!,
      target = nodes.get(edge.target)!,
      ancestors = new Set<Frame>();
    for (let node = source.parent; node; node = node.parent) ancestors.add(node);
    let common = target.parent!;
    while (!ancestors.has(common)) common = common.parent!;
    const forward =
        request.spec.direction === "right" ? target.worldX >= source.worldX : target.worldY >= source.worldY,
      sourceFace = request.spec.direction === "right" ? (forward ? 0 : 1) : forward ? 2 : 3,
      targetFace = source === target ? (sourceFace + 2) % 4 : sourceFace ^ 1,
      start = ascend(source, common, sourceFace),
      end = ascend(target, common, targetFace);
    edges.push({
      id: edge.id,
      points: compact([
        ...start.points,
        ...corridor(common, start.child, end.child, sourceFace, targetFace),
        ...end.points.reverse(),
      ]),
    });
  }
  const nodeBoxes = [...nodes.values()].map((node) => ({
      id: node.nodeId!,
      x: node.worldX,
      y: node.worldY,
      width: measures.get(node.nodeId!)!.width,
      height: measures.get(node.nodeId!)!.height,
    })),
    labels = new Map(request.labels.map((label) => [label.id, label])),
    placed: Box[] = [],
    collision = createRelationLabelIndex(
      [...nodeBoxes, ...titles],
      placed,
      edges.map((edge) => edge.points),
    );
  const placements = planRelationLabels(
    edges.flatMap((edge) => {
      const size = labels.get(edge.id);
      return size ? [{ id: edge.id, size, points: edge.points }] : [];
    }),
    collision,
    placed,
  );
  for (const edge of edges) edge.label = placements.get(edge.id);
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
  for (const label of placed) {
    include(label.x, label.y);
    include(label.x + label.width, label.y + label.height);
  }
  for (const edge of edges) for (const point of edge.points) include(point.x, point.y);
  const dx = 24 - left,
    dy = 24 - top;
  for (const boxes of [nodeBoxes, groups, placed])
    for (const box of boxes) {
      box.x += dx;
      box.y += dy;
    }
  for (const edge of edges)
    for (const point of edge.points) {
      point.x += dx;
      point.y += dy;
    }
  return { width: right + dx + 24, height: bottom + dy + 24, nodes: nodeBoxes, groups, edges, layout: work };
}
