import { THEATERS, type View } from "./model";
import { ATLAS, type Point } from "./geography";
import {
  sampleTrajectory,
  sampleBranch,
  ecef,
  geodetic,
  EARTH_RADIUS_KM as R,
  type Vec3,
  type Trajectory,
  type GeoPoint,
} from "./motion";
export interface Camera {
  zoom: number;
  lon: number;
  lat: number;
  hemisphere: "north" | "south";
  bounds?: [number, number, number, number];
}
export const defaultCamera = (): Camera => ({ zoom: 1, lon: 0, lat: 0, hemisphere: "north" });
export const wrapLongitude = (n: number) => ((((n + 180) % 360) + 360) % 360) - 180;
export function worldSpan(w: number, h: number, c: Camera) {
  return Math.min((w * 0.94) / 360, (h * 0.82) / 180) * 360 * c.zoom;
}
const boundsCache = new Map<string, [number, number, number, number]>();
export function theaterBounds(name: string): [number, number, number, number] {
  if (THEATERS[name]) return THEATERS[name];
  const cached = boundsCache.get(name);
  if (cached) return cached;
  const alias: Record<string, string> = {
    usa: "2",
    us: "2",
    ussr: "365",
    uk: "200",
    france: "220",
    china: "710",
    israel: "666",
    "south-africa": "560",
  };
  const country = ATLAS.countries.find(
    (c) => c.id === alias[name] || c.id === name || c.name.toLowerCase() === name.toLowerCase(),
  );
  if (!country) throw new Error("UNKNOWN THEATER");
  const b = country.bounds;
  const longitudes = country.polygons
    .flatMap((p) => p.flatMap((r) => r.map((v) => (v[0] + 360) % 360)))
    .sort((a, b) => a - b);
  let gap = -1,
    start = 0;
  for (let i = 0; i < longitudes.length; i++) {
    const next = longitudes[(i + 1) % longitudes.length] + (i === longitudes.length - 1 ? 360 : 0);
    if (next - longitudes[i] > gap) {
      gap = next - longitudes[i];
      start = next % 360;
    }
  }
  const span = 360 - gap,
    center = wrapLongitude(start + span / 2);
  const bounds: [number, number, number, number] = [
    center - span / 2 - 3,
    Math.max(-85, b[1] - 3),
    center + span / 2 + 3,
    Math.min(85, b[3] + 3),
  ];
  boundsCache.set(name, bounds);
  return bounds;
}
export function visiblePosition(p: Vec3, view: View, c: Camera) {
  if (view !== "polar") return true;
  const z = p[2] * (c.hemisphere === "north" ? 1 : -1);
  return z >= 0 || p[0] * p[0] + p[1] * p[1] >= R * R;
}
const theaterCameras = new WeakMap<object, Map<string, (point: Vec3) => Point>>();
/** All projections consume the same Earth-fixed position, including altitude. */
export function projectPosition(
  p: Vec3,
  view: View,
  theater: string,
  w: number,
  h: number,
  c: Camera = defaultCamera(),
): Point {
  if (!visiblePosition(p, view, c)) return [NaN, NaN];
  if (view === "polar") {
    const sign = c.hemisphere === "north" ? 1 : -1,
      angle = (100 * Math.PI) / 180;
    const x = p[0] * Math.cos(angle) - p[1] * Math.sin(angle),
      y = p[0] * Math.sin(angle) + p[1] * Math.cos(angle);
    const scale = (Math.min(w, h) * 0.44) / R;
    return [w * 0.5 + y * scale, h * 0.52 - x * scale * sign];
  }
  if (view === "world" || view === "overview") {
    const geo = geodetic(p),
      altitude = Math.max(0, Math.hypot(...p) - R);
    const scale = worldSpan(w, h, c) / 360;
    return [
      w * 0.5 + wrapLongitude(geo.lon - c.lon) * scale,
      h * 0.55 - (geo.lat - c.lat + (altitude / 111) * 4) * scale,
    ];
  }
  const bounds = c.bounds || theaterBounds(theater);
  let dimensions = theaterCameras.get(bounds);
  if (!dimensions) {
    dimensions = new Map();
    theaterCameras.set(bounds, dimensions);
  }
  const key = w + "/" + h;
  let camera = dimensions.get(key);
  if (!camera) {
    const lon = (((bounds[0] + bounds[2]) / 2) * Math.PI) / 180,
      lat = (((bounds[1] + bounds[3]) / 2) * Math.PI) / 180;
    const sl = Math.sin(lon),
      cl = Math.cos(lon),
      sa = Math.sin(lat),
      ca = Math.cos(lat),
      origin = ecef({ lon: (lon * 180) / Math.PI, lat: (lat * 180) / Math.PI });
    const scale = Math.min(
      (w * 0.9) / (Math.max(4, bounds[2] - bounds[0]) * 111 * Math.max(0.25, ca)),
      (h * 0.8) / (Math.max(4, bounds[3] - bounds[1]) * 111),
    );
    camera = (point: Vec3): Point => {
      const dx = point[0] - origin[0],
        dy = point[1] - origin[1],
        dz = point[2] - origin[2];
      const east = -sl * dx + cl * dy,
        north = -sa * cl * dx - sa * sl * dy + ca * dz,
        up = ca * cl * dx + ca * sl * dy + sa * dz;
      return [w * 0.5 + east * scale, h * 0.55 - (north * 0.94 + up * 0.34) * scale];
    };
    dimensions.set(key, camera);
  }
  return camera(p);
}
export function project(
  lon: number,
  lat: number,
  view: View,
  theater: string,
  w: number,
  h: number,
  c?: Camera,
): Point {
  // Algebraically identical ground-plane specialization, avoiding inverse trigonometry per static vertex.
  if (view === "world" || view === "overview") {
    const camera = c || defaultCamera(),
      scale = worldSpan(w, h, camera) / 360;
    return [w * 0.5 + wrapLongitude(lon - camera.lon) * scale, h * 0.55 - (lat - camera.lat) * scale];
  }
  return projectPosition(ecef({ lon, lat }), view, theater, w, h, c);
}
export function projectFlight(
  path: Trajectory,
  time: number,
  view: View,
  theater: string,
  w: number,
  h: number,
  branch?: GeoPoint,
  c?: Camera,
): Point {
  return projectPosition(
    (branch ? sampleBranch(path, branch, time) : sampleTrajectory(path, time)).position,
    view,
    theater,
    w,
    h,
    c,
  );
}
