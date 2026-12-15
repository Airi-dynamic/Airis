/** Build-only lazy reader input. The descriptor is accepted only through its
 * completed owned collection proof, never as a caller-provided content hash. */
import path from "node:path";
import { realpath } from "node:fs/promises";
import { keyOf, canonical } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/storage-access.mjs";
import { PackedProofStore } from "../../storage/proofs/proof-storage-access.mjs";
import { ProofMemo, ProofIntegrityError } from "../../storage/proofs/proof-memo.mjs";
import { acquireReader } from "../../storage/proofs/proof-storage-access.mjs";
import {
  SOURCE_COLLECTION_KIND,
  validSourceCollection,
  loadCollectionReaders,
  openCollectionReaders,
} from "../verification/source-collection-proof.mjs";
import { lazyReaderCaptureInput } from "../../symbols/reader/symbols-reader-capture.mjs";
import { readerSemanticCaptureDescriptor } from "../../reader/reader-telemetry.mjs";

export async function withSourceReaderInput(cache, descriptor, run) {
  if (
    descriptor?.schema !== "SourceCollectionCheckpoint/1" ||
    ["identity", "proof", "verifier"].some((key) => !/^[a-f0-9]{64}$/u.test(descriptor[key] ?? ""))
  )
    throw Error("completed source collection descriptor required");
  const { identity, proof: key, verifier } = descriptor;
  cache = await realpath(cache);
  const directory = path.join(cache, "navigation-owned-v1");
  const release = await acquireReader(cache, { purpose: "source-reader-input" });
  const store = new PackedProofStore(directory),
    memo = new ProofMemo(directory, { store });
  try {
    return await store.withLease(async () => {
      const proof = await memo.lookup({
        kind: SOURCE_COLLECTION_KIND,
        verifier,
        inputs: { identity },
        accept: (value) => validSourceCollection(value, identity),
      });
      if (!proof || proof.key !== key) throw Error("reader input has no completed collection proof");
      const value = proof.value,
        work = {
          readerCaptureLoads: 0,
          readerCaptureManifests: 0,
          readerRawRecords: 0,
          readerRawDeferredRecords: 0,
        };
      let pending, opened;
      return run({
        identity: keyOf("RetainedReaderInput/2", value.readerCaptures.map(readerSemanticCaptureDescriptor)),
        work,
        open: () =>
          (opened ??= (async () => {
            try {
              const handles = await openCollectionReaders(store, value, {
                rawOwner: cache,
                onLoad: () => {
                  work.readerCaptureLoads++;
                },
              });
              if (handles) {
                work.readerCaptureManifests += handles.length;
                work.readerRawDeferredRecords = handles.reduce(
                  (sum, handle) => sum + lazyReaderCaptureInput(handle).raw.length,
                  0,
                );
              }
              return handles;
            } catch (error) {
              throw new ProofIntegrityError("retained reader inventory incomplete: " + error.message);
            }
          })()),
        load: () =>
          (pending ??= (async () => {
            try {
              const readers = await loadCollectionReaders(store, value, { rawOwner: cache });
              work.readerCaptureLoads++;
              work.readerRawDeferredRecords = readers.reduce((sum, item) => sum + item.raw.length, 0);
              return readers;
            } catch (error) {
              throw new ProofIntegrityError("retained reader input incomplete: " + error.message);
            }
          })()),
      });
    });
  } catch (error) {
    if (error.code === "PROOF_INTEGRITY")
      await atomicWrite(
        path.join(directory, "integrity-state.json"),
        canonical({
          schema: "OwnedNavigationIntegrity/1",
          status: "failed",
          failure: { operation: "source-reader-input", message: error.message },
          recovery: "Explicit repair and a successful exclusive scrub are required.",
        }),
      );
    throw error;
  } finally {
    try {
      await store.close();
    } finally {
      await release();
    }
  }
}
