import coastlines from "../../src/client/wargames/coastlines.json";
import { DotField } from "./dot-field";
import type { GroundPoint } from "./ground-fix";
import type { contactPass } from "./orbits";

type Pass = ReturnType<typeof contactPass>;
type Sample = ReturnType<Pass["frame"]>;
type Vector = [number, number, number];
const rad = Math.PI / 180;
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
function unit(lon: number, lat: number): Vector {
  return [
    Math.cos(lat * rad) * Math.cos(lon * rad),
    Math.cos(lat * rad) * Math.sin(lon * rad),
    Math.sin(lat * rad),
  ];
}

// Sample the world land mask through the inverse orthographic projection.
// This also clips continents cleanly where the globe turns away from the viewer.
let mask: Uint8ClampedArray | undefined;
function landMask() {
  if (mask) return mask;
  const canvas = document.createElement("canvas");
  canvas.width = 720;
  canvas.height = 360;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  for (const ring of coastlines) {
    ctx.beginPath();
    ring.forEach(([lon, lat], i) => {
      if (i) ctx.lineTo(2 * (lon + 180), 2 * (90 - lat));
      else ctx.moveTo(2 * (lon + 180), 2 * (90 - lat));
    });
    ctx.closePath();
    ctx.fill();
  }
  return (mask = ctx.getImageData(0, 0, 720, 360).data);
}

