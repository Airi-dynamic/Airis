import { eciToGeodetic, geodeticToEcf, type EcfVec3 } from "satellite.js";
import { groundTrack, peers, sites, type Route, type Satellite, type Sky } from "./orbits";

import { DotField } from "./dot-field";

const width = 640,
  height = 320,
  center = 105;
type Position = readonly number[];
function project([lon, lat]: Position) {
  return [(((((lon - center + 180) % 360) + 360) % 360) * width) / 360, ((90 - lat) * (height - 1)) / 180];
}
function track(field: DotField, points: readonly Position[], dashed = false) {
  let phase = 0;
  for (let i = 1; i < points.length; i++) {
    const [x, y] = project(points[i - 1]),
      [u, v] = project(points[i]);
    const dx = ((u - x + 1.5 * width) % width) - width / 2,
      dy = v - y;
    const length = Math.hypot(dx, dy),
      n = Math.max(1, Math.ceil(length));
    for (let j = 0; j <= n; j++) {
      const t = j / n;
      if (!dashed || (phase + t * length) % 8 < 3)
        field.dot((Math.round(x + dx * t) + width) % width, y + dy * t);
    }
    phase += length;
  }
}
function textLayer(name: string) {
  const pre = document.createElement("pre");
  pre.className = "sat-dots sat-" + name;
  pre.setAttribute("aria-hidden", "true");
  return pre;
}
function geography(lines: number[][][]) {
  const field = new DotField(width, height);
  for (const line of lines) track(field, line);
  return field.text();
}
function graticule() {
  const grid = new DotField(width, height);
  for (let lat = -60; lat <= 60; lat += 30)
    for (let lon = -180; lon < 180; lon += 30) {
      const [x, y] = project([lon, lat]);
      grid.line(x - 2, y, x + 2, y);
      grid.line(x, y - 2, x, y + 2);
    }
  return grid.text();
}
export function basemap(coasts: number[][][], lakes?: number[][][]) {
  let raster: { land: string; water: string } | undefined;
  return () => (raster ??= { land: geography(coasts), water: lakes ? geography(lakes) : "" });
}
let graduations: string | undefined;
type MapSite = { code: string; lon: number; lat: number };
type Pin = { point: Position; label: string; receiver?: boolean; alternate?: boolean };
export class GroundMap {
  readonly node = document.createElement("div");
  private sky = textLayer("objects");
  private alternates = textLayer("alternates");
  private planned = textLayer("planned");
  private trace = textLayer("trace");
  private fixes = textLayer("fixes");
  private labels = document.createElement("div");
  private frame?: Sky;
  constructor(base: ReturnType<typeof basemap>) {
    this.node.className = "sat-map";
    const landLayer = textLayer("coast"),
      waterLayer = textLayer("lake");
    landLayer.textContent = base().land;
    waterLayer.textContent = base().water;
    const marks = textLayer("coordinates");
    marks.textContent = graduations ??= graticule();
    this.node.append(
      marks,
      landLayer,
      waterLayer,
      this.sky,
      this.alternates,
      this.planned,
      this.trace,
      this.fixes,
      this.labels,
    );
    for (const longitude of [0, 90, 180, -90]) {
      const tick = document.createElement("span");
      tick.className = "sat-longitude";
      tick.style.left = (project([longitude, 0])[0] / width) * 100 + "%";
      tick.textContent =
        String(Math.abs(longitude)) + "°" + (longitude === 90 ? "E" : longitude === -90 ? "W" : "");
      this.node.append(tick);
    }
  }
  private pins(pins: Pin[]) {
    this.labels.replaceChildren(
      ...pins.map(({ point, label, receiver, alternate }) => {
        const [x, y] = project(point);
        const tag = document.createElement("span");
        tag.className = "sat-map-label";
        tag.style.left = (x / width) * 100 + "%";
        tag.style.top = (y / height) * 100 + "%";
        if (x > 0.9 * width) tag.dataset.left = "";
        if (receiver) tag.dataset.receiver = "";
        if (alternate) tag.dataset.alternate = "";
        tag.textContent = label;
        return tag;
      }),
    );
  }
  orbits(frame: Sky, source: number, target?: Satellite) {
    this.distribution(frame, sites[source], target);
  }
  distribution(frame: Sky, site?: MapSite, target?: Satellite, stations: MapSite[] = []) {
    this.node.hidden = false;
    if (frame !== this.frame) {
      const objects = new DotField(width, height);
      for (const star of frame.stars) {
        const [x, y] = project(star.point);
        objects.dot(x, y);
      }
      this.sky.textContent = objects.text();
      this.frame = frame;
    }
    const past = new DotField(width, height),
      future = new DotField(width, height),
      fixes = new DotField(width, height);
    const observer = site && [site.lon, site.lat];
    if (target) {
      const path = groundTrack(target, frame.time);
      track(past, path.past);
      track(future, path.future, true);
      marker(fixes, target.point, 3);
    }
    const pins: Pin[] = stations.map((station) => {
      const point = [station.lon, station.lat],
        [x, y] = project(point);
      fixes.line(x - 3, y + 2, x, y - 3);
      fixes.line(x, y - 3, x + 3, y + 2);
      fixes.line(x + 3, y + 2, x - 3, y + 2);
      return { point, label: station.code };
    });
    if (observer && site) pins.push({ point: observer, label: site.code, receiver: stations.length > 0 });
    if (observer) marker(fixes, observer, 4);
    this.trace.textContent = past.text();
    this.planned.textContent = future.text();
    this.fixes.textContent = fixes.text();
    this.alternates.textContent = "";
    this.pins(pins);
  }
  paths(
    active: { route: Route; reached: number; alternate?: number }[],
    gateway?: MapSite,
    focus?: number,
    destinations: typeof peers = [],
  ) {
    this.node.hidden = false;
    this.frame = undefined;
    this.sky.textContent = "";
    const alternatives = new DotField(width, height);
    const confirmed = new DotField(width, height),
      pending = new DotField(width, height),
      fixes = new DotField(width, height);
    const pins: Pin[] = destinations.map((site) => ({ point: [site.lon, site.lat], label: site.code }));
    const pinSite = (site: MapSite) => {
      if (!pins.some((pin) => pin.label === site.code))
        pins.push({ point: [site.lon, site.lat], label: site.code });
    };
    if (gateway) pinSite(gateway);

    for (const { route, reached, alternate } of active) {
      const source = gateway ?? sites[route.source],
        dest = peers[route.peer];
      pinSite(source);
      pinSite(dest);
      const nodes = routeNodes(route, source);
      for (let hop = 1; hop < nodes.length; hop++) {
        const done = hop <= reached;
        if (alternate && !done) break;
        track(
          alternate ? alternatives : done ? confirmed : pending,
          subpoints(nodes[hop - 1], nodes[hop]),
          Boolean(alternate) || !done,
        );
      }
      if (alternate) {
        const index = Math.round((route.via.length - 1) * (alternate === 1 ? 0.34 : 0.68));
        const point = route.via[index].point;
        if (reached > index) {
          if (route.peer === focus) pins.push({ point, label: "A" + alternate, alternate: true });
          marker(alternatives, point, 3);
        }
        continue;
      }
      for (const star of route.via.slice(0, reached)) {
        const [x, y] = project(star.point);
        fixes.line(x - 2, y, x, y - 2);
        fixes.line(x, y - 2, x + 2, y);
        fixes.line(x + 2, y, x, y + 2);
        fixes.line(x, y + 2, x - 2, y);
      }
    }
    for (const pin of pins) if (!pin.alternate) marker(fixes, pin.point, 4);
    this.alternates.textContent = alternatives.text();
    this.trace.textContent = confirmed.text();
    this.planned.textContent = pending.text();
    this.fixes.textContent = fixes.text();
    this.pins(pins);
  }
}
export function routeNodes(route: Route, source: MapSite) {
  return [surface(source), ...route.via.map((star) => star.xyz), surface(peers[route.peer])];
}
function marker(field: DotField, point: Position, r: number) {
  const [x, y] = project(point);
  field.line(x - r, y, x + r, y);
  field.line(x, y - r, x, y + r);
}
function subpoints(a: EcfVec3<number>, b: EcfVec3<number>) {
  const samples: number[][] = [];
  for (let i = 0; i <= 16; i++) {
    const t = i / 16;
    // Earth-fixed coordinates already include the sidereal rotation.
    const p = eciToGeodetic(
      { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t },
      0,
    );
    samples.push([(p.longitude * 180) / Math.PI, (p.latitude * 180) / Math.PI]);
  }
  return samples;
}
function surface(site: MapSite) {
  return geodeticToEcf({
    longitude: (site.lon * Math.PI) / 180,
    latitude: (site.lat * Math.PI) / 180,
    height: 0,
  });
}
export function signalLevel(seconds: number, lock: number) {
  return -64 + lock * (47 + 1.4 * Math.sin(seconds * 1.8));
}
export function spectrum(seconds: number, lock: number) {
  const w = 320,
    h = 80,
    field = new DotField(w, h);
  const peak = signalLevel(seconds, lock),
    center = (1 - lock) * 0.48 * Math.sin(seconds * 1.4);
  const sample = Math.floor(seconds * 6);
  let prev = 0;
  for (let x = 0; x < w; x++) {
    const offset = (2 * x) / (w - 1) - 1;
    const noise = Math.sin(Math.floor(x / 2) * 127.1 + sample * 17) * 43758.5453;
    const floor = -73 + 5 * (noise - Math.floor(noise));
    const level = floor + (peak - floor) * Math.exp(-((offset - center) ** 2) / 0.018);
    const y = (-level * (h - 1)) / 80;
    if (x) field.line(x - 1, prev, x, y);
    prev = y;
  }
  return field.text();
}
