import { composeOutputManifests, removeOutputManifestContribution } from "../../output/output-manifest.mjs";

/** Page products retain independent immutable leaves. Replacing one page
 * changes its ownership path, without copying every other page's tile map. */
export function minimapOutputOwnership(prior, records, standalonePage) {
  const previous =
    prior.root.producerOutputs?.minimap ??
    composeOutputManifests(...Object.values(prior.minimap ?? {}).map((row) => row.outputs));
  let base = removeOutputManifestContribution(prior.root.outputs, previous);
  // The initial standalone body was explicitly adopted for rollback. Its new
  // loader-bearing bytes now belong to this minimap producer instead.
  if (standalonePage && Object.hasOwn(base, standalonePage))
    base = removeOutputManifestContribution(base, { [standalonePage]: base[standalonePage] });
  const current = composeOutputManifests(...Object.values(records).map((row) => row.outputs));
  return { current, rootOutputs: composeOutputManifests(base, current) };
}
