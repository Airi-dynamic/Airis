import { routeFigureEdge } from "../../shared/figures/figure-geometry.mjs";
import { createRelationLabelIndex, planRelationLabels } from "../../shared/figures/relation-label-layout.mjs";
import "elkjs/lib/elk-worker.min.js";
import ELKModule from "elkjs/lib/elk-api.js";
import { DEFAULTS } from "../reader/preferences/defaults";
import { layoutDiagramPartitions, partitionDiagram } from "./layout/diagram-partition-layout";
import { layoutPagedDiagram } from "./layout/diagram-paged-layout";
import type { DiagramInputReference } from "./layout/diagram-layout-input";

import type {
  DiagramPoint as Point,
  DiagramBox as Box,
  DiagramLayoutSpec as DiagramSpec,
  DiagramLayoutRequest as LayoutRequest,
  DiagramLayoutResult as LayoutResult,
} from "./layout/diagram-layout-types";

// ELK 官方的 Node bundle 会尝试在本 Worker 中再构造一个子 Worker；Blob
// Worker 环境并不保证支持该构造器。elk-worker.min.js 已把 Dispatcher 安装到
// self.onmessage，这里把它包装成 elk-api 所需的 Worker-like 对象，避免在
// Blob Worker 内再创建一个不可控的子 Worker。
const elkDispatch = self.onmessage;
self.onmessage = null;
class InlineElkWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;

  postMessage(message: unknown): void {
    setTimeout(() => {
      const originalPost = self.postMessage;
      try {
        self.postMessage = ((response: unknown) =>
          this.onmessage?.({ data: response } as MessageEvent)) as typeof self.postMessage;
        elkDispatch?.call(self, { data: message } as MessageEvent);
      } finally {
        self.postMessage = originalPost;
      }
    }, 0);
  }

  terminate(): void {}
}

// elk-api.js 也是 CJS/UMD 产物；Vite 与 esbuild 的 default interop 层级不同。
let ELK: any = ELKModule;
while (typeof ELK !== "function" && ELK?.default && ELK.default !== ELK) ELK = ELK.default;
if (typeof ELK !== "function") throw new TypeError("ELK bundle 未导出可用构造器");
const elk = new ELK({ workerFactory: () => new InlineElkWorker() });

function finite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function orthogonal(points: Point[]): Point[] {
  const compact: Point[] = [];
  for (const point of points) {
    const previous = compact.at(-1);
    if (!previous || previous.x !== point.x || previous.y !== point.y) compact.push(point);
  }
  for (let index = compact.length - 2; index > 0; index--) {
    const a = compact[index - 1];
    const b = compact[index];
    const c = compact[index + 1];
    if ((a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y)) compact.splice(index, 1);
  }
  return compact;
}

function allEdges(node: any, out: any[] = []): any[] {
  out.push(...(node.edges ?? []));
  for (const child of node.children ?? []) allEdges(child, out);
  return out;
}

function flattenNodes(node: any, out: Array<any> = []): Array<any> {
  for (const child of node.children ?? []) {
    // layoutLayered 固定请求 ROOT 坐标，compound child 已经是画布坐标；再次
    // 加父 group 偏移会把节点推到 graph.height 之外。
    const x = finite(child.x);
    const y = finite(child.y);
    out.push({ id: child.id, x, y, width: finite(child.width), height: finite(child.height), child });
    flattenNodes(child, out);
  }
  return out;
}

function sectionPoints(section: any): Point[] {
  if (!section?.startPoint || !section?.endPoint) return [];
  return orthogonal(
    [section.startPoint, ...(section.bendPoints ?? []), section.endPoint].map((point) => ({
      x: finite(point.x),
      y: finite(point.y),
    })),
  );
}

