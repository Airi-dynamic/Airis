/** Load a proven immutable base release; protocol 5 is still a supported format. */
const HASH = /^[a-f0-9]{64}$/;

export async function loadSearchBaseRelease(store, hash, collection) {
  if (!HASH.test(hash)) throw Error("invalid search release digest");
  const bytes = await store.get(hash);
  if (!bytes)
    throw Object.assign(Error(`missing/corrupt search release: ${hash}`), {
      code: "SEARCH_RELEASE_UNAVAILABLE",
    });
  const manifest = JSON.parse(bytes);
  if (manifest?.v !== 5 || manifest.collection !== collection || !manifest.meta)
    throw Error("incompatible search release; rebuild complete collection");
  return manifest;
}
