/**
 * Deterministic JSON: object keys sorted at every level before stringify.
 *
 * Dependency-free on purpose, so both sides can share one definition: the Node
 * compiler (compiler/storage/store.mjs) and the portable browser codec
 * (src/shared/search/index-codec.mjs). Property order reaches serialized output — and
 * therefore content hashes — so a second copy would be a silent divergence.
 */
export function canonical(value) {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    // Keep JSON.stringify's value/toJSON handling and integer-key ordering.
    // A null prototype also makes __proto__ an ordinary own data property,
    // without allocating a key/value pair array for every object member.
    const ordered = Object.create(null);
    for (const key of Object.keys(item).sort()) ordered[key] = item[key];
    return ordered;
  });
}
