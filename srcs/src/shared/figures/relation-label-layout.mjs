import { polylineIntersectsBox } from "../dsl/dsl-svg-geometry.mjs";
import { intersects as overlaps } from "./figure-geometry.mjs";
import { FigureSpatialIndex } from "./figure-spatial.mjs";

export const relationLeaderNodeGap = 3;
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

export function segmentBounds([a, b]) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

export function segmentsNear(first, second, gap) {
  const [a, b] = first,
    [c, d] = second;
  const cross = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const distance = (p, u, v) => {
    const dx = v.x - u.x,
      dy = v.y - u.y,
      t = clamp(((p.x - u.x) * dx + (p.y - u.y) * dy) / (dx * dx + dy * dy || 1), 0, 1);
    return Math.hypot(p.x - u.x - t * dx, p.y - u.y - t * dy);
  };
  if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return true;
  return Math.min(distance(a, c, d), distance(b, c, d), distance(c, a, b), distance(d, a, b)) <= gap;
}

export function createRelationLabelIndex(nodes, placed, routes) {
  const obstacles = new FigureSpatialIndex(),
    labels = new FigureSpatialIndex(),
    wires = new FigureSpatialIndex(),
    stems = new FigureSpatialIndex();
  for (const node of nodes) obstacles.insert(node, node);
  for (const route of routes)
    for (let i = 1; i < route.length; i++) {
      const segment = [route[i - 1], route[i]];
      wires.insert(segmentBounds(segment), segment);
    }
  let synced = 0;
  return {
    get limits() {
      return obstacles.bounds;
    },
    clearLane(path, owner) {
      for (let i = 1; i < path.length; i++) {
        const segment = [path[i - 1], path[i]],
          bounds = segmentBounds(segment);
        for (const node of obstacles.query(bounds, 3))
          if (!node.enclosureBorder && polylineIntersectsBox(segment, node, 3)) return false;
        for (const box of labels.query(bounds, 4)) if (polylineIntersectsBox(segment, box, 4)) return false;
        for (const stem of stems.query(bounds, 2)) if (segmentsNear(segment, stem, 2)) return false;
        for (const wire of wires.query(bounds, 2)) if (parallelConflict(segment, wire, owner)) return false;
      }
      return true;
    },
    reserveLane(path) {
      for (let i = 1; i < path.length; i++) {
        const segment = [path[i - 1], path[i]];
        wires.insert(segmentBounds(segment), segment);
      }
    },
    reserve(box, owner) {
      const stem = relationLabelStem(owner, box);
      if (stem.length === 2) stems.insert(segmentBounds(stem), stem);
    },
    clear(box, owner) {
      while (synced < placed.length) {
        const other = placed[synced++];
        labels.insert(other, other);
      }
      for (const node of obstacles.query(box, 4)) if (overlaps(box, node, 4)) return false;
      for (const other of labels.query(box, 5)) if (overlaps(box, other, 5)) return false;
      for (const stem of stems.query(box, 3)) if (polylineIntersectsBox(stem, box, 3)) return false;
      for (const wire of wires.query(box, 4)) if (polylineIntersectsBox(wire, box, 4)) return false;
      if (!owner) return true;
      const stem = relationLabelStem(owner, box);
      if (stem.length !== 2) return false;
      const bounds = segmentBounds(stem);
      for (const node of obstacles.query(bounds, relationLeaderNodeGap))
        if (!node.enclosureBorder && polylineIntersectsBox(stem, node, relationLeaderNodeGap)) return false;
      for (const other of labels.query(bounds, 3)) if (polylineIntersectsBox(stem, other, 3)) return false;
      for (const prior of stems.query(bounds, 2)) if (segmentsNear(stem, prior, 2)) return false;
      if (!box.allowWireCrossing)
        for (const wire of wires.query(bounds, 2))
          if (!relationOwnSegment(wire, owner) && segmentsNear(wire, stem, 2)) return false;
      return true;
    },
  };
}

