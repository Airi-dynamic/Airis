/** Shape intersections shared by native layouts and the ELK browser adapter. */
export function shapeBoundary(box, target, { cap = 12, round = 8 } = {}) {
  const { x, y, width: w, height: h } = box,
    cx = x + w / 2,
    cy = y + h / 2,
    dx = target.x - cx,
    dy = target.y - cy;
  if (!dx && !dy) return { x: cx + w / 2, y: cy };
  let t = Math.min(dx ? Math.abs(w / 2 / dx) : Infinity, dy ? Math.abs(h / 2 / dy) : Infinity);
  if (box.shape === "circle") t = 1 / Math.sqrt((dx / (w / 2)) ** 2 + (dy / (h / 2)) ** 2);
  else if (box.shape === "diamond") t = 1 / (Math.abs(dx) / (w / 2) + Math.abs(dy) / (h / 2));
  else if (box.shape === "cylinder") {
    const yy = cy + dy * t;
    if (yy < y + cap || yy > y + h - cap) {
      const ey = yy < y + cap ? y + cap : y + h - cap,
        a = (dx / (w / 2)) ** 2 + (dy / cap) ** 2,
        b = (2 * (cy - ey) * dy) / cap ** 2,
        c = ((cy - ey) / cap) ** 2 - 1;
      t = (-b + Math.sqrt(Math.max(0, b * b - 4 * a * c))) / (2 * a);
    }
  } else if (box.shape === "round") {
    const r = Math.min(round, w / 2, h / 2),
      px = cx + dx * t,
      py = cy + dy * t;
    if (Math.abs(px - cx) > w / 2 - r && Math.abs(py - cy) > h / 2 - r) {
      const ex = cx + Math.sign(dx) * (w / 2 - r),
        ey = cy + Math.sign(dy) * (h / 2 - r),
        a = dx * dx + dy * dy,
        b = 2 * ((cx - ex) * dx + (cy - ey) * dy),
        c = (cx - ex) ** 2 + (cy - ey) ** 2 - r * r;
      t = (-b + Math.sqrt(Math.max(0, b * b - 4 * a * c))) / (2 * a);
    }
  }
  return {
    x: Math.max(x, Math.min(x + w, cx + dx * t)),
    y: Math.max(y, Math.min(y + h, cy + dy * t)),
  };
}
/** Clip an already routed terminal along its own axis. Re-aiming it from
 * the shape centre would tilt an otherwise horizontal/vertical wire. */
export function orthogonalShapeBoundary(box, anchor, adjacent, { cap = 12, round = 8 } = {}) {
  const horizontal = Math.abs(anchor.y - adjacent.y) < 0.001,
    vertical = Math.abs(anchor.x - adjacent.x) < 0.001;
  if (!horizontal && !vertical) return shapeBoundary(box, adjacent, { cap, round });
  const { x, y, width: w, height: h } = box,
    cx = x + w / 2,
    cy = y + h / 2,
    cross = horizontal ? Math.max(y, Math.min(y + h, anchor.y)) : Math.max(x, Math.min(x + w, anchor.x)),
    delta = Math.abs(cross - (horizontal ? cy : cx)),
    half = horizontal ? w / 2 : h / 2,
    other = horizontal ? h / 2 : w / 2,
    sign = Math.sign(horizontal ? adjacent.x - cx : adjacent.y - cy) || 1,
    root = (value) => Math.sqrt(Math.max(0, value));
  let distance = half;
  if (box.shape === "circle") distance = half * root(1 - (delta / other) ** 2);
  else if (box.shape === "diamond") distance = half * (1 - delta / other);
  else if (box.shape === "round") {
    const radius = Math.min(round, w / 2, h / 2);
    if (delta > other - radius) distance = half - radius + root(radius ** 2 - (delta - other + radius) ** 2);
  } else if (box.shape === "cylinder") {
    if (horizontal && delta > h / 2 - cap) distance = (w / 2) * root(1 - ((delta - h / 2 + cap) / cap) ** 2);
    if (vertical) distance = h / 2 - cap + cap * root(1 - (delta / (w / 2)) ** 2);
  }
  return horizontal ? { x: cx + sign * distance, y: cross } : { x: cross, y: cy + sign * distance };
}
export const intersects = (a, b, gap = 0) =>
  a.x < b.x + b.width + gap &&
  a.x + a.width + gap > b.x &&
  a.y < b.y + b.height + gap &&
  a.y + a.height + gap > b.y;
