import { FigureSpatialForest } from "./figure-spatial-forest";
import type { FigureBox } from "./figure-spatial-pages";
import type { DiagramPoint } from "../diagram/layout/diagram-layout-types";

type Segment = FigureBox & { a: DiagramPoint; b: DiagramPoint; id: number };
const envelope = (a: DiagramPoint, b: DiagramPoint, gap = 0) => ({
  x: Math.min(a.x, b.x) - gap,
  y: Math.min(a.y, b.y) - gap,
  width: Math.abs(a.x - b.x) + gap * 2,
  height: Math.abs(a.y - b.y) + gap * 2,
});
const overlaps = (a: DiagramPoint, b: DiagramPoint, prior: Segment) =>
  (a.x === b.x &&
    prior.a.x === prior.b.x &&
    Math.abs(a.x - prior.a.x) < 5 &&
    Math.min(Math.max(a.y, b.y), Math.max(prior.a.y, prior.b.y)) -
      Math.max(Math.min(a.y, b.y), Math.min(prior.a.y, prior.b.y)) >
      12) ||
  (a.y === b.y &&
    prior.a.y === prior.b.y &&
    Math.abs(a.y - prior.a.y) < 5 &&
    Math.min(Math.max(a.x, b.x), Math.max(prior.a.x, prior.b.x)) -
      Math.max(Math.min(a.x, b.x), Math.min(prior.a.x, prior.b.x)) >
      12);

/** Channel history is external and spatially indexed, including old partitions.
 * A bounded negotiation frontier feeds the same geometric router used by small
 * diagrams. Crossings are allowed; coincident long runs are penalized. */
export class FigureRouteChannels {
  private occupied: FigureSpatialForest<Segment>;
  private serial = 0;
  constructor(bounds: FigureBox, workspace: string) {
    this.occupied = new FigureSpatialForest(bounds, workspace);
  }
  async route(build: (paths: DiagramPoint[][], offset: number) => DiagramPoint[], signal: AbortSignal) {
    const conflicts = new Map<number, DiagramPoint[]>();
    let points: DiagramPoint[] = [];
    for (let attempt = 0; attempt < 8; attempt++) {
      signal.throwIfAborted();
      points = build([...conflicts.values()], attempt * 6);
      let added = false;
      for (let i = 1; i < points.length && conflicts.size < 64; i++) {
        const a = points[i - 1],
          b = points[i];
        for await (const prior of this.occupied.range(envelope(a, b, 5), signal)) {
          if (conflicts.has(prior.id) || !overlaps(a, b, prior)) continue;
          conflicts.set(prior.id, [prior.a, prior.b]);
          added = true;
          if (conflicts.size === 64) break;
        }
      }
      if (!added) break;
      if (conflicts.size === 64) {
        points = build([...conflicts.values()], (attempt + 1) * 6);
        break;
      }
    }
    await this.reserve(points, signal);
    return points;
  }
  async reserve(points: DiagramPoint[], signal: AbortSignal): Promise<void> {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i];
      await this.occupied.append({ ...envelope(a, b), a, b, id: this.serial++ }, signal);
    }
  }
}