// Both ends are relative to the caption. A partition translation or camera
// clip therefore preserves the exact attachment chosen by the layout pass.
function attached(x, y, size, p) {
  const { width, height } = size;
  const a = { x: p.x - x, y: p.y - y },
    b = { x: clamp(a.x, 0, width), y: clamp(a.y, 0, height) };
  return { x, y, width, height, leader: [a, b] };
}
function* candidateBands(job, bounds, extended = false) {
  const { points, size, region } = job;
  const limits = region ?? bounds;
  const segments = points
    .slice(1)
    .map((b, i) => ({ a: points[i], b, length: Math.hypot(b.x - points[i].x, b.y - points[i].y) }))
    .filter((s) => s.length > 1);
  const extent = Math.max(bounds?.width ?? 0, bounds?.height ?? 0, size.width, size.height);
  function* offsets() {
    if (!extended) {
      yield* [8, 16, 30, 52, 84];
      return;
    }
    for (
      let n = 128;
      n <= extent + size.width + size.height + 256;
      n += Math.max(64, size.height + 10, n / 5)
    )
      yield n;
  }
  for (const offset of offsets()) {
    const candidates = [];
    for (const { a, b, length } of segments) {
      const vertical = Math.abs(b.y - a.y) > Math.abs(b.x - a.x);
      const inset = Math.min(length / 2, 10);
      const samples = new Set([length / 2, inset, length - inset]);
      for (let n = 1; n <= Math.min(12, Math.floor(length / 32)); n++)
        samples.add((n * length) / (Math.min(12, Math.floor(length / 32)) + 1));
      for (const along of samples) {
        const t = along / length,
          p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
        for (const side of [-1, 1])
          for (const alignment of [0.5, 0.08, 0.92, -0.12, 1.12]) {
            const x = vertical
              ? p.x + (side > 0 ? offset : -size.width - offset)
              : p.x - size.width * alignment;
            const y = vertical
              ? p.y - size.height * alignment
              : p.y + (side > 0 ? offset : -size.height - offset);
            const box = attached(x, y, size, p);
            const [u, v] = box.leader;
            const expansion = limits
              ? Math.max(0, limits.x - x) +
                Math.max(0, x + size.width - limits.x - limits.width) +
                Math.max(0, limits.y - y) +
                Math.max(0, y + size.height - limits.y - limits.height)
              : 0;
            const cost =
              (job.preferred
                ? Math.min(40, 0.15 * Math.hypot(x - job.preferred.x, y - job.preferred.y))
                : 0) +
              Math.hypot(u.x - v.x, u.y - v.y) +
              expansion * 0.6 +
              Math.abs(t - 0.5) * 6 +
              Math.abs(alignment - 0.5) * 3;
            candidates.push({ box, cost });
          }
      }
    }
    candidates.sort((a, b) => a.cost - b.cost);
    yield candidates;
  }
}
function* options(job, bounds, extended = false) {
  const choices = [];
  for (const band of candidateBands(job, bounds, extended)) {
    for (let start = 0; start < band.length; start += 64) {
      const batch = band.slice(start, start + 64);
      const clear = yield batch.map((c) => c.box);
      for (let i = 0; i < batch.length; i++)
        if (clear[i]) {
          const c = batch[i];
          if (!choices.some((o) => Math.abs(o.box.x - c.box.x) < 4 && Math.abs(o.box.y - c.box.y) < 4))
            choices.push(c);
        }
      if (choices.length >= 12) break;
    }
    if (choices.length >= 8) break;
    if (!choices.length) {
      // A short, distinct crossing of an ordinary wire is preferable to
      // carrying the caption hundreds of pixels away from its relation.
      for (let start = 0; start < band.length; start += 64) {
        const batch = band.slice(start, start + 64);
        const boxes = batch.map((c) => ({ ...c.box, allowWireCrossing: true }));
        const clear = yield boxes;
        for (let i = 0; i < boxes.length; i++)
          if (clear[i]) choices.push({ box: boxes[i], cost: batch[i].cost + 22 });
        if (choices.length >= 8) break;
      }
    }
    if (choices.length >= 8) break;
  }
  return choices
    .sort((a, b) => a.cost - b.cost)
    .slice(0, 24)
    .map((c) => c.box);
}

