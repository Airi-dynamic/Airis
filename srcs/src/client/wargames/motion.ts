/** Generic fictional game kinematics. Distances are km, elapsed times seconds.
 * This intentionally uses authored motion profiles, not weapon performance or a launch solver.
 */
export type Vec3 = [number, number, number];
export type GeoPoint = { lon: number; lat: number };
export type Trajectory = {
  origin: GeoPoint;
  destination: GeoPoint;
  start: number;
  duration: number;
  height: number;
};
export const EARTH_RADIUS_KM = 6371;
const rad = Math.PI / 180;
export const clamp = (n: number, a = 0, b = 1) => Math.min(b, Math.max(a, n));
export function unit(p: GeoPoint): Vec3 {
  return [
    Math.cos(p.lat * rad) * Math.cos(p.lon * rad),
    Math.cos(p.lat * rad) * Math.sin(p.lon * rad),
    Math.sin(p.lat * rad),
  ];
}
export function ecef(p: GeoPoint, altitude = 0): Vec3 {
  return unit(p).map((x) => x * (EARTH_RADIUS_KM + altitude)) as Vec3;
}
export function geodetic(v: Vec3): GeoPoint {
  return { lon: Math.atan2(v[1], v[0]) / rad, lat: Math.atan2(v[2], Math.hypot(v[0], v[1])) / rad };
}
export function distance(a: GeoPoint, b: GeoPoint) {
  const latA = a.lat * rad,
    latB = b.lat * rad;
  const sinLat = Math.sin((latB - latA) / 2),
    sinLon = Math.sin(((b.lon - a.lon) * rad) / 2);
  return (
    2 *
    EARTH_RADIUS_KM *
    Math.asin(Math.sqrt(clamp(sinLat * sinLat + Math.cos(latA) * Math.cos(latB) * sinLon * sinLon)))
  );
}
/** Stable orthonormal great-circle basis, including coincident and antipodal endpoints. */
function basis(a: GeoPoint, b: GeoPoint): { u: Vec3; tangent: Vec3; angle: number } {
  const u = unit(a),
    v = unit(b),
    dot = clamp(
      u.reduce((s, x, i) => s + x * v[i], 0),
      -1,
      1,
    ),
    angle = Math.acos(dot);
  let t = v.map((x, i) => x - dot * u[i]) as Vec3,
    len = Math.hypot(...t);
  if (len < 1e-8) {
    const axis: Vec3 = Math.abs(u[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
    const d = axis.reduce((s, x, i) => s + x * u[i], 0);
    t = axis.map((x, i) => x - d * u[i]) as Vec3;
    len = Math.hypot(...t);
  }
  return { u, tangent: t.map((x) => x / len) as Vec3, angle };
}
export function groundPoint(a: GeoPoint, b: GeoPoint, t: number): GeoPoint {
  const { u, tangent, angle } = basis(a, b);
  return geodetic(u.map((x, i) => x * Math.cos(angle * t) + tangent[i] * Math.sin(angle * t)) as Vec3);
}
export function makeTrajectory(
  origin: GeoPoint,
  destination: GeoPoint,
  start: number,
  kind = "silo",
  profile = { durationScale: 1, heightScale: 1 },
): Trajectory {
  const span = distance(origin, destination);
  // Authored, deliberately fictional travel profiles. Geometry never depends on viewport pixels or entity ID.
  return {
    origin: { lon: origin.lon, lat: origin.lat },
    destination: { lon: destination.lon, lat: destination.lat },
    start,
    duration: (120 + span / 95 + (kind === "bomber" ? 90 : 0)) * profile.durationScale,
    height: Math.min(1800, (180 + span * 0.1) * profile.heightScale),
  };
}
export function sampleTrajectory(path: Trajectory, time: number) {
  const t = clamp((time - path.start) / path.duration),
    { u, tangent, angle } = basis(path.origin, path.destination);
  const theta = angle * t,
    direction = u.map((x, i) => x * Math.cos(theta) + tangent[i] * Math.sin(theta)) as Vec3;
  const altitude = 4 * path.height * t * (1 - t),
    radial = EARTH_RADIUS_KM + altitude;
  const dr = (4 * path.height * (1 - 2 * t)) / path.duration,
    omega = angle / path.duration;
  const position = direction.map((x) => x * radial) as Vec3;
  const velocity = direction.map(
    (x, i) => x * dr + radial * omega * (-u[i] * Math.sin(theta) + tangent[i] * Math.cos(theta)),
  ) as Vec3;
  return {
    position,
    velocity: time < path.start || time > path.start + path.duration ? ([0, 0, 0] as Vec3) : velocity,
    altitude,
    ground: geodetic(direction),
    fraction: t,
    arrived: time >= path.start + path.duration,
  };
}
export function sampleBranch(path: Trajectory, destination: GeoPoint, time: number) {
  const split = path.start + path.duration * 0.76;
  if (time <= split) return sampleTrajectory(path, time);
  const start = sampleTrajectory(path, split),
    end = unit(destination).map((x) => x * EARTH_RADIUS_KM) as Vec3;
  const t = clamp((time - split) / (path.duration * 0.24));
  // Cubic Hermite branch: continuity of both position and velocity at separation.
  const duration = path.duration * 0.24,
    tangent = start.velocity.map((x) => x * duration) as Vec3;
  const finish = end.map((x, i) => x - start.position[i]) as Vec3;
  const p = start.position.map(
    (x, i) =>
      (2 * t ** 3 - 3 * t * t + 1) * x +
      (t ** 3 - 2 * t * t + t) * tangent[i] +
      (-2 * t ** 3 + 3 * t * t) * end[i] +
      (t ** 3 - t * t) * finish[i],
  ) as Vec3;
  const v = start.position.map(
    (x, i) =>
      ((6 * t * t - 6 * t) * x +
        (3 * t * t - 4 * t + 1) * tangent[i] +
        (-6 * t * t + 6 * t) * end[i] +
        (3 * t * t - 2 * t) * finish[i]) /
      duration,
  ) as Vec3;
  return {
    position: p,
    velocity: time > path.start + path.duration ? ([0, 0, 0] as Vec3) : v,
    altitude: Math.max(0, Math.hypot(...p) - EARTH_RADIUS_KM),
    ground: geodetic(p),
    fraction: sampleTrajectory(path, time).fraction,
    arrived: time >= path.start + path.duration,
  };
}
/** Changing rate never rewrites time. No automatic acceleration, catch-up jump or frame-count dependency. */
export function advancePlayback(time: number, wallSeconds: number, rate: number, boundary: number) {
  return Math.min(boundary, time + Math.max(0, wallSeconds) * rate);
}
