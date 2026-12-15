import { FigureSpatialIndex } from "./figure-spatial.mjs";

/** Orthogonal crossovers are not junctions. Index the vertical runs once;
 * horizontal runs bridge them without moving ports, labels or arrowheads. */
export function figureWirePainter(routes) {
  const verticals = new FigureSpatialIndex();
  for (const points of routes)
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i];
      if (a.x !== b.x || a.y === b.y) continue;
      const box = { x: a.x, y: Math.min(a.y, b.y), width: 0, height: Math.abs(a.y - b.y) };
      verticals.insert(box, box);
    }
  return (points, bridgesOnly = false) => {
    if (!points.length) return "";
    const output = bridgesOnly ? [] : [`M ${points[0].x} ${points[0].y}`];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i];
      if (a.y === b.y && a.x !== b.x) {
        const direction = Math.sign(b.x - a.x),
          box = { x: Math.min(a.x, b.x), y: a.y, width: Math.abs(a.x - b.x), height: 0 },
          crosses = [
            ...new Set(
              [...verticals.query(box)]
                .filter(
                  (run) =>
                    run.x > box.x + 6 &&
                    run.x < box.x + box.width - 6 &&
                    a.y > run.y + 3 &&
                    a.y < run.y + run.height - 3,
                )
                .map((run) => run.x),
            ),
          ].sort((x, y) => direction * (x - y));
        let previous = a.x;
        for (const x of crosses) {
          if (Math.abs(x - previous) < 8) continue;
          output.push(
            `${bridgesOnly ? "M" : "L"} ${x - direction * 4} ${a.y} Q ${x} ${a.y - 8} ${x + direction * 4} ${a.y}`,
          );
          previous = x;
        }
      }
      if (!bridgesOnly) output.push(`L ${b.x} ${b.y}`);
    }
    return output.join(" ");
  };
}