function stableGroupOrder(spec: DiagramSpec): string[] {
  const ids = spec.groups.map((group) => group.id);
  const index = new Map(ids.map((id, order) => [id, order]));
  const groupByNode = new Map(
    spec.groups.flatMap((group) => group.nodeIds.map((id) => [id, group.id] as const)),
  );
  const outgoing = new Map(ids.map((id) => [id, new Set<string>()]));
  const incoming = new Map(ids.map((id) => [id, 0]));
  for (const edge of spec.edges) {
    const source = groupByNode.get(edge.source);
    const target = groupByNode.get(edge.target);
    if (!source || !target || source === target || outgoing.get(source)?.has(target)) continue;
    outgoing.get(source)?.add(target);
    incoming.set(target, (incoming.get(target) ?? 0) + 1);
  }
  const ready = ids.filter((id) => incoming.get(id) === 0);
  const ordered: string[] = [];
  while (ready.length) {
    ready.sort((left, right) => (index.get(left) ?? 0) - (index.get(right) ?? 0));
    const id = ready.shift()!;
    ordered.push(id);
    for (const target of outgoing.get(id) ?? []) {
      incoming.set(target, (incoming.get(target) ?? 1) - 1);
      if (incoming.get(target) === 0) ready.push(target);
    }
  }
  return ordered.length === ids.length ? ordered : ids;
}