const conflicts = (a, b) => {
  const left = relationLabelStem([], a),
    right = relationLabelStem([], b);
  return (
    overlaps(a, b, 5) ||
    polylineIntersectsBox(left, b, 3) ||
    polylineIntersectsBox(right, a, 3) ||
    segmentsNear(left, right, 2)
  );
};

// Resolve competition in a bounded group before committing its slots. A
// contested relation can move an earlier caption to its next free position.
function assign(rows) {
  rows.sort((a, b) => a.choices.length - b.choices.length);
  const assigned = new Map();
  for (const row of rows) {
    for (const choice of row.choices) {
      const blockers = [...assigned].filter(([, box]) => conflicts(choice, box));
      if (blockers.length > 1) continue;
      if (blockers.length) {
        const [prior] = blockers[0];
        const other = prior.choices.find(
          (alt) =>
            !conflicts(choice, alt) &&
            [...assigned].every(([key, box]) => key === prior || !conflicts(alt, box)),
        );
        if (!other) continue;
        assigned.set(prior, other);
      }
      assigned.set(row, choice);
      break;
    }
  }
  return assigned;
}
export function parallelConflict(segment, wire, owner) {
  const [a, b] = segment,
    [c, d] = wire;
  return (
    !relationOwnSegment(wire, owner) &&
    Math.abs((b.x - a.x) * (d.y - c.y) - (b.y - a.y) * (d.x - c.x)) < 0.001 &&
    segmentsNear(segment, wire, 2)
  );
}

