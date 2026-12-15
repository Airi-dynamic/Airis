import type { Platform } from "./model";
import { groundPoint, clamp, geodetic, ecef, type Vec3, type GeoPoint } from "./motion";
export { PLATFORM_KINDS } from "./deployment";
/** One continuous geographic clock for moving symbols, launch origins and facility intersection. */
export function platformPosition(p: Platform, time: number): GeoPoint {
  if (p.lostAt !== null && time >= p.lostAt && p.lostPosition) return geodetic(p.lostPosition);
  if (!p.patrol.length) return { lon: p.lon, lat: p.lat };
  time = Math.min(time, p.lostAt ?? Infinity);
  if (p.returnAt !== null && p.returnOrigin && time >= p.returnAt)
    return groundPoint(p.returnOrigin, p.patrol[0], clamp((time - p.returnAt) / (p.patrolSeconds * 0.4)));
  const phase = (Math.max(0, time + p.patrolOffset) / p.patrolSeconds) % 2;
  return groundPoint(p.patrol[0], p.patrol[1], phase <= 1 ? phase : 2 - phase);
}

export function platformMotion(p: Platform, time: number) {
  if (p.lostAt !== null && time >= p.lostAt && p.lostPosition)
    return { position: p.lostPosition, velocity: [0, 0, 0] as Vec3 };
  const position = ecef(
    platformPosition(p, time),
    p.kind === "bomber" && (p.returnAt === null || time < p.returnAt + p.patrolSeconds * 0.4) ? 10 : 0,
  );
  const next = ecef(
    platformPosition(p, time + 0.1),
    p.kind === "bomber" && (p.returnAt === null || time < p.returnAt + p.patrolSeconds * 0.4) ? 10 : 0,
  );
  return { position, velocity: position.map((v, i) => (next[i] - v) / 0.1) as Vec3 };
}

export function platformActivity(p: Platform, time: number) {
  if (p.lostAt !== null && time >= p.lostAt) return "lost";
  return p.activity.filter((a) => a.time <= time).at(-1)?.state || "ready";
}
