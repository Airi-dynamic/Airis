import { minimapCacheInputs } from "../delivery/minimap-cache-inputs.mjs";
import { minimapResourcesPresent } from "../delivery/minimap-resource-membership.mjs";
import { logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/** Only proven-unread publication bindings leave the cache identity. The
 * actual browser still receives its original author/source environment. */
export function minimapSidebarCheckpointInputs(input, profile, environment) {
  // The paged outline is not expanded to infer absent dependencies. Its root
  // authenticates the row text; keep the complete environment at this level.
  // Individual row proofs still project their own actual native markup.
  if (input.logicalOutline) return { input, profile, environment };
  const markup = [
    ...(input.outlineRecords ?? []),
    ...Object.values(input.surfaces ?? {}).flatMap((surface) =>
      [surface.pane, ...(surface.ancestors ?? []), surface.surface, surface.list].filter(
        (value) => typeof value === "string",
      ),
    ),
  ].join("");
  const project = minimapCacheInputs(input.nativeCss ?? input.css),
    resource = { html: markup };
  const projected = project(resource, profile, environment);
  const projectEnvironment = (value) => {
    const source = project(resource, profile, [environment[0], [value.html, value.body]]);
    return { ...value, html: source.environment[1][0], body: source.environment[1][1] };
  };
  return {
    input: {
      ...input,
      environment: projectEnvironment(input.environment),
      ...(input.nativeEnvironment ? { nativeEnvironment: projectEnvironment(input.nativeEnvironment) } : {}),
    },
    profile: projected.profile,
    environment: projected.environment,
  };
}

/** A sidebar product owns the exact published bodies, including on reuse.
 * Internal layout/source rasters are not publication dependencies. */
export function validMinimapSidebarCheckpoint(value) {
  if (
    ![1, 2].includes(value?.version) ||
    !Array.isArray(value.references) ||
    value.references.some((ref) => !hash(ref)) ||
    new Set(value.references).size !== value.references.length
  )
    return false;
  let surfaces;
  try {
    surfaces = readMinimapSidebarCheckpoint(value);
  } catch {
    return false;
  }
  if (!surfaces || typeof surfaces !== "object" || Array.isArray(surfaces)) return false;
  const references = new Set(value.references);
  return Object.entries(surfaces).every(
    ([kind, surface]) =>
      ["outline", "explorer"].includes(kind) &&
      surface &&
      (Array.isArray(surface.rows) ||
        (logicalRangeRefValid(surface.rowDirectory) &&
          logicalRangeRefValid(surface.geometry) &&
          surface.rowDirectory.count === surface.geometry.count &&
          hash(surface.logicalOutline))) &&
      Array.isArray(surface.overviews) &&
      Number.isFinite(surface.total) &&
      surface.total >= 0 &&
      surface.overviews.every(
        (level) =>
          Number.isFinite(level?.divisor) &&
          level.divisor > 0 &&
          (logicalRangeRefValid(level.tileDirectory) ||
            (Array.isArray(level.tiles) &&
              level.tiles.every(
                (tile) =>
                  hash(tile?.digest) &&
                  tile.file === "reading-map/" + tile.digest + ".bin" &&
                  references.has(tile.digest),
              ))),
      ),
  );
}

/** Canonical node records must not reorder authenticated inline page bytes.
 * The exact small root strings own the original serialization; the tile and
 * row bodies remain in the ordinary paged resource closure. */
export function readMinimapSidebarCheckpoint(value) {
  return value.version === 2 ? JSON.parse(value.surfaces) : value.surfaces;
}

/** Authenticate flat CAS membership in bounded batches; never enumerate CAS
 * or reopen every intermediate row/layout node graph. */
export async function minimapSidebarCheckpointPresent(store, value, signal) {
  return minimapResourcesPresent(store, value.references, signal);
}