async function layoutLayered(message: LayoutRequest): Promise<LayoutResult> {
  const measures = new Map(message.nodes.map((node) => [node.id, node]));
  const labels = new Map(message.labels.map((label) => [label.id, label]));
  const direction = message.spec.direction === "right" ? "RIGHT" : "DOWN";
  const labelHeight = message.labels.reduce((height, label) => Math.max(height, label.height), 0);
  const layerGap = Math.round(Math.max(24, Math.min(42, 18 + labelHeight * 0.28)));
  const localLayerGap = Math.round(Math.max(20, Math.min(36, 15 + labelHeight * 0.24)));
  const nodeGap = message.spec.profile === "topology" ? 28 : 32;
  const edgeNodeGap = Math.max(18, Math.min(26, 15 + labelHeight * 0.14));
  const downAspect = Math.max(0.48, Math.min(0.72, finite(message.availableWidth, 720) / 1200));
  const makeNode = (id: string) => {
    const measure = measures.get(id),
      boundary =
        message.spec.nodes.find((node) => node.id === id)?.boundary ??
        (message.spec.profile === "statechart" && (id === "start" || id === "end") ? id : undefined);
    return {
      id,
      width: measure?.width ?? DEFAULTS.diagram.nodeSize.width,
      height: measure?.height ?? DEFAULTS.diagram.nodeSize.height,
      // Only the author's reserved state-machine pseudo nodes constrain the
      // entry/exit layers. Ordinary states keep their declared transitions.
      ...(boundary
        ? {
            layoutOptions: {
              "elk.layered.layering.layerConstraint":
                boundary === "start" ? "FIRST_SEPARATE" : "LAST_SEPARATE",
            },
          }
        : {}),
    };
  };
  const grouped = new Set(message.spec.groups.flatMap((group) => group.nodeIds));
  const groupByNode = new Map(
    message.spec.groups.flatMap((group) => group.nodeIds.map((id) => [id, group.id] as const)),
  );
  const makeEdge = (edge: DiagramSpec["edges"][number]) => ({
    id: edge.id,
    sources: [edge.source],
    targets: [edge.target],
    labels: labels.has(edge.id)
      ? [
          {
            id: `${edge.id}:label`,
            text: edge.label || edge.id,
            width: labels.get(edge.id)!.width,
            height: labels.get(edge.id)!.height,
            layoutOptions: {
              "org.eclipse.elk.edgeLabels.placement": "CENTER",
              "org.eclipse.elk.layered.edgeLabels.centerLabelPlacementStrategy": "SPACE_EFFICIENT_LAYER",
            },
          },
        ]
      : [],
  });
  const titles = new Map(message.groupLabels.map((title) => [title.id, title]));
  // A container clears its own measured title, rather than a fixed 40px band.
  const groupFrame = (id: string) => {
    const title = titles.get(id);
    return title
      ? {
          "elk.padding": `[top=${Math.ceil(Math.max(40, title.y + title.height + 12))},left=24,bottom=24,right=24]`,
          "elk.nodeSize.constraints": "[MINIMUM_SIZE]",
          "elk.nodeSize.minimum": `(${Math.ceil(title.x + title.width + 24)}, 0)`,
        }
      : { "elk.padding": "[top=40,left=24,bottom=24,right=24]" };
  };
  const localEdges = new Map<string, DiagramSpec["edges"]>();
  const rootEdges: DiagramSpec["edges"] = [];
  for (const edge of message.spec.edges) {
    const sourceGroup = groupByNode.get(edge.source);
    const targetGroup = groupByNode.get(edge.target);
    if (sourceGroup && sourceGroup === targetGroup) {
      const entries = localEdges.get(sourceGroup) ?? [];
      entries.push(edge);
      localEdges.set(sourceGroup, entries);
    } else {
      rootEdges.push(edge);
    }
  }
  const children =
    message.spec.profile === "topology"
      ? [
          ...message.spec.groups.map((group) => ({
            id: group.id,
            children: group.nodeIds.map(makeNode),
            edges: (localEdges.get(group.id) ?? []).map(makeEdge),
            layoutOptions: {
              "elk.algorithm": "layered",
              "elk.direction": direction,
              "elk.edgeRouting": "ORTHOGONAL",
              ...groupFrame(group.id),
              "elk.spacing.nodeNode": String(Math.max(28, nodeGap - 4)),
              "elk.layered.spacing.nodeNodeBetweenLayers": String(localLayerGap),
              "elk.layered.spacing.edgeNodeBetweenLayers": String(edgeNodeGap),
              "elk.spacing.edgeNode": String(edgeNodeGap),
              "elk.spacing.edgeEdge": "24",
              "elk.spacing.nodeSelfLoop": "28",
              "elk.spacing.edgeLabel": "10",
              "elk.spacing.labelLabel": "10",
            },
          })),
          ...message.spec.nodes.filter((node) => !grouped.has(node.id)).map((node) => makeNode(node.id)),
        ]
      : message.spec.nodes.map((node) => makeNode(node.id));
  const groupOrder = message.spec.profile === "topology" ? stableGroupOrder(message.spec) : [];
  const layoutEdges = groupOrder.slice(1).map((target, index) => ({
    id: `__dg_layout_group_${index}`,
    sources: [groupOrder[index]],
    targets: [target],
    layoutOptions: {
      "elk.layered.priority.direction": "1",
    },
  }));
  const graph: any = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": direction,
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.layered.crossingMinimization.forceNodeModelOrder": "true",
      "elk.layered.nodePlacement.favorStraightEdges": "true",
      "elk.layered.compaction.connectedComponents": "true",
      "elk.separateConnectedComponents": "true",
      "elk.componentLayoutAlgorithm": "org.eclipse.elk.box",
      "elk.box.packingMode": "SIMPLE",
      "elk.aspectRatio": message.spec.direction === "right" ? "1.6" : String(downAspect),
      "elk.randomSeed": "23",
      "elk.spacing.nodeNode": String(nodeGap),
      "elk.layered.spacing.nodeNodeBetweenLayers": String(layerGap),
      "elk.layered.spacing.edgeNodeBetweenLayers": String(edgeNodeGap),
      "elk.layered.spacing.edgeEdgeBetweenLayers": "18",
      "elk.spacing.edgeNode": String(edgeNodeGap),
      "elk.spacing.edgeEdge": "24",
      "elk.spacing.nodeSelfLoop": "28",
      "elk.spacing.edgeLabel": "10",
      "elk.spacing.labelLabel": "10",
      "elk.padding": "[top=24,left=24,bottom=24,right=24]",
      "elk.json.shapeCoords": "ROOT",
      "elk.json.edgeCoords": "ROOT",
    },
    children,
    edges: [...rootEdges.map(makeEdge), ...layoutEdges],
  };
  const result: any = await elk.layout(graph);
  const flattened = flattenNodes(result);
  const groupIds = new Set(message.spec.groups.map((group) => group.id));
  const nodeIds = new Set(message.spec.nodes.map((node) => node.id));
  const nodes = flattened.filter((node) => nodeIds.has(node.id)).map(({ child: _child, ...node }) => node);
  const groups = flattened.filter((node) => groupIds.has(node.id)).map(({ child: _child, ...node }) => node);
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const groupById = new Map(groups.map((group) => [group.id, group]));
  const groupTitles = message.groupLabels.flatMap((title) => {
    const group = groupById.get(title.id);
    return group
      ? [{ x: group.x + title.x, y: group.y + title.y, width: title.width, height: title.height }]
      : [];
  });
  const obstacles = [...nodes, ...groupTitles];
  const placedLabels: Box[] = [];
  const specEdgeIds = new Set(message.spec.edges.map((edge) => edge.id));
  const routedEdges = allEdges(result).filter((edge) => specEdgeIds.has(edge.id));
  const routes: Point[][] = [];
  for (const edge of routedEdges) {
    const source = nodeById.get(edge.sources?.[0]),
      target = nodeById.get(edge.targets?.[0]);
    let points = sectionPoints(edge.sections?.[0]);
    if (source && target) {
      try {
        points = routeFigureEdge(source, target, obstacles, finite(result.width), finite(result.height), [], {
          paths: routes,
          separateWires: "prefer",
        });
      } catch (error) {
        // ELK can use short compound-node ports below the geometric router's
        // 16px stem. Preserve that complete native route when no free port fits.
        if (!points.length || !(error instanceof Error) || !error.message.startsWith("图形端点")) throw error;
      }
    }
    routes.push(points);
  }
  const collision = createRelationLabelIndex(obstacles, placedLabels, routes);
  const placements = planRelationLabels(
    routedEdges.flatMap((edge, ordinal) => {
      const size = labels.get(edge.id);
      return size ? [{ id: edge.id, size, points: routes[ordinal] }] : [];
    }),
    collision,
    placedLabels,
  );
  const edges = routedEdges.map((edge, ordinal) => ({
    id: edge.id,
    points: routes[ordinal],
    label: placements.get(edge.id),
  }));
  let minX = Infinity,
    minY = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  const include = (x: number, y: number) => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  };
  for (const boxes of [nodes, groups, placedLabels])
    for (const box of boxes) {
      include(box.x, box.y);
      include(box.x + box.width, box.y + box.height);
    }
  for (const edge of edges) for (const point of edge.points) include(point.x, point.y);
  const shiftX = minX < 24 ? 24 - minX : 0;
  const shiftY = minY < 24 ? 24 - minY : 0;
  if (shiftX || shiftY) {
    for (const box of [...nodes, ...groups, ...placedLabels]) {
      box.x += shiftX;
      box.y += shiftY;
    }
    for (const edge of edges)
      for (const point of edge.points) {
        point.x += shiftX;
        point.y += shiftY;
      }
  }
  const maxX = Math.max(finite(result.width), right) + shiftX;
  const maxY = Math.max(finite(result.height), bottom) + shiftY;
  return {
    width: Math.max(1, maxX + 24),
    height: Math.max(1, maxY + 24),
    nodes,
    groups,
    edges,
  };
}

self.addEventListener("message", async (event: MessageEvent) => {
  const message = event.data;
  if (message?.type === "init") {
    self.postMessage({ type: "ready" });
    return;
  }
  if (message?.type !== "layout") return;
  const request = message as LayoutRequest;
  try {
    const result = message.pagedInput
      ? await layoutPagedDiagram(
          message.pagedInput as DiagramInputReference,
          async (input) => {
            self.postMessage({ type: "layout-task", requestId: request.requestId, active: true });
            try {
              return await layoutLayered(input);
            } finally {
              self.postMessage({ type: "layout-task", requestId: request.requestId, active: false });
            }
          },
          {
            signal: new AbortController().signal,
            runtime: request.layoutRuntime,
            progress: (progress) =>
              self.postMessage({ type: "progress", requestId: request.requestId, progress }),
          },
        )
      : await (partitionDiagram(request)
          ? layoutDiagramPartitions(request, layoutLayered)
          : layoutLayered(request));
    self.postMessage({ type: "result", requestId: request.requestId, result });
  } catch (error) {
    self.postMessage({
      type: "error",
      requestId: request.requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