// Reserve a new short parallel shaft and put its caption beside it. Keep
// both terminal runs and any domain-specific label-route subset intact.
function* localLane(job) {
  const { points, size } = job;
  for (const gap of [18, 36, 64, Math.max(size.height, size.width) + 12]) {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i],
        dx = b.x - a.x,
        dy = b.y - a.y;
      if ((dx && dy) || Math.hypot(dx, dy) < 24) continue;
      const start = { x: a.x + dx * 0.22, y: a.y + dy * 0.22 },
        end = { x: a.x + dx * 0.78, y: a.y + dy * 0.78 };
      for (const sign of [-1, 1]) {
        const shift = { x: dy ? sign * gap : 0, y: dx ? sign * gap : 0 };
        const u = { x: start.x + shift.x, y: start.y + shift.y },
          v = { x: end.x + shift.x, y: end.y + shift.y };
        const lane = [start, u, v, end],
          route = [...points.slice(0, i), ...lane, ...points.slice(i)];
        if (!(yield { lane })) continue;
        const p = { x: (u.x + v.x) / 2, y: (u.y + v.y) / 2 };
        for (const align of [0.5, 0.08, 0.92]) {
          const x = dy ? p.x + (sign > 0 ? 8 : -size.width - 8) : p.x - size.width * align;
          const y = dx ? p.y + (sign > 0 ? 8 : -size.height - 8) : p.y - size.height * align;
          const box = { ...attached(x, y, size, p), allowWireCrossing: true };
          if (polylineIntersectsBox(route, box, 4)) continue;
          if (yield { box, route }) return { box, lane, i };
        }
      }
    }
  }
}
function insertLane(job, plan) {
  const { lane, i } = plan;
  if (job.fullPoints && job.fullPoints !== job.points) {
    const a = job.points[i - 1],
      b = job.points[i];
    const at = job.fullPoints.findIndex(
      (p, n, all) => p.x === a.x && p.y === a.y && all[n + 1]?.x === b.x && all[n + 1]?.y === b.y,
    );
    if (at < 0) throw Error("标注线段未绑定到完整关系 " + job.id);
    job.fullPoints.splice(at + 1, 0, ...lane);
  }
  job.points.splice(i, 0, ...lane);
}
function collectOptions(job, index, extended = false) {
  const sizes = [
    job.size,
    ...(extended ? [] : (job.wrapSizes?.() ?? [])).filter((size) => size.width < job.size.width),
  ];
  for (const size of sizes) {
    const search = options({ ...job, size }, index.limits, extended);
    let step = search.next();
    while (!step.done) step = search.next(step.value.map((box) => index.clear(box, job.points)));
    if (step.value.length) return step.value;
  }
  return [];
}
export function planRelationLabels(jobs, index, placed) {
  const result = new Map();
  for (let at = 0; at < jobs.length; at += 24) {
    const rows = jobs.slice(at, at + 24).map((job) => ({ job, choices: collectOptions(job, index) }));
    const chosen = assign(rows);
    const commit = (row, box) => {
      placed.push(box);
      index.reserve(box, row.job.points);
      result.set(row.job.id, box);
    };
    for (const [row, box] of chosen) commit(row, box);
    for (const row of rows)
      if (!chosen.has(row)) commit(row, collectOptions(row.job, index)[0] ?? emergencySlot(row.job, index));
  }
  return result;
}
function emergencySlot(job, index) {
  const lanes = localLane(job);
  let next = lanes.next();
  while (!next.done) {
    const query = next.value;
    next = lanes.next(
      query.lane ? index.clearLane(query.lane, job.points) : index.clear(query.box, query.route),
    );
  }
  if (next.value) {
    insertLane(job, next.value);
    index.reserveLane(next.value.lane);
    return next.value.box;
  }
  const distant = collectOptions(job, index, true)[0];
  if (distant) return distant;
  const search = overflowSlots(job, index.limits);
  for (const box of search) if (index.clear(box, job.points)) return box;
  throw Error("无法为关系放置标签 " + job.id);
}
function* overflowSlots({ points, size }, bounds) {
  // Search rows beside this route, independently of other labels' extents.
  for (
    let ring = 1;
    ring <=
    Math.ceil((Math.max(bounds?.height ?? 0, bounds?.width ?? 0) + size.width) / Math.max(24, size.height)) +
      4;
    ring++
  ) {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i],
        p = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      for (const sx of [-1, 1])
        for (const sy of [-1, 1]) {
          const box = attached(
            p.x + sx * ring * 24 - (sx < 0 ? size.width : 0),
            p.y + sy * ring * (size.height + 8) - (sy < 0 ? size.height : 0),
            size,
            p,
          );
          yield { ...box, allowWireCrossing: true };
        }
    }
  }
}
export async function planRelationLabelsAsync(jobs, index) {
  const collect = async (job, extended = false) => {
    const search = options(job, index.limits, extended);
    let step = search.next();
    while (!step.done) step = search.next(await index.clearMany(step.value, job.points));
    return step.value;
  };
  const rows = [];
  for (const job of jobs) rows.push({ job, choices: await collect(job) });
  const chosen = assign(rows),
    result = new Map();
  const commit = async (row, box) => {
    await index.append(box, row.job.points);
    result.set(row.job.id, box);
  };
  for (const [row, box] of chosen) await commit(row, box);
  for (const row of rows)
    if (!chosen.has(row)) {
      let [box] = await collect(row.job);
      if (!box) {
        const lanes = localLane(row.job);
        let next = lanes.next();
        while (!next.done) {
          const query = next.value;
          next = lanes.next(
            query.lane
              ? await index.clearLane(query.lane, row.job.points)
              : (await index.clearMany([query.box], query.route))[0],
          );
        }
        if (next.value) {
          insertLane(row.job, next.value);
          await index.reserveLane(next.value.lane);
          box = next.value.box;
        }
      }
      if (!box) [box] = await collect(row.job, true);
      if (!box)
        for (const candidate of overflowSlots(row.job, index.limits))
          if ((await index.clearMany([candidate], row.job.points))[0]) {
            box = candidate;
            break;
          }
      if (!box) throw Error("无法为关系放置标签 " + row.job.id);
      await commit(row, box);
    }
  return result;
}

