/** Typed retained merged-source checkpoint dependencies. No collector or
 * presentation implementation is imported by the scrub validator. */
import { canonical, digest } from "../../storage/content-identity.mjs";
import { readReaderCapture, openReaderCapture } from "../../symbols/reader/symbols-reader-capture.mjs";
import { semanticValidation } from "../../symbols/semantic-validation-record.mjs";
export const SOURCE_COLLECTION_KIND = "owned-source-collection";
export function validSourceCollection(value, identity) {
  return (
    value?.schema === "SourceCollection/1" &&
    value.identity === identity &&
    Array.isArray(value.failedUnits) &&
    value.failedUnits.length === 0 &&
    Array.isArray(value.readerCaptures) &&
    Array.isArray(value.evidence) &&
    ["NavigationInputCapture/1", "NavigationInputCapture/2", "NavigationInputCapture/3"].includes(
      value.normalizedInput?.schema,
    ) &&
    Boolean(value.coverage) &&
    Boolean(value.counts)
  );
}
export const sourceCollectionIndex = (value) => ({
  project: value.project,
  request: value.request,
  snapshot: value.snapshot,
  coverage: value.coverage,
  validation: semanticValidation(value.snapshot, value.request, value.evidence),
});
export function collectionStoreAdapter(store) {
  return {
    put: async (bytes) => (await store.put(bytes)).hash,
    get: (hash) => store.read("objects", hash),
  };
}
async function collectionReaderIndex(adapter, value, descriptor) {
  const expected = canonical({
    schema: "SourceCollectionReaderContext/1",
    identity: descriptor.collectionIdentity ?? value.identity,
    context: descriptor.context,
  });
  const bytes = await adapter.get(descriptor.index.hash);
  if (
    !bytes ||
    bytes.toString() !== expected ||
    descriptor.index.hash !== digest(bytes) ||
    descriptor.index.data !== descriptor.index.hash ||
    descriptor.index.bytes !== bytes.length
  )
    throw Error("retained reader context identity mismatch");
}
export async function openCollectionReaders(store, value, { rawOwner, onLoad } = {}) {
  if (value.readerCaptures.some((descriptor) => descriptor.abi !== "airi-reader-capture/3")) return null;
  const adapter = collectionStoreAdapter(store),
    result = [];
  for (const descriptor of value.readerCaptures) {
    await collectionReaderIndex(adapter, value, descriptor);
    result.push(await openReaderCapture(adapter, descriptor, descriptor, { rawOwner, onLoad }));
  }
  return result;
}
export async function loadCollectionReaders(store, value, { rawOwner } = {}) {
  const adapter = collectionStoreAdapter(store),
    result = [];
  for (const descriptor of value.readerCaptures) {
    await collectionReaderIndex(adapter, value, descriptor);
    result.push(
      await readReaderCapture(
        adapter,
        descriptor,
        {
          index: descriptor.index,
          context: descriptor.context,
          toolDigest: descriptor.toolDigest,
        },
        { rawOwner },
      ),
    );
  }
  return result;
}
