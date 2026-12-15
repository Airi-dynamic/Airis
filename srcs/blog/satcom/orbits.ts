import {
  json2satrec,
  twoline2satrec,
  propagate,
  gstime,
  eciToEcf,
  eciToGeodetic,
  ecfToLookAngles,
  geodeticToEcf,
  type SatRec,
  type EcfVec3,
} from "satellite.js";
import fallback from "../../../config/public/orbits.json";

import { sites } from "./stations";
export { sites };
export const peers = [
  { code: "FRA", name: "Frankfurt", lon: 8.68, lat: 50.11 },
  { code: "SEA", name: "Seattle", lon: -122.33, lat: 47.61 },
  { code: "GRU", name: "São Paulo", lon: -46.63, lat: -23.55 },
  { code: "NBO", name: "Nairobi", lon: 36.82, lat: -1.29 },
  { code: "SYD", name: "Sydney", lon: 151.21, lat: -33.87 },
];
type Site = (typeof sites)[number];
type XYZ = EcfVec3<number>;
const rad = Math.PI / 180,
  day = 86400000;
const url = fallback.refreshUrl;
type ObjectRecord = { name: string; sat: SatRec };
function catalog(records: string[][]) {
  const objects: ObjectRecord[] = [];
  const count = Math.min(768, records.length);
  for (let i = 0; i < count; i++) {
    const [name, a, b] = records[Math.floor((i * records.length) / count)];
    if (
      !name.startsWith("STARLINK-") ||
      a?.slice(2, 7) !== b?.slice(2, 7) ||
      !a?.startsWith("1 ") ||
      !b?.startsWith("2 ")
    )
      continue;
    const sat = twoline2satrec(a, b);
    if (!sat.error && Number.isFinite(sat.jdsatepoch)) objects.push({ name, sat });
  }
  if (!objects.length) throw Error("empty Starlink catalog");
  const epochs = objects.map((o) => o.sat.jdsatepoch).sort((a, b) => a - b);
  return { objects, epoch: (epochs[Math.floor(epochs.length / 2)] - 2440587.5) * day };
}
// The offline example has no upstream orbital snapshot. Use evenly spaced
// fictional objects so that the same SGP4 renderer also works on a fresh clone.
function demoCatalog() {
  const epoch = Date.UTC(2026, 0, 1);
  const objects = Array.from({ length: 24 * 32 }, (_, index) => {
    const plane = Math.floor(index / 32);
    const name = "DEMO-" + (index + 1);
    const sat = json2satrec({
      OBJECT_NAME: name,
      OBJECT_ID: name,
      EPOCH: new Date(epoch).toISOString(),
      NORAD_CAT_ID: String(90000 + index),
      MEAN_MOTION: 15.05,
      MEAN_MOTION_DOT: 0,
      MEAN_MOTION_DDOT: 0,
      BSTAR: 0,
      ECCENTRICITY: 0.0001,
      INCLINATION: 53,
      RA_OF_ASC_NODE: plane * (360 / 24),
      ARG_OF_PERICENTER: 0,
      MEAN_ANOMALY: ((index % 32) + plane / 24) * (360 / 32),
      ELEMENT_SET_NO: 1,
    });
    return { name, sat };
  });
  return { epoch, objects };
}

let elements = fallback.records.length ? catalog(fallback.records) : demoCatalog();
let origin = fallback.records.length ? "stored TLE" : "simulation";
let nextFetch = 0,
  fetching: Promise<void> | undefined;