const inside = (p, r) => p.x > r.x && p.x < r.x + r.width && p.y > r.y && p.y < r.y + r.height;
const clear = (a, b, rects) =>
  !rects.some((r) =>
    a.x === b.x
      ? a.x > r.x && a.x < r.x + r.width && Math.max(a.y, b.y) > r.y && Math.min(a.y, b.y) < r.y + r.height
      : a.y > r.y && a.y < r.y + r.height && Math.max(a.x, b.x) > r.x && Math.min(a.x, b.x) < r.x + r.width,
  );
const compact = (points) =>
  points
    .filter((p, i) => !i || p.x !== points[i - 1].x || p.y !== points[i - 1].y)
    .filter(
      (p, i, a) =>
        !i ||
        i === a.length - 1 ||
        !(
          ((a[i - 1].x === p.x && p.x === a[i + 1].x) || (a[i - 1].y === p.y && p.y === a[i + 1].y)) &&
          (p.x - a[i - 1].x) * (a[i + 1].x - p.x) + (p.y - a[i - 1].y) * (a[i + 1].y - p.y) > 0
        ),
    );
/** Route between free shape ports. Search keeps elbows orthogonal, including
 * self/return edges, and charges for sharing an already occupied wire.
 * @param {{paths?: {x:number,y:number}[][], offset?:number, sourceFaces?:number[]|null, targetFaces?:number[]|null, clearance?:number, sourceDirection?:number, targetDirection?:number, separateWires?:boolean|"prefer", sourceCentered?:boolean, targetCentered?:boolean}} options
 * @returns {{x:number,y:number}[]}
 */
