import { keyOf } from "../../storage/content-identity.mjs";
import { minimapContentAddress } from "../delivery/minimap-content-address.mjs";
import { minimapResourceCssFacts } from "../delivery/minimap-cache-inputs.mjs";
import {
  minimapDescriptionKeys,
  captureMinimapDescription,
  bindMinimapDescription,
  sameMinimapDescription,
} from "./minimap-description.mjs";

/** Evidence is a hint in front of the ordinary font/layout cache. The first
 * consumer that needs actual HTML compares the hint with the real producer;
 * disagreement drops it and retries using fresh keys, never a new gate. */
export function createMinimapDescriptionScope({
  cache,
  epoch,
  describe,
  headingEvidence,
  projectPlacement,
  environment,
  production,
}) {
  const remember = (keys, metadata, canonicalAllowed) => {
    cache.invalidate(keys.canonical);
    cache.invalidate(keys.bound);
    if (metadata)
      cache.set(metadata.slots === null || !canonicalAllowed ? keys.bound : keys.canonical, metadata);
  };
  const fresh = async (row, keys) => {
    const receipt = production ? await production.get(keys.bound, () => describe(row.i), row) : null,
      described = receipt ? receipt.value : await describe(row.i),
      projected = projectPlacement(described.resource, environment);
    const metadata = captureMinimapDescription(described.resource, row.input, projected, described.headings);
    // Only actual production of these exact unplaced payloads can publish a
    // placement-independent hint. Bound-only results preserve current IDs.
    remember(keys, metadata, described.searchPlacementStable === true);
    return {
      metadata: metadata ?? {
        version: 1,
        resourceKey: keyOf(projected.resource),
        content: minimapContentAddress(projected.addressResource),
        css: minimapResourceCssFacts(described.resource),
        headings: described.headings,
        slots: null,
      },
      placement: projected.placement,
      // A description produced by another root/page is immutable host data; it
      // never installed this row in the current browser's resident descriptor map.
      resource: async () => projected.resource,
      measurement: async () =>
        projected.changed || (receipt && !receipt.local) ? { resource: projected.resource } : {},
    };
  };
  return {
    async prepare(rows) {
      const keyed = rows.map((row) => ({ row, keys: minimapDescriptionKeys(row.input, epoch) })),
        hints = await cache.getMany(keyed.flatMap(({ keys }) => [keys.canonical, keys.bound])),
        dependencies = [
          ...new Set([...hints.values()].flatMap((value) => value?.headings.map(([id]) => id) ?? [])),
        ],
        headings = new Map(dependencies.length ? await headingEvidence(dependencies) : []);
      return keyed.map(({ row, keys }) => {
        let metadata = hints.get(keys.canonical);
        if (metadata?.slots === null) metadata = null;
        metadata ??= hints.get(keys.bound);
        if (metadata && !metadata.headings.every(([id, digest]) => headings.get(id) === digest))
          metadata = null;
        const binding = metadata && bindMinimapDescription(metadata, row.input);
        if (!binding?.valid) return { row, load: () => fresh(row, keys) };
        let current;
        const changed = {};
        return {
          row,
          async load() {
            return {
              metadata,
              placement: binding.placement,
              changed,
              async measurement() {
                current ??= fresh(row, keys);
                const actual = await current;
                if (!sameMinimapDescription(metadata, actual.metadata)) throw changed;
                return actual.measurement();
              },
              replacement: () => current,
            };
          },
        };
      });
    },
  };
}