// Orthographic limb view. The local horizontal axis follows the ground track.
// Holding this camera fixed makes a change in position belong to the satellite.
export function limbPlot(observer: GroundPoint, pass: Pass, seconds: number) {
  const up = unit(observer.lon, observer.lat);
  const a = pass.ephemeris.find((p) => p.time >= seconds);
  const b = pass.ephemeris.find((p) => p.time >= seconds + 16);
  let course = 0;
  if (a && b) {
    const v = unit(a.lon, a.lat),
      w = unit(b.lon, b.lat);
    const motion: Vector = [w[0] - v[0], w[1] - v[1], w[2] - v[2]];
    course = Math.atan2(
      dot(motion, unit(observer.lon, observer.lat + 90)),
      dot(motion, unit(observer.lon + 90, 0)),
    );
  }
  const east = unit(observer.lon + 90, 0),
    north = unit(observer.lon, observer.lat + 90);
  const right = east.map((v, i) => v * Math.cos(course) + north[i] * Math.sin(course)) as Vector;
  const normal = cross(right, up),
    tilt = 0.2;
  const front = normal.map((v, i) => v * Math.cos(tilt) + up[i] * Math.sin(tilt)) as Vector;
  const vertical = cross(front, right);
  const cx = 116,
    cy = 117,
    radius = 91;
  const field = () => new DotField(232, 112);
  function project(lon: number, lat: number, height = 0) {
    const p = unit(lon, lat),
      k = radius * (1 + height / 6371);
    const x = k * dot(p, right),
      y = k * dot(p, vertical);
    if (dot(p, front) < 0 && x * x + y * y < radius * radius) return;
    return { x: cx + x, y: cy - y };
  }
  type Pixel = ReturnType<typeof project>;
  function segment(layer: DotField, prev: Pixel, pt: Pixel) {
    if (prev && pt) layer.line(prev.x, prev.y, pt.x, pt.y);
  }
  const terrain = field(),
    grid = field(),
    land = field(),
    predicted = field();
  const mask = landMask();
  if (mask)
    for (let y = 0; y < 112; y++)
      for (let x = 0; x < 232; x++) {
        const u = (x - cx) / radius,
          v = (cy - y) / radius,
          z2 = 1 - u * u - v * v;
        if (z2 < 0) continue;
        const z = Math.sqrt(z2);
        const component = (i: number) => right[i] * u + vertical[i] * v + front[i] * z;
        const lon = Math.atan2(component(1), component(0)) / rad,
          lat = Math.asin(Math.max(-1, Math.min(1, component(2)))) / rad;
        const ix = Math.min(719, Math.floor(2 * (lon + 180))),
          iy = Math.min(359, Math.floor(2 * (90 - lat)));
        if (mask[(iy * 720 + ix) * 4 + 3] > 127 && (x + 2 * y) % 4 < (z > 0.45 ? 2 : 1)) terrain.dot(x, y);
      }
  function arc(points: [number, number][]) {
    let prev: Pixel;
    for (const [lon, lat] of points) {
      const p = project(lon, lat);
      segment(grid, prev, p);
      prev = p;
    }
  }
  for (let lon = -180; lon < 180; lon += 30) arc(Array.from({ length: 91 }, (_, i) => [lon, -90 + i * 2]));
  for (let lat = -60; lat <= 60; lat += 30) arc(Array.from({ length: 181 }, (_, i) => [-180 + i * 2, lat]));
  // The section fan is engraved on the same plane as the outer angular scale.
  for (let deg = -75; deg <= 75; deg += 15) {
    const a = deg * rad;
    for (let r = 4; r < radius; r += 3) grid.dot(cx + r * Math.sin(a), cy - r * Math.cos(a));
  }
  for (const shore of coastlines) {
    let prev: Pixel;
    for (const [x, y] of shore) {
      const p = project(x, y);
      segment(land, prev, p);
      prev = p;
    }
  }
  for (let angle = -90; angle <= 90; angle += 0.4) {
    const s = Math.sin(rad * angle),
      c = Math.cos(rad * angle);
    land.dot(cx + radius * s, cy - radius * c);
  }
  for (let angle = -80; angle <= 80; angle += 10) {
    const s = Math.sin(rad * angle),
      c = Math.cos(rad * angle);
    grid.line(cx + (radius + 2) * s, cy - (radius + 2) * c, cx + (radius + 4) * s, cy - (radius + 4) * c);
  }
  // Dash length follows screen distance, so dots do not bunch up at the limb.
  let last: Pixel,
    run = 0;
  for (const p of pass.ephemeris) {
    const pt = project(p.lon, p.lat, p.height);
    if (last && pt) {
      const dx = pt.x - last.x,
        dy = pt.y - last.y,
        length = Math.hypot(dx, dy);
      for (let s = 0; s < length; s += 0.55)
        if ((run + s) % 4 < 1.5) predicted.dot(last.x + (dx * s) / length, last.y + (dy * s) / length);
      run += length;
    }
    last = pt;
  }
  const station = project(observer.lon, observer.lat)!;
  const first = pass.frame(seconds);
  const target = first.target && project(first.target.lon, first.target.lat, first.target.height);
  let second: string | undefined,
    best = Infinity;
  if (target)
    for (const star of first.points) {
      if (star === first.target) continue;
      const p = project(star.lon, star.lat, star.height);
      if (!p || p.y < 4 || p.y > 80 || p.x < 12 || p.x > 220 || Math.hypot(p.x - cx, p.y - cy) < radius)
        continue;
      const score = Math.abs(Math.abs(target.x - p.x) - 64);
      if (score < best) {
        best = score;
        second = star.name;
      }
    }
  const companion = pass.trackOf(second);
  let prev: Pixel;
  for (const [i, sample] of companion.entries()) {
    const p = project(sample.lon, sample.lat, sample.height);
    if (i % 4 < 2) segment(grid, prev, p);
    prev = p;
  }
  function contacts(frame: Sample, onTarget: boolean) {
    const marks = field();
    marks.line(station.x - 2, station.y, station.x + 2, station.y);
    marks.line(station.x, station.y - 2, station.x, station.y + 2);
    const labels = [];
    for (const star of [frame.points.find((p) => p.name === second), frame.target]) {
      if (!star) continue;
      const pt = project(star.lon, star.lat, star.height);
      if (!pt || pt.x < 2 || pt.x > 230 || pt.y < 1 || pt.y > 111) continue;
      const primary = star === frame.target,
        { x, y } = pt;
      if (primary && onTarget) marks.line(station.x, station.y, x, y);
      // Centroid and acquisition gate occupy the same few plotter dots at
      // every zoom. The catalog supplies a position, not spacecraft attitude.
      const r = primary ? 4 : 3;
      marks.dot(x, y);
      for (const h of [-1, 1])
        for (const v of [-1, 1]) {
          marks.line(x + h * r, y + v * r, x + h * (r - 2), y + v * r);
          marks.line(x + h * r, y + v * r, x + h * r, y + v * (r - 2));
        }
      labels.push({
        primary,
        x: Math.min(91, Math.max(9, (x / 232) * 100)),
        y: Math.min(90, ((y + 7) / 112) * 100),
        id: star.id,
      });
    }
    const catalog = field();
    let aboveLimb = 0;
    for (const star of frame.points) {
      const p = project(star.lon, star.lat, star.height);
      if (!p || p.x < 0 || p.x >= 232 || p.y < 0 || p.y >= 112 || Math.hypot(p.x - cx, p.y - cy) < radius)
        continue;
      aboveLimb++;
      if (labels.every((tag) => Math.hypot(p.x - (tag.x * 232) / 100, p.y - ((tag.y * 112) / 100 - 7)) > 7))
        catalog.dot(p.x, p.y);
    }
    return { ink: marks.text(), catalog: catalog.text(), aboveLimb, labels };
  }
  return { terrain: terrain.text(), grid: grid.text(), land: land.text(), track: predicted.text(), contacts };
}