const boot = performance.now();
export function refreshCatalog() {
  if (!url) return Promise.resolve();
  if (fetching) return fetching;
  if (Date.now() < nextFetch) return Promise.resolve();
  fetching = (async () => {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(15000),
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok) throw Error(String(response.status));
      const lines = (await response.text()).trim().split(/\r?\n/);
      const rows: string[][] = [];
      for (let i = 0; i + 2 < lines.length; i++)
        if (lines[i].trim().startsWith("STARLINK-")) {
          rows.push([lines[i].trim(), lines[i + 1], lines[i + 2]]);
          i += 2;
        }
      const update = catalog(rows);
      if (
        (origin === "simulation" || update.epoch >= elements.epoch - 3600000) &&
        update.epoch < Date.now() + day
      ) {
        elements = update;
        origin = "tle-mirror";
        cached = undefined;
      }
      nextFetch = Date.now() + 3600000;
    } catch {
      nextFetch = Date.now() + 60000;
    } finally {
      fetching = undefined;
    }
  })();
  return fetching;
}
export type Satellite = ObjectRecord & { xyz: XYZ; point: number[]; height: number };
export interface Sky {
  time: number;
  epoch: number;
  origin: string;
  stars: Satellite[];
}
let cached: Sky | undefined;
export function sky(): Sky {
  void refreshCatalog();
  const now = Date.now();
  const time =
    Math.floor(
      (Math.abs(now - elements.epoch) < 7 * day ? now : elements.epoch + performance.now() - boot) / 2000,
    ) * 2000;
  if (cached?.time === time) return cached;
  return (cached = propagateSky(elements, origin, time));
}
function propagateSky(catalog: typeof elements, origin: string, time: number): Sky {
  const date = new Date(time),
    gmst = gstime(date);
  const stars: Satellite[] = [];
  for (const obj of catalog.objects) {
    const pv = propagate(obj.sat, date);
    if (!pv?.position) continue;
    const p = eciToGeodetic(pv.position, gmst);
    if (!Number.isFinite(p.latitude) || p.height < 150 || p.height > 2500) continue;
    stars.push({
      ...obj,
      height: p.height,
      xyz: eciToEcf(pv.position, gmst),
      point: [p.longitude / rad, p.latitude / rad],
    });
  }
  return { time, epoch: catalog.epoch, origin, stars };
}
export function groundTrack(star: Satellite, time: number) {
  const past: number[][] = [],
    future: number[][] = [];
  for (let min = -45; min <= 45; min++) {
    const d = new Date(time + min * 60000),
      pv = propagate(star.sat, d);
    if (!pv?.position) continue;
    const g = eciToGeodetic(pv.position, gstime(d));
    const point = [g.longitude / rad, g.latitude / rad];
    if (min <= 0) past.push(point);
    if (min >= 0) future.push(point);
  }
  return { past, future };
}

const dot = (a: XYZ, b: XYZ) => a.x * b.x + a.y * b.y + a.z * b.z;
const minus = (a: XYZ, b: XYZ) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
function ground(site: Pick<Site, "lat" | "lon">) {
  const latitude = site.lat * rad,
    longitude = site.lon * rad;
  const xyz = geodeticToEcf({ latitude, longitude, height: 0 });
  const up = {
    x: Math.cos(latitude) * Math.cos(longitude),
    y: Math.cos(latitude) * Math.sin(longitude),
    z: Math.sin(latitude),
  };
  return { xyz, up, observer: { latitude, longitude, height: 0 } };
}
const groundSites = sites.map(ground),
  groundPeers = peers.map(ground);
function access(base: ReturnType<typeof ground>, star: Satellite) {
  const leg = minus(star.xyz, base.xyz),
    distance = Math.sqrt(dot(leg, leg));
  return dot(leg, base.up) > distance * Math.sin(coverageElevation * rad) ? distance : Infinity;
}
export interface Route {
  source: number;
  peer: number;
  via: Satellite[];
  km: number;
  rtt: number;
}
export function pointing(site: number, star: Satellite) {
  const { azimuth, elevation } = ecfToLookAngles(groundSites[site].observer, star.xyz);
  return { az: azimuth / rad, el: elevation / rad };
}

// Build one physical link graph for a snapshot. Diversity probes reserve the
// primary relay edges per destination. All candidates share the actual uplink.
function linkGraph(frame: Sky) {
  const stars = frame.stars,
    n = stars.length;
  const edges: { to: number; km: number }[][] = Array.from({ length: n + peers.length }, () => []);
  for (let i = 0; i < n; i++) {
    const a = stars[i].xyz;
    for (let j = i + 1; j < n; j++) {
      const d = minus(stars[j].xyz, a);
      const length2 = dot(d, d);
      if (!length2 || length2 > 3200 ** 2) continue;
      const k = Math.max(0, Math.min(1, -dot(a, d) / length2));
      if ((a.x + k * d.x) ** 2 + (a.y + k * d.y) ** 2 + (a.z + k * d.z) ** 2 < (6378 + 80) ** 2) continue;
      const km = Math.sqrt(length2);
      edges[i].push({ to: j, km });
      edges[j].push({ to: i, km });
    }
    groundPeers.forEach((base, peer) => {
      const km = access(base, stars[i]);
      if (Number.isFinite(km)) edges[i].push({ to: n + peer, km });
    });
  }
  return edges;
}