/** A caption belongs to its own wire. Preserve that attachment after layout,
 * camera clipping and native-window remounts; the stem is not a second edge. */
export function relationLabelStem(points, box) {
  if (box?.leader) return box.leader.map((p) => ({ x: box.x + p.x, y: box.y + p.y }));
  if (!box || box.unattached || points.length < 2 || polylineIntersectsBox(points, box, 1)) return [];
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value)),
    cx = box.x + box.width / 2,
    cy = box.y + box.height / 2;
  let best = null;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i],
      dx = b.x - a.x,
      dy = b.y - a.y,
      lengthSquared = dx * dx + dy * dy;
    if (!lengthSquared) continue;
    // Keep the attachment inside the shaft so the leader cannot look like
    // a continuation of a node's border or start at an arrowhead.
    const inset = Math.min(0.5, 12 / Math.sqrt(lengthSquared));
    const ratio = clamp(((cx - a.x) * dx + (cy - a.y) * dy) / lengthSquared, inset, 1 - inset);
    const p = { x: a.x + dx * ratio, y: a.y + dy * ratio },
      q = { x: clamp(p.x, box.x, box.x + box.width), y: clamp(p.y, box.y, box.y + box.height) },
      distance = Math.hypot(p.x - q.x, p.y - q.y);
    if (Math.abs(dx * (q.y - p.y) - dy * (q.x - p.x)) < 1e-6) continue;
    if (!best || distance < best.distance) best = { distance, points: [p, q] };
  }
  return best ? best.points.filter((p, i, all) => !i || p.x !== all[i - 1].x || p.y !== all[i - 1].y) : [];
}

/** Segments are persisted as endpoint pairs in both synchronous and paged indices. */
export function relationOwnSegment(segment, owner) {
  const same = (a, b) => a.x === b.x && a.y === b.y;
  return owner
    .slice(1)
    .some(
      (b, i) =>
        (same(owner[i], segment[0]) && same(b, segment[1])) ||
        (same(owner[i], segment[1]) && same(b, segment[0])),
    );
}

/** Open a short gap only in the annotated wire. No canvas-coloured card is
 * painted over an enclosing object; offsets preserve existing dash phases. */
export function relationWirePieces(points, box) {
  if (!box || !polylineIntersectsBox(points, box, 2)) return [{ points, offset: 0 }];
  const left = box.x - 2,
    right = box.x + box.width + 2,
    top = box.y - 2,
    bottom = box.y + box.height + 2,
    result = [];
  let distance = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i],
      dx = b.x - a.x,
      dy = b.y - a.y,
      length = Math.hypot(dx, dy);
    if (!length) continue;
    let lo = 0,
      hi = 1,
      inside = true;
    for (const [p, q] of [
      [-dx, a.x - left],
      [dx, right - a.x],
      [-dy, a.y - top],
      [dy, bottom - a.y],
    ]) {
      if (!p) {
        if (q < 0) {
          inside = false;
          break;
        }
        continue;
      }
      const t = q / p;
      if (p < 0) lo = Math.max(lo, t);
      else hi = Math.min(hi, t);
      if (lo > hi) {
        inside = false;
        break;
      }
    }
    for (const [from, to] of inside
      ? [
          [0, lo],
          [hi, 1],
        ]
      : [[0, 1]]) {
      if (to - from < 1e-8) continue;
      const start = { x: a.x + dx * from, y: a.y + dy * from },
        end = { x: a.x + dx * to, y: a.y + dy * to },
        last = result.at(-1),
        tail = last?.points.at(-1);
      if (tail && Math.abs(tail.x - start.x) < 1e-6 && Math.abs(tail.y - start.y) < 1e-6)
        last.points.push(end);
      else result.push({ points: [start, end], offset: distance + length * from });
    }
    distance += length;
  }
  return result;
}
