import { keyOf } from "../../storage/content-identity.mjs";
/** Placement IDs reconnect a native product to this build's virtual shells;
 * they are not content identity. Keep author IDs and authored attributes. */
export function minimapContentAddress(resource) {
  const input = { ...resource };
  delete input.generatedShards;
  delete input.previewNavigation;
  const strip = (value) =>
    value.replace(/\sdata-minimap-(?:shard-address|origin-id)="airi-(?:shard|search)-\d+"/gu, "");
  return keyOf({
    ...input,
    html: strip(input.html),
    ancestors: input.ancestors.map((ancestor) => ({ ...ancestor, attributes: strip(ancestor.attributes) })),
  });
}