function routeSets(
  frame: Sky,
  uplinks: ReadonlyMap<number, Satellite>,
  sources: typeof groundSites,
  count: number,
  hopPenalty = 0,
) {
  const stars = frame.stars,
    n = stars.length,
    edges = linkGraph(frame);
  const index = new Map(stars.map((star, i) => [star.sat.satnum, i]));
  const id = (a: number, b: number) => Math.min(a, b) * edges.length + Math.max(a, b);
  function shortest(blocked: Set<number>, destination = -1) {
    const dist = new Float64Array(edges.length).fill(Infinity);
    const prev = new Int32Array(edges.length).fill(-1),
      from = new Int16Array(edges.length).fill(-1);
    const done = new Uint8Array(edges.length);
    for (const [source, target] of uplinks) {
      const i = index.get(target.sat.satnum);
      if (i === undefined) continue;
      const cost = access(sources[source], stars[i]) + hopPenalty;
      if (cost < dist[i]) {
        dist[i] = cost;
        from[i] = source;
      }
    }
    for (;;) {
      let u = -1,
        best = Infinity;
      for (let i = 0; i < edges.length; i++)
        if (!done[i] && dist[i] < best) {
          u = i;
          best = dist[i];
        }
      if (u < 0 || u === destination) break;
      done[u] = 1;
      for (const { to, km } of edges[u]) {
        const cost = best + km + hopPenalty;
        if (done[to] || cost >= dist[to] || blocked.has(id(u, to))) continue;
        dist[to] = cost;
        prev[to] = u;
        from[to] = from[u];
      }
    }
    return { dist, prev, from };
  }
  const primary = shortest(new Set());
  return peers.map((_, peer) => {
    const end = n + peer,
      blocked = new Set<number>(),
      paths: Route[] = [];
    let tree = primary;
    for (let probe = 0; probe < count; probe++) {
      const cost = tree.dist[end];
      if (!Number.isFinite(cost)) break;
      const via: Satellite[] = [];
      for (let v = end; tree.prev[v] >= 0; v = tree.prev[v]) {
        const u = tree.prev[v];
        blocked.add(id(u, v));
        via.push(stars[u]);
      }
      const km = cost - hopPenalty * (via.length + 1);
      paths.push({
        source: tree.from[end],
        peer,
        via: via.reverse(),
        km,
        rtt: (2 * km) / 299.792458 + 2 * (via.length + 1),
      });
      if (probe + 1 < count) tree = shortest(blocked, end);
    }
    return paths;
  });
}
export function routes(frame: Sky, uplinks: ReadonlyMap<number, Satellite>) {
  return routeSets(frame, uplinks, groundSites, 1).map((paths) => paths[0] ?? null);
}
export function overhead(frame: Sky, source: number) {
  let closest: Satellite | undefined,
    best = Infinity;
  for (const star of frame.stars) {
    const d = access(groundSites[source], star);
    if (d < best) {
      best = d;
      closest = star;
    }
  }
  return closest;
}

export const coverageElevation = 15;

