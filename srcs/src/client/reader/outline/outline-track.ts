export type TrackRow = {
  id: string;
  depth: number;
  top: number;
  height: number;
  folded?: boolean;
  ancestor?: boolean;
  leaf?: boolean;
  hexagon?: boolean;
  ghost?: boolean;
  /** A native map can expose several complete runs while intervening rows prepare. */
  breakBefore?: boolean;
  x?: number;
  alpha?: number;
  /** A row entering or leaving the outline shrinks its rail insets with its height. */
  insetScale?: number;
};
export const outlineDepthX = (depth: number) => 24 + (depth - 1) * 8;
/** Rail and fold junctions use one coordinate system, independent of CSS glyphs. */
export const outlineNode = (row: TrackRow) => ({
  x: row.x ?? outlineDepthX(row.depth),
  y: row.top + 17 * (row.insetScale ?? 1),
});
const outlineStart = (row: TrackRow) => row.top + 8 * (row.insetScale ?? 1);
export const outlineEnd = (row: TrackRow) =>
  Math.max(outlineStart(row), row.top + row.height - 2 * (row.insetScale ?? 1));
export type TrackSegment = { start: number; length: number };
export type OutlineTrack = { d: string; length: number; segments: Map<string, TrackSegment> };
/** Both directory trees join successive visible rows with this same curve. */
export function outlineConnector(from: [number, number], to: [number, number]): string {
  if (from[0] === to[0]) return `L ${to[0]} ${to[1]}`;
  const mid = (from[1] + to[1]) / 2;
  return `C ${from[0]} ${mid} ${to[0]} ${mid} ${to[0]} ${to[1]}`;
}
/** Nimbus-style continuous rail. All geometry comes from the bounded outline window. */
export function outlineTrack(rows: TrackRow[]): OutlineTrack {
  let d = "",
    length = 0,
    previousX = 0,
    previousY = 0;
  const segments = new Map<string, TrackSegment>();
  const cubicLength = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    x3: number,
    y3: number,
  ) => {
    let result = 0,
      x = x0,
      y = y0;
    for (let i = 1; i <= 32; i++) {
      const t = i / 32,
        u = 1 - t;
      const nx = u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3;
      const ny = u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3;
      result += Math.hypot(nx - x, ny - y);
      x = nx;
      y = ny;
    }
    return result;
  };
  rows.forEach((row, index) => {
    const x = row.x ?? outlineDepthX(row.depth),
      y = outlineStart(row),
      end = outlineEnd(row);
    if (!index || row.breakBefore) d += `M ${x} ${y}`;
    else {
      d += ` ${outlineConnector([previousX, previousY], [x, y])}`;
      if (x === previousX) length += Math.abs(y - previousY);
      else {
        const mid = (previousY + y) / 2;
        length += cubicLength(previousX, previousY, previousX, mid, x, mid, x, y);
      }
    }
    const start = length;
    d += ` L ${x} ${end}`;
    length += end - y;
    segments.set(row.id, { start, length: end - y });
    previousX = x;
    previousY = end;
  });
  return { d, length, segments };
}

/** Rebase an in-flight dash by stable row identity when the virtual window moves. */
export function rebaseTrackDistance(distance: number, from: OutlineTrack, to: OutlineTrack): number | null {
  let previous: [string, TrackSegment] | undefined;
  for (const [id, segment] of from.segments) {
    const next = to.segments.get(id);
    if (distance >= segment.start && distance <= segment.start + segment.length && next)
      return next.start + (segment.length ? (distance - segment.start) / segment.length : 0) * next.length;
    if (previous && distance >= previous[1].start + previous[1].length && distance < segment.start) {
      const before = to.segments.get(previous[0]);
      if (before && next) {
        const end = previous[1].start + previous[1].length;
        return (
          before.start +
          before.length +
          ((distance - end) / (segment.start - end)) * (next.start - before.start - before.length)
        );
      }
      return null;
    }
    previous = [id, segment];
  }
  return null;
}
