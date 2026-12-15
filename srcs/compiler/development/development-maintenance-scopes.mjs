import path from "node:path";
import { inside } from "./dev-inputs.mjs";
import { captureGenerationChangeSet } from "../output/generation-change-set.mjs";

/** Narrow only authenticated-workflow hints for ordinary Markdown saves.
 * Deletions, directory/config/source-lock changes and discontinuous observations
 * retain full maintenance; a path hint never authorizes skipping compiler checks. */
export function developmentMaintenanceScopes(root, source, collections, changes) {
  const full = collections?.length
    ? collections.map((id) => path.relative(root, path.join(source, id)))
    : [path.relative(root, source)];
  if (!changes) return full;
  const value = captureGenerationChangeSet(changes);
  if (!value.baseGeneration || value.continuity !== "continuous" || !value.changes.length) return full;
  if (
    value.changes.some(
      (item) =>
        !inside(source, item.path) || !item.path.endsWith(".md") || !["change", "add"].includes(item.event),
    )
  )
    return full;
  return value.changes
    .filter(
      (item) => !collections?.length || collections.some((id) => inside(path.join(source, id), item.path)),
    )
    .map((item) => path.relative(root, item.path));
}
