import { FigureSpatialPages, type FigureBox } from "./figure-spatial-pages";
import {
  relationOwnSegment,
  segmentsNear,
  segmentBounds,
  parallelConflict,
  relationLabelStem,
  relationLeaderNodeGap,
} from "../../shared/figures/relation-label-layout.mjs";
import { intersects } from "../../shared/figures/figure-geometry.mjs";
import { polylineIntersectsBox } from "../../shared/dsl/dsl-svg-geometry.mjs";
import type { DiagramPoint } from "../diagram/layout/diagram-layout-types";

const expanded = (box: FigureBox, gap: number): FigureBox => ({
  x: box.x - gap,
  y: box.y - gap,
  width: box.width + 2 * gap,
  height: box.height + 2 * gap,
});

/** Append-only placed labels form a logarithmic forest of immutable spatial
 * directories. Merges reuse record pages and stream their ordered leaves;
 * no array of every prior label or tree leaf stays resident. */
export class FigureSpatialForest<T extends FigureBox = FigureBox> {
  private roots: (FigureSpatialPages<T> | undefined)[] = [];
  private pending: T[] = [];
  count = 0;
  left = Infinity;
  right = -Infinity;
  constructor(
    private bounds: FigureBox,
    private workspace?: string,
  ) {}

  async append(box: T, signal: AbortSignal): Promise<void> {
    this.count++;
    this.left = Math.min(this.left, box.x);
    this.right = Math.max(this.right, box.x + box.width);
    this.pending.push(box);
    if (this.pending.length < 64) return;
    const batch = this.pending;
    this.pending = [];
    const rows = async function* () {
      for (const value of batch) yield { value, boxes: [value] };
    };
    let tree = await FigureSpatialPages.build(rows(), signal, this.bounds, this.workspace);
    for (let level = 0; ; level++) {
      const previous = this.roots[level];
      if (!previous) {
        this.roots[level] = tree;
        return;
      }
      tree = await FigureSpatialPages.merge(previous, tree, signal, this.bounds, this.workspace);
      this.roots[level] = undefined;
    }
  }

  /** Each appended domain row owns one box. Streaming matches therefore need
   * no result-size deduplication set, even when every row shares a position. */
  async *range(box: FigureBox, signal: AbortSignal): AsyncGenerator<T> {
    signal.throwIfAborted();
    for (const value of this.pending)
      if (
        value.x <= box.x + box.width &&
        value.x + value.width >= box.x &&
        value.y <= box.y + box.height &&
        value.y + value.height >= box.y
      )
        yield value;
    for (const root of this.roots) if (root) yield* root.range(box, signal, { deduplicate: false });
  }

  async block(
    boxes: FigureBox[],
    blocked: boolean[],
    signal: AbortSignal,
    gap = 5,
    hit: (item: T, at: number) => boolean = (item, at) => intersects(boxes[at], item, gap),
  ): Promise<void> {
    for (let at = 0; at < boxes.length; at++)
      if (!blocked[at]) blocked[at] = this.pending.some((placed) => hit(placed, at));
    for (const root of this.roots)
      if (root) {
        const matches = await root.intersectsMany(
          boxes.map((box, at) => (blocked[at] ? null : expanded(box, gap))),
          signal,
          hit,
        );
        matches.forEach((value, at) => (blocked[at] ||= value));
      }
  }
}

/** Native layout candidates keep their exact existing predicates. Boolean
 * collision queries need no full result/deduplication set, even if many
 * coincident routes touch one requested rectangle. */
