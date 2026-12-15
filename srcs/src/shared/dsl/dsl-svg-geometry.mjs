/** Shared SVG geometry. Coordinates are SVG user units, never CSS pixels. */
export function polylineSegments(points) {
  return points.slice(1).map((end, index) => ({ start: points[index], end }));
}

/** Liang–Barsky clipping covers orthogonal and diagonal segments and grazing. */
export function polylineIntersectsBox(points, box, padding = 0) {
  const left = box.x - padding,
    top = box.y - padding;
  const right = box.x + box.width + padding,
    bottom = box.y + box.height + padding;
  return polylineSegments(points).some(({ start: a, end: b }) => {
    const dx = b.x - a.x,
      dy = b.y - a.y;
    let low = 0,
      high = 1;
    for (const [p, q] of [
      [-dx, a.x - left],
      [dx, right - a.x],
      [-dy, a.y - top],
      [dy, bottom - a.y],
    ]) {
      if (p === 0) {
        if (q < 0) return false;
        continue;
      }
      const ratio = q / p;
      if (p < 0) low = Math.max(low, ratio);
      else high = Math.min(high, ratio);
      if (low > high) return false;
    }
    return true;
  });
}

export function arrowHeadPoints(tip, previous, size = 9) {
  const dx = tip.x - previous.x,
    dy = tip.y - previous.y;
  const length = Math.hypot(dx, dy);
  if (!length || !(size > 0)) return [];
  const ux = dx / length,
    uy = dy / length,
    half = size * 0.55;
  const x = tip.x - ux * size,
    y = tip.y - uy * size;
  return [{ ...tip }, { x: x - uy * half, y: y + ux * half }, { x: x + uy * half, y: y - ux * half }];
}

/** One outline owns the head and shaft, including the fork in an RPC arrow.
 * Async messages retain a real gap before the head instead of painting a
 * dashed stroke through the triangle. Works in either horizontal direction. */
export function messageArrow(kind, from, to, center = 7, size = 9) {
  const sign = to >= from ? 1 : -1;
  size = Math.min(size, Math.abs(to - from) / 2);
  const back = to - sign * size,
    half = size * 0.55;
  if (kind === "async")
    return {
      body: `M${back} ${center - half} L${to} ${center} L${back} ${center + half} Z`,
      dash: `M${from} ${center} H${back - sign * 4}`,
    };
  const outer = kind === "rpc" ? 2.25 : 0.75;
  const points = [
    [from, center - outer],
    [back, center - outer],
    [back, center - half],
    [to, center],
    [back, center + half],
    [back, center + outer],
    [from, center + outer],
  ];
  if (kind === "rpc")
    points.push([from, center + 0.75], [back, center + 0.75], [back, center - 0.75], [from, center - 0.75]);
  return { body: points.map(([x, y], index) => `${index ? "L" : "M"}${x} ${y}`).join(" ") + " Z", dash: "" };
}