export function routeFigureEdge(source, target, obstacles, width, height, preferred = [], options = {}) {
  const {
    paths = [],
    offset = 0,
    sourceFaces = null,
    targetFaces = null,
    clearance = 5,
    sourceDirection = 0,
    targetDirection = 0,
    separateWires = false,
    sourceCentered = false,
    targetCentered = false,
  } = options;
  if (preferred.length) {
    const nodes = [source, ...preferred.map((p) => ({ x: p.x, y: p.y, width: 0, height: 0 })), target],
      result = [];
    for (let i = 1; i < nodes.length; i++) {
      const part = routeFigureEdge(nodes[i - 1], nodes[i], obstacles, width, height, [], {
        ...options,
        paths: result.length ? [...paths, result] : paths,
      });
      result.push(...(result.length ? part.slice(1) : part));
    }
    return compact(result);
  }
  const rects = obstacles.map((r) => ({
    x: r.x - clearance,
    y: r.y - clearance,
    width: r.width + clearance * 2,
    height: r.height + clearance * 2,
  }));
  const sharesWire = (a, b) =>
    paths.some((path) =>
      path.slice(1).some((d, index) => {
        const c = path[index];
        if (a.y === b.y && c.y === d.y && Math.abs(a.y - c.y) < 4)
          return (
            Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) -
              Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) >
            0.01
          );
        if (a.x === b.x && c.x === d.x && Math.abs(a.x - c.x) < 4)
          return (
            Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) -
              Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)) >
            0.01
          );
        return false;
      }),
    );
  // An unobstructed common axis needs no escape elbows. In particular, two
  // nearby objects can be less than two 16px stems apart. Their real boundaries
  // still admit a straight connection. Prefer a shared coordinate inside both
  // faces over two independently chosen centre ports.
  if (source !== target) {
    const candidates = [];
    for (const horizontal of [true, false]) {
      const primary = horizontal ? "x" : "y",
        cross = horizontal ? "y" : "x",
        extent = horizontal ? "width" : "height",
        span = horizontal ? "height" : "width",
        forward = source[primary] + source[extent] <= target[primary],
        backward = target[primary] + target[extent] <= source[primary];
      if (!forward && !backward) continue;
      const sf = horizontal ? (forward ? 0 : 1) : forward ? 2 : 3,
        tf = sf ^ 1;
      if ((sourceFaces && !sourceFaces.includes(sf)) || (targetFaces && !targetFaces.includes(tf))) continue;
      const sourceMid = source[cross] + source[span] / 2,
        targetMid = target[cross] + target[span] / 2,
        inset = (b) => Math.min(18, b[span] / 4),
        low = Math.max(source[cross] + inset(source), target[cross] + inset(target)),
        high = Math.min(
          source[cross] + source[span] - inset(source),
          target[cross] + target[span] - inset(target),
        );
      if (low > high) continue;
      for (const value of new Set([sourceMid, targetMid, (low + high) / 2])) {
        if (
          value < low ||
          value > high ||
          (sourceCentered && value !== sourceMid) ||
          (targetCentered && value !== targetMid)
        )
          continue;
        const boundary = (box, face) => {
          if (!box.width && !box.height) return { x: box.x, y: box.y };
          const mid = box[cross] + box[span] / 2,
            distance = box[extent] / 2 || 1;
          return shapeBoundary(box, {
            [primary]: box[primary] + box[extent] / 2 + (face % 2 ? -1 : 1) * 1e5,
            [cross]: mid + ((value - mid) * 1e5) / distance,
          });
        };
        const a = boundary(source, sf),
          b = boundary(target, tf);
        if (Math.abs(a[cross] - b[cross]) > 0.001) continue;
        // Avoid numerical almost-straight segments in shared path output.
        b[cross] = a[cross];
        if (
          !clear(
            a,
            b,
            rects.filter((rect) => !inside(a, rect) && !inside(b, rect)),
          ) ||
          sharesWire(a, b)
        )
          continue;
        candidates.push({ points: [a, b], cost: Math.abs(value - sourceMid) + Math.abs(value - targetMid) });
      }
    }
    if (candidates.length) return candidates.sort((a, b) => a.cost - b.cost)[0].points;
  }
  const ports = (box) =>
    box.width === 0 && box.height === 0
      ? [{ anchor: { x: box.x, y: box.y }, point: { x: box.x, y: box.y }, face: 0 }]
      : [
          { x: 1, y: 0 },
          { x: -1, y: 0 },
          { x: 0, y: 1 },
          { x: 0, y: -1 },
        ]
          .flatMap((normal, face) => {
            const cx = box.x + box.width / 2,
              cy = box.y + box.height / 2;
            const span = normal.x ? box.height : box.width;
            const limit = Math.max(0, span / 2 - Math.min(18, span / 4));
            const candidates = [
              ...new Set(
                ((box === source ? sourceCentered : targetCentered)
                  ? [0]
                  : [offset, 0, limit, -limit, limit / 2, -limit / 2, 12, -12]
                ).map((value) => Math.max(-limit, Math.min(limit, value))),
              ),
            ].map((shift) => {
              const anchor = shapeBoundary(box, {
                x: cx + normal.x * 1e5 + (normal.y ? (shift * 1e5) / (box.height / 2 || 1) : 0),
                y: cy + normal.y * 1e5 + (normal.x ? (shift * 1e5) / (box.width / 2 || 1) : 0),
              });
              const separation = Math.min(
                Infinity,
                ...paths
                  .flatMap((path) => [path[0], path.at(-1)])
                  .map((point) => Math.hypot(point.x - anchor.x, point.y - anchor.y)),
              );
              const point = { x: anchor.x + normal.x * 16, y: anchor.y + normal.y * 16 };
              return {
                anchor,
                point,
                separation,
                shift,
                // A diamond/circle boundary is inside its bounding rectangle
                // away from the centre. Rank only stems that actually escape
                // that rectangle, otherwise occupied ports can select a sealed
                // candidate and discard a perfectly usable central port.
                clear:
                  (separateWires !== true || !sharesWire(anchor, point)) &&
                  !rects.some((r) => inside(point, r)) &&
                  clear(
                    anchor,
                    point,
                    rects.filter((r) => !inside(anchor, r)),
                  ),
              };
            });
            // A wire entering a node and another leaving the same face must
            // not share their final 16px stem. The route cost only evaluates
            // the free channel, so allocate distinct boundary ports first.
            // Keep alternative ports until the route search: the farthest
            // candidate can be fenced off by earlier wires even if its stem is clear.
            if (separateWires === true)
              return candidates
                .filter((candidate) => candidate.clear)
                .sort((a, b) => b.separation - a.separation)
                .map(({ anchor, point }) => ({ anchor, point, face }));
            const { anchor, point } =
              candidates
                .filter((candidate) => candidate.clear && candidate.separation >= 12)
                .sort((a, b) => Math.abs(a.shift - offset) - Math.abs(b.shift - offset))[0] ??
              candidates.find((candidate) => candidate.clear) ??
              candidates[0];
            return { anchor, point, face };
          })
          .filter(
            (p) =>
              (separateWires !== true || !sharesWire(p.anchor, p.point)) &&
              !rects.some((r) => inside(p.point, r)) &&
              clear(
                p.anchor,
                p.point,
                rects.filter((r) => !inside(p.anchor, r)),
              ),
          );
  const starts = ports(source).filter((p) => !sourceFaces || sourceFaces.includes(p.face)),
    ends = ports(target).filter((p) => !targetFaces || targetFaces.includes(p.face));
  // Half-pitch candidates let a terminal escape between two occupied 12px
  // channels. A grid containing only full-pitch offsets can falsely seal it in.
  const xs = [
    ...new Set([
      -36,
      width + 36,
      ...starts.map((p) => p.point.x),
      ...ends.map((p) => p.point.x),
      ...rects.flatMap((r) => [r.x - 12, r.x + r.width + 12]),
      ...(separateWires
        ? paths.flatMap((path) => path.flatMap((p) => [p.x - 12, p.x - 6, p.x + 6, p.x + 12]))
        : []),
      ...preferred.map((p) => p.x),
    ]),
  ].sort((a, b) => a - b);
  const ys = [
    ...new Set([
      -36,
      height + 36,
      ...starts.map((p) => p.point.y),
      ...ends.map((p) => p.point.y),
      ...rects.flatMap((r) => [r.y - 12, r.y + r.height + 12]),
      ...(separateWires
        ? paths.flatMap((path) => path.flatMap((p) => [p.y - 12, p.y - 6, p.y + 6, p.y + 12]))
        : []),
      ...preferred.map((p) => p.y),
    ]),
  ].sort((a, b) => a - b);
  const count = xs.length * ys.length,
    key = (x, y) => y * xs.length + x;
  const point = (k) => ({ x: xs[k % xs.length], y: ys[Math.floor(k / xs.length)] });
  const terminal = new Map(ends.map((p) => [key(xs.indexOf(p.point.x), ys.indexOf(p.point.y)), p]));
  const heap = [],
    cost = new Map(),
    previous = new Map(),
    arrivals = new Map();
  const shareArrivals = source !== target && separateWires === true;
  const push = (row) => {
    let i = heap.length;
    heap.push(row);
    while (i) {
      let p = (i - 1) >> 1;
      if (heap[p].score <= row.score) break;
      heap[i] = heap[p];
      i = p;
    }
    heap[i] = row;
  };
  const pop = () => {
    const first = heap[0],
      last = heap.pop();
    if (heap.length) {
      let i = 0;
      while (i * 2 + 1 < heap.length) {
        let c = i * 2 + 1;
        if (c + 1 < heap.length && heap[c + 1].score < heap[c].score) c++;
        if (heap[c].score >= last.score) break;
        heap[i] = heap[c];
        i = c;
      }
      heap[i] = last;
    }
    return first;
  };
  const distances = new Map();
  const heuristic = (p, k) => {
    let distance = distances.get(k);
    if (distance === undefined) {
      distance = Math.min(...ends.map((e) => Math.abs(e.point.x - p.x) + Math.abs(e.point.y - p.y)));
      distances.set(k, distance);
    }
    return distance;
  };
  // Start ports and arrival directions share the same immutable grid. Cache
  // geometric edge costs within this route, while keeping each search state's
  // turn/terminal rules and heap order unchanged. Sparse storage follows only
  // visited edges, rather than allocating the whole coordinate cross product.
  const edges = new Map();
  const wireCost = (a, b) => {
    let penalty = 0;
    for (const ps of paths)
      for (let i = 1; i < ps.length; i++) {
        const c = ps[i - 1],
          d = ps[i];
        if (a.y === b.y && c.y === d.y && Math.abs(a.y - c.y) < 12) {
          const overlap =
            Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) -
            Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x));
          if (overlap > 0) {
            if (separateWires === true && Math.abs(a.y - c.y) < 4) return Infinity;
            penalty += overlap * (separateWires === "prefer" ? 20 : 3) + 30;
          }
        } else if (a.x === b.x && c.x === d.x && Math.abs(a.x - c.x) < 12) {
          const overlap =
            Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) -
            Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y));
          if (overlap > 0) {
            if (separateWires === true && Math.abs(a.x - c.x) < 4) return Infinity;
            penalty += overlap * (separateWires === "prefer" ? 20 : 3) + 30;
          }
        } else if (
          a.y === b.y &&
          c.x === d.x &&
          c.x > Math.min(a.x, b.x) &&
          c.x < Math.max(a.x, b.x) &&
          a.y > Math.min(c.y, d.y) &&
          a.y < Math.max(c.y, d.y)
        )
          penalty += 24;
        else if (
          a.x === b.x &&
          c.y === d.y &&
          a.x > Math.min(c.x, d.x) &&
          a.x < Math.max(c.x, d.x) &&
          c.y > Math.min(a.y, b.y) &&
          c.y < Math.max(a.y, b.y)
        )
          penalty += 24;
      }
    return penalty;
  };
  starts.forEach((p, index) => {
    const k = key(xs.indexOf(p.point.x), ys.indexOf(p.point.y)),
      state = (index * count + k) * 5;
    cost.set(state, 0);
    push({ state, score: heuristic(p.point, k), g: 0 });
  });
  while (heap.length) {
    const { state, g } = pop();
    if (cost.get(state) !== g) continue;
    const group = Math.floor(state / 5),
      k = group % count,
      index = Math.floor(group / count),
      dir = state % 5,
      p = point(k),
      end = terminal.get(k);
    const priorState = previous.get(state),
      priorPoint = priorState === undefined ? null : point(Math.floor(priorState / 5) % count);
    const heading = (a, b) => (b.x > a.x ? 1 : b.x < a.x ? 2 : b.y > a.y ? 3 : 4);
    if (
      end &&
      (!targetDirection || (priorPoint && heading(priorPoint, p) === targetDirection)) &&
      (!priorPoint || !target.width || heading(priorPoint, p) === [2, 1, 4, 3][end.face]) &&
      !(source === target && end.face === starts[index].face)
    ) {
      const result = [];
      let at = state;
      while (at !== undefined) {
        result.push(point(Math.floor(at / 5) % count));
        at = previous.get(at);
      }
      return compact([starts[index].anchor, ...result.reverse(), end.anchor]);
    }
    const x = k % xs.length,
      y = Math.floor(k / xs.length);
    for (const [nx, ny, nd] of [
      [x - 1, y, 2],
      [x + 1, y, 1],
      [x, y - 1, 4],
      [x, y + 1, 3],
    ]) {
      if (nx < 0 || ny < 0 || nx >= xs.length || ny >= ys.length) continue;
      const nk = key(nx, ny),
        q = point(nk);
      if (dir && nd === [2, 1, 4, 3][dir - 1]) continue;
      if (!dir && sourceDirection && heading(p, q) !== sourceDirection) continue;
      if (!dir && source.width && heading(p, q) !== [1, 2, 3, 4][starts[index].face]) continue;
      const edge = k * 4 + nd - 1;
      let travel = edges.get(edge);
      if (travel === undefined) {
        travel = rects.some((r) => inside(q, r)) || !clear(p, q, rects) ? Infinity : wireCost(p, q);
        edges.set(edge, travel);
      }
      if (travel === Infinity) continue;
      const next = (index * count + nk) * 5 + nd,
        ng = g + Math.abs(q.x - p.x) + Math.abs(q.y - p.y) + (dir && dir !== nd ? 18 : 0) + travel;
      // After leaving a port, the future cost depends only on position and
      // arrival direction. A cheaper arrival from another port dominates this
      // one. Self edges retain port identity because their terminal face rule
      // depends on which face they left.
      const arrival = nk * 5 + nd;
      if (shareArrivals && ng >= (arrivals.get(arrival) ?? Infinity)) continue;
      if (ng < (cost.get(next) ?? Infinity)) {
        if (shareArrivals) arrivals.set(arrival, ng);
        cost.set(next, ng);
        previous.set(next, state);
        push({ state: next, g: ng, score: ng + heuristic(q, nk) });
      }
    }
  }
  throw Error(
    "图形端点被其他图元覆盖，无法绘制连接：" +
      (source.item?.id || source.nodeId || source.id || "source") +
      " → " +
      (target.item?.id || target.nodeId || target.id || "target"),
  );
}
