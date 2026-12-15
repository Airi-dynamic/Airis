/** These tokens belong only to producer-injected nested shard locators.
 * The immutable payload retains them; each placed row owns its current IDs. */
export const minimapShardSlotPrefix = "airi-minimap-shard-slot:";

export function minimapPlacementIdentity(reference) {
  if (!reference) return undefined;
  return reference.placement?.length
    ? reference.digest + "/" + JSON.stringify(reference.placement)
    : reference.digest;
}

function boundId(value, placement) {
  if (!placement?.length || !value.startsWith(minimapShardSlotPrefix)) return value;
  const ordinal = value.slice(minimapShardSlotPrefix.length);
  return /^(?:0|[1-9][0-9]*)$/u.test(ordinal) ? (placement[Number(ordinal)] ?? value) : value;
}

/** Copy only the small row metadata; cached arrays and payloads stay immutable. */
export function bindMinimapShards(shards, placement) {
  if (!placement?.length || !shards?.length) return shards;
  return shards.map((row) => {
    const id = boundId(row[0], placement);
    return id === row[0] ? row : [id, ...row.slice(1)];
  });
}

/** Bind a private clone before it joins either the reader or atlas scene. */
export function bindMinimapElement(element, placement) {
  if (!placement?.length) return;
  const attribute = "data-minimap-shard-address";
  for (const node of [element, ...element.querySelectorAll("[" + attribute + "]")]) {
    const value = node.getAttribute(attribute);
    if (value === null) continue;
    const id = boundId(value, placement);
    if (id !== value) node.setAttribute(attribute, id);
  }
}