export class FigurePagedLabelIndex {
  private lanes: FigureSpatialForest<FigureBox & { points: DiagramPoint[] }>;
  private labels: FigureSpatialForest;
  private stems: FigureSpatialForest<FigureBox & { points: DiagramPoint[] }>;
  constructor(
    private obstacles: FigureSpatialPages<FigureBox>,
    private wires: FigureSpatialPages<DiagramPoint[]>,
    private signal: AbortSignal,
    bounds: FigureBox,
    workspace?: string,
  ) {
    this.lanes = new FigureSpatialForest(bounds, workspace);
    this.labels = new FigureSpatialForest(bounds, workspace);
    this.stems = new FigureSpatialForest(bounds, workspace);
  }
  get limits() {
    return this.obstacles.bounds;
  }
  async append(box: FigureBox, owner: DiagramPoint[]): Promise<void> {
    await this.labels.append(box, this.signal);
    const points: DiagramPoint[] = relationLabelStem(owner, box);
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i];
      await this.stems.append(
        {
          points: [a, b],
          x: Math.min(a.x, b.x),
          y: Math.min(a.y, b.y),
          width: Math.abs(a.x - b.x),
          height: Math.abs(a.y - b.y),
        },
        this.signal,
      );
    }
  }
  async reserveLane(lane: DiagramPoint[]) {
    for (let i = 1; i < lane.length; i++) {
      const points = [lane[i - 1], lane[i]] as [DiagramPoint, DiagramPoint];
      await this.lanes.append({ ...segmentBounds(points), points }, this.signal);
    }
  }
  async clearLane(lane: DiagramPoint[], owner: DiagramPoint[]) {
    const parts = lane.slice(1).map((p, i) => [lane[i], p] as [DiagramPoint, DiagramPoint]);
    const boxes = parts.map(segmentBounds),
      queries = boxes.map((b) => expanded(b, 4));
    const blocked = await this.obstacles.intersectsBoundsMany(queries, this.signal, (b, i) =>
      polylineIntersectsBox(parts[i], b, 3),
    );
    if (blocked.some(Boolean)) return false;
    await this.labels.block(boxes, blocked, this.signal, 4, (b, i) => polylineIntersectsBox(parts[i], b, 4));
    await this.stems.block(boxes, blocked, this.signal, 2, (b, i) => segmentsNear(parts[i], b.points, 2));
    await this.lanes.block(boxes, blocked, this.signal, 2, (b, i) =>
      parallelConflict(parts[i], b.points, owner),
    );
    if (blocked.some(Boolean)) return false;
    return !(
      await this.wires.intersectsMany(queries, this.signal, (wire, i) =>
        parallelConflict(parts[i], wire, owner),
      )
    ).some(Boolean);
  }
  async clear(box: FigureBox): Promise<boolean> {
    return (await this.clearMany([box]))[0];
  }
  async clearMany(
    boxes: (FigureBox & { allowWireCrossing?: boolean })[],
    owner?: DiagramPoint[],
  ): Promise<boolean[]> {
    this.signal.throwIfAborted();
    const blocked = await this.obstacles.intersectsBoundsMany(
      boxes.map((box) => expanded(box, 4)),
      this.signal,
      (node, at) => intersects(boxes[at], node, 4),
    );
    if (owner)
      boxes.forEach((box, at) => {
        blocked[at] ||= polylineIntersectsBox(owner, box, 4);
      });
    await this.labels.block(boxes, blocked, this.signal);
    await this.lanes.block(boxes, blocked, this.signal, 4, (lane, at) =>
      polylineIntersectsBox(lane.points, boxes[at], 4),
    );
    await this.stems.block(boxes, blocked, this.signal, 3, (prior, at) =>
      polylineIntersectsBox(prior.points, boxes[at], 3),
    );
    const wires = await this.wires.intersectsMany(
      boxes.map((box, at) => (blocked[at] ? null : expanded(box, 4))),
      this.signal,
      (route, at) => polylineIntersectsBox(route, boxes[at], 4),
      // Every wire leaf represents one original segment. A zero-width or
      // zero-height envelope is that segment itself; the inclusive padded
      // bounds intersection is already exact. Diagonals still read endpoints
      // and use the original Liang–Barsky predicate.
      (segment) => (!owner && (segment.width === 0 || segment.height === 0) ? true : undefined),
    );
    const result = blocked.map((value, at) => !value && !wires[at]);
    if (owner) {
      const stems = boxes.flatMap((box, at) => {
        if (!result[at]) return [];
        const points: DiagramPoint[] = relationLabelStem(owner, box);
        if (points.length < 2) result[at] = false;
        return points.slice(1).map((b, i) => {
          const a = points[i];
          return {
            at,
            points: [a, b],
            box: {
              x: Math.min(a.x, b.x),
              y: Math.min(a.y, b.y),
              width: Math.abs(a.x - b.x),
              height: Math.abs(a.y - b.y),
            },
          };
        });
      });
      if (stems.length) {
        const wires = await this.wires.intersectsMany(
          stems.map((stem) => (boxes[stem.at].allowWireCrossing ? null : expanded(stem.box, 2))),
          this.signal,
          (route, at) => !relationOwnSegment(route, owner) && segmentsNear(route, stems[at].points, 2),
        );
        const nodes = await this.obstacles.intersectsBoundsMany(
          stems.map((stem) => expanded(stem.box, relationLeaderNodeGap)),
          this.signal,
          (node, at) => polylineIntersectsBox(stems[at].points, node, relationLeaderNodeGap),
        );
        const occupied = stems.map((_, at) => wires[at] || nodes[at]);
        await this.labels.block(
          stems.map((stem) => stem.box),
          occupied,
          this.signal,
          3,
          (placed, at) => polylineIntersectsBox(stems[at].points, placed, 3),
        );
        await this.stems.block(
          stems.map((stem) => stem.box),
          occupied,
          this.signal,
          2,
          (prior, at) => segmentsNear(stems[at].points, prior.points, 2),
        );
        stems.forEach((stem, at) => {
          if (occupied[at]) result[stem.at] = false;
        });
      }
    }
    return result;
  }
}
