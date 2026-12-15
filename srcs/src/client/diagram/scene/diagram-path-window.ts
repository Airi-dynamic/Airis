import type { DiagramBox, DiagramPoint } from "../layout/diagram-layout-types";

export type DiagramPathPiece = {
  points: DiagramPoint[];
  offset: number;
  first: boolean;
  last: boolean;
};

/** Retain the original polyline inside the physical drawing band. Local
 * points avoid sending huge absolute coordinates to SVG; original endpoint
 * flags prevent an arrowhead being invented at a clipped transport boundary.
 * Dashing restarts per SVG subpath, so each piece retains its path-distance
 * offset (SVG 2 painting: https://svgwg.org/svg2-draft/painting.html#StrokeDashing).
 */
export function diagramPathWindow(points: DiagramPoint[], band: DiagramBox): DiagramPathPiece[] {
  const pieces: DiagramPathPiece[] = [];
  let distance = 0,
    previous: DiagramPathPiece | undefined;
  // Match the existing renderer's world-coordinate precision before moving
  // the origin; do not round a second time in the local coordinate system.
  const rounded = (point: DiagramPoint): DiagramPoint => ({
    x: Number(point.x.toFixed(1)),
    y: Number(point.y.toFixed(1)),
  });
  let a = points[0] && rounded(points[0]);
  for (let index = 1; index < points.length; index++) {
    const b = rounded(points[index]),
      dx = b.x - a.x,
      dy = b.y - a.y,
      length = Math.hypot(dx, dy);
    let from = 0,
      to = 1;
    const clip = (start: number, delta: number, low: number, high: number) => {
      if (!delta) return start >= low && start <= high;
      let entry = (low - start) / delta,
        exit = (high - start) / delta;
      if (entry > exit) [entry, exit] = [exit, entry];
      from = Math.max(from, entry);
      to = Math.min(to, exit);
      return from <= to;
    };
    if (length && clip(a.x, dx, band.x, band.x + band.width) && clip(a.y, dy, band.y, band.y + band.height)) {
      const start = { x: a.x + dx * from - band.x, y: a.y + dy * from - band.y },
        end = { x: a.x + dx * to - band.x, y: a.y + dy * to - band.y },
        tail = previous?.points.at(-1);
      if (!previous || from !== 0 || tail?.x !== start.x || tail.y !== start.y) {
        previous = {
          points: [start, end],
          offset: distance + length * from,
          first: index === 1 && from === 0,
          last: false,
        };
        pieces.push(previous);
      } else previous.points.push(end);
      previous.last = index === points.length - 1 && to === 1;
      if (to !== 1) previous = undefined;
    } else previous = undefined;
    distance += length;
    a = b;
  }
  return pieces;
}
