import type { FactionId } from "./geography";
import { clamp } from "./motion";
/** Origin semantics: western alliances are cool, Soviet alliances warm; regional forces keep a distinct hue. */
export const FORCE_COLORS: Record<FactionId, { color: string; label: string }> = {
  usa: { color: "#8adeff", label: "US / ICE BLUE" },
  ussr: { color: "#ff777b", label: "USSR / RED" },
  uk: { color: "#c1a0ff", label: "UNITED KINGDOM / VIOLET" },
  france: { color: "#6b9cff", label: "FRANCE / BLUE" },
  china: { color: "#ffe078", label: "CHINA / GOLD" },
  israel: { color: "#eef7ff", label: "ISRAEL / WHITE" },
  "south-africa": { color: "#ffac68", label: "SOUTH AFRICA / ORANGE" },
};
export const HISTORY_TRACK_LIMIT = 0.4;
export const HISTORY_IMPACT_LIMIT = 0.65;
/** Simulation seconds, independent of frame rate. Old marks approach a readable, nonzero floor. */
export function phosphorLevel(age: number, kind: "track" | "impact") {
  const floor = kind === "track" ? 0.28 : 0.46;
  return (
    floor +
    ((kind === "track" ? 0.8 : 0.9) - floor) * Math.exp(-Math.max(0, age) / (kind === "track" ? 18 : 30))
  );
}
export function markerColor(faction: FactionId) {
  return FORCE_COLORS[faction].color;
}
/** Fast, smooth expansion with no initial jump; the disk interior always stays flat and opaque. */
export function impactExpansion(age: number, radius: number) {
  const t = clamp(age / (1.8 + radius / 160));
  return 1 - Math.pow(1 - t, 3);
}
