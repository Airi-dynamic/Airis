import type { MinimapNativeCamera } from "./minimap-logical-cold";
import type { MinimapNativeTilePlacement } from "../minimap-overview";

export type ColdTilePlan = {
  key: string;
  level: number;
  divisor: number;
  rows: number;
  first: number;
  last: number;
  total: number;
  geometry: string;
};
export type ColdTile = MinimapNativeTilePlacement & {
  key: string;
  index: number;
  plan: ColdTilePlan;
  pixels: number;
  camera: MinimapNativeCamera;
};

/** Implicit output grid, independent of document length. Every tier is
 * reduced directly from original area sources; no rounded tier is input. */
export function coldTilePlan(
  camera: MinimapNativeCamera,
  source: { sourceWidth: number; total: number; geometry: string },
  identity: string,
  frameBudget: number,
  selectedLevel?: number,
): ColdTilePlan | undefined {
  const width = Math.ceil(camera.width * (devicePixelRatio || 1)),
    nativeDivisor = source.sourceWidth / width,
    ratio = 1 / (camera.scale * (devicePixelRatio || 1) * nativeDivisor),
    preferred = Math.floor(Math.log2(ratio)),
    level = selectedLevel ?? preferred;
  // Keep the existing exact near-camera sampler, including short documents
  // whose full-height presentation can enlarge its native vertical samples.
  if (level < 1 || level > preferred || !(source.total > 0)) return;
  const divisor = nativeDivisor * 2 ** level,
    rows = Math.max(1, Math.min(1024, Math.floor((2 * 1024 ** 2) / (width * 4)) - 2)),
    span = rows * divisor,
    first = Math.floor(camera.from / span);
  let last = Math.floor(camera.to / span);
  if (last * span >= camera.to) last--;
  // An oversized physical viewport keeps its ordinary streaming frame path;
  // this is cache admission, never a document or block size restriction.
  const key = [identity, source.geometry, "native-tier", width, level, rows].join("/");
  if ((last - first + 1) * ((rows + 2) * width * 4 + (key.length + 24) * 2) > frameBudget) return;
  return { key, level, divisor, rows, first, last, total: source.total, geometry: source.geometry };
}
export function coldTile(plan: ColdTilePlan, index: number, camera: MinimapNativeCamera): ColdTile {
  const top = index * plan.rows * plan.divisor,
    height = Math.min(plan.rows * plan.divisor, plan.total - top),
    pixels = Math.min(plan.rows, Math.ceil(height / plan.divisor)) + 2,
    imageTop = (index * plan.rows - 1) * plan.divisor,
    imageSpan = pixels * plan.divisor;
  return {
    key: plan.key + "/" + index,
    index,
    plan,
    top,
    height,
    imageTop,
    imageSpan,
    pixels,
    camera: { ...camera, from: imageTop, to: imageTop + imageSpan },
  };
}