// Hold one catalog and one epoch for the whole plot. A background refresh can
// supply the next pass without moving this array to a different orbital solution.
export function orbitWindow() {
  const initial = sky(),
    catalog = elements;
  const recent = new Map<number, Sky>();
  function at(seconds: number) {
    if (!seconds) return initial;
    const existing = recent.get(seconds);
    if (existing) return existing;
    const result = propagateSky(catalog, initial.origin, initial.time + seconds * 1000);
    if (recent.size >= 4) recent.delete(recent.keys().next().value!);
    recent.set(seconds, result);
    return result;
  }
  return { initial, at };
}
export function contactPass(
  observer: Pick<Site, "lat" | "lon">,
  start: number,
  lock: number,
  duration: number,
  window = orbitWindow(),
) {
  const { initial, at } = window;
  const base = ground(observer);
  function angles(star: Satellite) {
    const look = ecfToLookAngles(base.observer, star.xyz);
    return { az: look.azimuth / rad, el: look.elevation / rad };
  }
  // The beam must be viable from lock through the last received packet.
  // Among viable passes prefer one already in view as the mount powers up.
  const acquire = at(start),
    intercept = at(lock),
    final = at(duration);
  const elevations = (frame: Sky) => new Map(frame.stars.map((star) => [star.name, angles(star).el]));
  const firstEl = elevations(acquire),
    lastEl = elevations(final);
  let target: Satellite | undefined,
    best = -Infinity;
  for (const star of intercept.stars) {
    const lockEl = angles(star).el;
    const margin = Math.min(lockEl, lastEl.get(star.name) ?? -90);
    const score =
      margin >= coverageElevation ? 180 + Math.min(margin, firstEl.get(star.name) ?? -90) : lockEl;
    if (score > best) {
      best = score;
      target = star;
    }
  }
  const neighbours = new Set(
    acquire.stars
      .filter((s) => s.name !== target?.name)
      .map((star) => ({ name: star.name, elevation: angles(star).el }))
      .sort((a, b) => b.elevation - a.elevation)
      .slice(0, 5)
      .map((s) => s.name),
  );
  function trackOf(name?: string) {
    const star = initial.stars.find((s) => s.name === name);
    const samples: { time: number; lon: number; lat: number; height: number }[] = [];
    if (!star) return samples;
    for (let sec = Math.floor(start / 8) * 8 - 1536; sec <= duration + 1536; sec += 8) {
      const date = new Date(initial.time + sec * 1000);
      const pv = propagate(star.sat, date);
      if (!pv?.position) continue;
      const pos = eciToGeodetic(pv.position, gstime(date));
      samples.push({ time: sec, lon: pos.longitude / rad, lat: pos.latitude / rad, height: pos.height });
    }
    return samples;
  }
  const ephemeris = trackOf(target?.name);
  // Interpolate the downward mask crossing in the sampled pass ephemeris.
  let lossTime: number | undefined, previousEl: number | undefined;
  for (const p of ephemeris) {
    if (p.time < lock - 8) continue;
    const xyz = geodeticToEcf({ longitude: p.lon * rad, latitude: p.lat * rad, height: p.height });
    const el = ecfToLookAngles(base.observer, xyz).elevation / rad;
    if (previousEl !== undefined && previousEl >= coverageElevation && el < coverageElevation) {
      lossTime =
        initial.time + 1000 * (p.time - 8 + (8 * (previousEl - coverageElevation)) / (previousEl - el));
      break;
    }
    previousEl = el;
  }
  const step = 16;
  let offset = -1,
    before = initial,
    after = new Map<string, Satellite>();
  function frame(seconds: number) {
    const start = Math.floor(seconds / step) * step;
    if (start !== offset) {
      before = start === 0 ? initial : at(start);
      after = new Map(at(start + step).stars.map((star) => [star.name, star]));
      offset = start;
    }
    const fraction = (seconds - start) / step;
    const points = before.stars.map((star) => {
      const next = after.get(star.name) ?? star;
      const [lon, lat] = star.point;
      return {
        name: star.name,
        id: star.sat.satnum,
        lon: lon + (((next.point[0] - lon + 540) % 360) - 180) * fraction,
        lat: lat + (next.point[1] - lat) * fraction,
        height: star.height + (next.height - star.height) * fraction,
      };
    });
    const star = before.stars.find((item) => item.name === target?.name);
    const next = star && (after.get(star.name) ?? star);
    let look;
    if (star && next) {
      const mix = (k: keyof XYZ) => star.xyz[k] + (next.xyz[k] - star.xyz[k]) * fraction;
      const a = ecfToLookAngles(base.observer, { x: mix("x"), y: mix("y"), z: mix("z") });
      const range = (s: Satellite) =>
        Math.hypot(s.xyz.x - base.xyz.x, s.xyz.y - base.xyz.y, s.xyz.z - base.xyz.z);
      look = {
        az: a.azimuth / rad,
        el: a.elevation / rad,
        range: a.rangeSat,
        rangeRate: (range(next) - range(star)) / step,
      };
    }
    return {
      time: initial.time + seconds * 1000,
      neighbours,
      trail: ephemeris.filter((p) => p.time <= seconds && p.time >= seconds - 96),
      points,
      look,
      target: points.find((point) => point.name === target?.name),
    };
  }
  function paths(seconds: number, count = 3) {
    const snapshot = at(seconds);
    const uplink = snapshot.stars.find((star) => star.name === target?.name);
    // A relay leg contributes 2 ms to the round trip in this model. Express
    // that delay in equivalent one-way kilometres for the shortest-path search.
    return routeSets(snapshot, uplink ? new Map([[0, uplink]]) : new Map(), [base], count, 299.792458);
  }
  return {
    frame,
    paths,
    target,
    startTime: initial.time,
    lossTime,
    trackOf,
    ephemeris,
    epoch: initial.epoch,
    origin: initial.origin,
  };
}

export function trackingLook(star: Satellite, site: number, time: number) {
  const date = new Date(time),
    pv = propagate(star.sat, date);
  if (!pv?.position) return;
  const a = ecfToLookAngles(groundSites[site].observer, eciToEcf(pv.position, gstime(date)));
  return { az: a.azimuth / rad, el: a.elevation / rad };
}
