import { gstime } from "satellite.js";
import coastlines from "../../src/client/wargames/coastlines.json";
import { DotField } from "./dot-field";
import { coverageElevation, type contactPass } from "./orbits";

export type GroundPoint = { lat: number; lon: number };
type Frame = ReturnType<ReturnType<typeof contactPass>["frame"]>;
const rad = Math.PI / 180,
  earthRadius = 6371;
export function footprintAngle(height: number) {
  const mask = coverageElevation * rad;
  return Math.acos((earthRadius / (earthRadius + height)) * Math.cos(mask)) - mask;
}

// Draw off-axis small circles on the sphere before projecting them. A footprint
// foreshortens near the apparent limb and disappears behind it with its satellite.
export function groundPlot(frame: Frame, ground: GroundPoint, anchorTime: number) {
  const land = new DotField(124, 120),
    grid = new DotField(124, 120),
    contacts = new DotField(124, 120),
    beams = new DotField(124, 120);
  const latitude = ground.lat * rad,
    longitude = ground.lon * rad + gstime(new Date(anchorTime)) - gstime(new Date(frame.time));
  const cl = Math.cos(latitude),
    sl = Math.sin(latitude),
    scale = 55;
  function project(lon: number, lat: number) {
    const d = lon - longitude,
      c = Math.cos(lat),
      s = Math.sin(lat),
      depth = sl * s + cl * c * Math.cos(d);
    if (depth < 0) return;
    return { x: 62 + scale * c * Math.sin(d), y: 60 - scale * (cl * s - sl * c * Math.cos(d)), depth };
  }
  for (let i = 0; i <= 360; i++) land.dot(62 + scale * Math.cos(i * rad), 60 + scale * Math.sin(i * rad));
  const meridian = (lon: number, lat: number) => project(lon * rad, lat * rad);
  for (let longitude = -180; longitude < 180; longitude += 30) {
    let prev: ReturnType<typeof project>;
    for (let lat = -90; lat <= 90; lat += 4) {
      const p = meridian(longitude, lat);
      if (prev && p) grid.line(prev.x, prev.y, p.x, p.y);
      prev = p;
    }
  }
  for (let latitude = -60; latitude <= 60; latitude += 30) {
    let prev: ReturnType<typeof project>;
    for (let lon = -180; lon <= 180; lon += 4) {
      const p = meridian(lon, latitude);
      if (prev && p) grid.line(prev.x, prev.y, p.x, p.y);
      prev = p;
    }
  }
  for (const shore of coastlines) {
    let prev: ReturnType<typeof project>;
    for (const [lon, lat] of shore) {
      const pt = project(lon * rad, lat * rad);
      if (pt && prev) land.line(prev.x, prev.y, pt.x, pt.y);
      prev = pt;
    }
  }
  const station = project(ground.lon * rad, ground.lat * rad);
  if (station) {
    land.line(station.x - 3, station.y, station.x + 3, station.y);
    land.line(station.x, station.y - 3, station.x, station.y + 3);
  }
  // All catalog subpoints are plotted. Trace just the nearest fields of view
  // so their boundaries stay distinguishable on a character display.
  for (const star of frame.points) {
    const pt = project(star.lon * rad, star.lat * rad);
    if (pt) contacts.dot(pt.x, pt.y);
  }
  {
    let previous: ReturnType<typeof project>;
    for (const point of frame.trail) {
      const pt = project(point.lon * rad, point.lat * rad);
      if (previous && pt) beams.line(previous.x, previous.y, pt.x, pt.y);
      previous = pt;
    }
    const selected = frame.points.filter((p) => frame.neighbours.has(p.name) || p === frame.target);
    for (const star of selected) {
      const active = star === frame.target;
      const field = active ? beams : contacts;
      const lat = star.lat * rad,
        lon = star.lon * rad;
      const radius = footprintAngle(star.height),
        ca = Math.cos(radius),
        sa = Math.sin(radius);
      let prev: ReturnType<typeof project>;
      for (let deg = 0; deg <= 360; deg += 4) {
        const b = deg * rad;
        const phi = Math.asin(Math.sin(lat) * ca + Math.cos(lat) * sa * Math.cos(b));
        const lambda = lon + Math.atan2(Math.sin(b) * sa * Math.cos(lat), ca - Math.sin(lat) * Math.sin(phi));
        const pt = project(lambda, phi);
        if (prev && pt && (active || deg % 12 !== 0)) field.line(prev.x, prev.y, pt.x, pt.y);
        prev = pt;
      }
      const center = project(lon, lat);
      if (active && center) {
        beams.line(center.x - 1, center.y - 1, center.x + 1, center.y + 1);
        beams.line(center.x - 1, center.y + 1, center.x + 1, center.y - 1);
      }
    }
  }
  return { grid: grid.text(), land: land.text(), contacts: contacts.text(), beams: beams.text() };
}
