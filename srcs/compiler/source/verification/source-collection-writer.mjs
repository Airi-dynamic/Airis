/** Production boundary for a completed source collection. Scheduler, plan and
 * progress changes are not semantic inputs to this writer's retained result. */
import { canonical } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/store.mjs";
import {
  captureNavigationInput,
  withNavigationInput,
} from "../../navigation/inputs/navigation-input-capture.mjs";
import { ProofMemo } from "../../storage/proofs/proof-memo.mjs";
import { writeReaderCapture } from "../../symbols/reader/symbols-reader-capture.mjs";
import { verifyOwnedSemanticEvidence } from "../../semantic/evidence/semantic-evidence-proof.mjs";
import {
  SOURCE_COLLECTION_KIND,
  validSourceCollection,
  sourceCollectionIndex,
  collectionStoreAdapter,
} from "./source-collection-proof.mjs";

export async function retainSourceCollection({ cache, store, identity, id, request, snapshot, collection }) {
  const {
    facts,
    normalizedInput: retainedInput,
    readerSource,
    readerSources = [],
    readerCollections = [],
    ...metadata
  } = collection;
  if (facts && retainedInput) throw Error("source collection has both mutable and completed inputs");
  const normalizedInput = retainedInput
    ? await withNavigationInput(cache, retainedInput, () => structuredClone(retainedInput))
    : await captureNavigationInput(cache, facts);
  const readerCaptures = [],
    adapter = collectionStoreAdapter(store);
  if (!Array.isArray(readerSources) || (readerSource && readerSources.length))
    throw Error("invalid retained reader sources");
  for (const source of readerSource ? [readerSource] : readerSources) {
    if (readerCollections.length || source.schema !== "SourceCollectionCheckpoint/1")
      throw Error("invalid retained reader source");
    const proof = await new ProofMemo(store.directory, { store }).lookup({
      kind: SOURCE_COLLECTION_KIND,
      verifier: source.verifier,
      inputs: { identity: source.identity },
      accept: (value) => validSourceCollection(value, source.identity),
    });
    if (!proof || proof.key !== source.proof || proof.value.snapshot !== snapshot)
      throw Error("retained readers lack a completed matching source collection");
    for (const descriptor of proof.value.readerCaptures)
      readerCaptures.push({
        ...descriptor,
        collectionIdentity: descriptor.collectionIdentity ?? proof.value.identity,
      });
  }
  for (const features of readerCollections) {
    const context = canonical({
      schema: "SourceCollectionReaderContext/1",
      identity,
      context: features.context,
    });
    const hash = await adapter.put(context),
      index = { hash, data: hash, bytes: Buffer.byteLength(context) };
    readerCaptures.push(await writeReaderCapture(adapter, { index, features }));
  }
  const value = {
    schema: "SourceCollection/1",
    identity,
    project: id,
    request,
    snapshot,
    ...metadata,
    normalizedInput,
    readerCaptures,
  };
  const legacy = new ContentStore(cache);
  for (const item of value.evidence) {
    const bytes = await legacy.get(item.report);
    if (!bytes) throw Error("missing collection semantic evidence");
    if ((await store.put(bytes)).hash !== item.report) throw Error("collection evidence identity mismatch");
  }
  if (!value.failedUnits.length)
    await verifyOwnedSemanticEvidence(cache, sourceCollectionIndex(value), {
      read: (hash) => store.read("objects", hash),
    });
  return value;
}
