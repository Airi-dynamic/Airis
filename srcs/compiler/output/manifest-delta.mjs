/** Compare immutable manifest compositions by unchanged part identity. The
 * flattened maps remain the compatibility view and the final conflict oracle. */
import { outputManifestParts } from "./output-manifest.mjs";

export function diffOutputManifests(before = {}, after = {}) {
  const set = Object.create(null),
    removed = [];
  if (before === after) return { set, removed, visited: 0 };
  const left = outputManifestParts.get(before),
    right = outputManifestParts.get(after);
  let candidates;
  if (left && right) {
    const leftParts = new Set(left),
      rightParts = new Set(right);
    candidates = new Set();
    for (const part of left)
      if (!rightParts.has(part)) for (const file of Object.keys(part)) candidates.add(file);
    for (const part of right)
      if (!leftParts.has(part)) for (const file of Object.keys(part)) candidates.add(file);
  } else candidates = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const file of candidates) {
    if (!Object.hasOwn(after, file)) {
      if (Object.hasOwn(before, file)) removed.push(file);
    } else if (!Object.hasOwn(before, file) || before[file] !== after[file]) set[file] = after[file];
  }
  return { set, removed, visited: candidates.size };
}
