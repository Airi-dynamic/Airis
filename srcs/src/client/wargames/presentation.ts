import type { Missile, WorldState } from "./model";
/** Immutable membership, determined by configured force size, not the current visible count. */
export function trackGroups(tracks: Iterable<Missile>, time: number, bundled: boolean, level = 1) {
  const groups = new Map<string, { missile: Missile; count: number }>();
  for (const m of tracks) {
    const p = m.trajectory.destination;
    const key = bundled
      ? `${m.faction}/${m.launched}/${Math.floor((p.lon + 180) / (60 * level))}/${Math.floor((p.lat + 90) / (30 * level))}/${m.profile}`
      : String(m.id);
    const group = groups.get(key);
    if (group) {
      group.count += Number(m.trajectory.start <= time);
      if (
        m.trajectory.start < group.missile.trajectory.start ||
        (m.trajectory.start === group.missile.trajectory.start && m.id < group.missile.id)
      )
        group.missile = m;
    } else groups.set(key, { missile: m, count: Number(m.trajectory.start <= time) });
  }
  return [...groups.values()].filter((g) => g.missile.trajectory.start <= time);
}
export function configuredBundling(world: WorldState) {
  return world.scale > 1 || world.platforms.reduce((n, p) => n + p.initialStock, 0) > 5000;
}
export function acceptRevision(
  current: { runId: string; revision: number } | null,
  incoming: { runId: string; revision: number },
) {
  return !current || (incoming.runId === current.runId && incoming.revision > current.revision);
}
