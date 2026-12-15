import { keyOf } from "../../storage/content-identity.mjs";
import { readDocumentArtifact, documentContentIdentity } from "../../document/input/document-cache.mjs";

/** The normal and inspection consumers name the same admitted source artifact.
 * Its native occurrence root is metadata here; no source body or contribution
 * is hydrated to decide whether a completed placement can be reused. */
export async function captureLogicalSourceProjection({
  store,
  source,
  digest,
  document,
  syntax = null,
  recipes,
  analysisKey,
  commentReview,
  nativeImplementation,
  signal,
}) {
  const header = await readDocumentArtifact(store, document, {
    sourceDigest: digest,
    commentReview,
    references: false,
    signal,
  });
  const documentIdentity = await documentContentIdentity(store, header, { signal }),
    value = {
      version: 2,
      kind: "logical-source-projection",
      source,
      digest,
      document,
      documentIdentity,
      syntax,
      recipes,
      analysisKey,
      commentReview,
      contributions: header.semanticContributions
        ? { partsRoot: header.semanticContributions.partsRoot, count: header.semanticContributions.count }
        : null,
    };
  return {
    body: await store.put(JSON.stringify(value)),
    // The artifact remains the exact proof/recovery locator. Its planner's
    // historical baseline cannot turn unchanged source content into new work.
    identity: keyOf("logical-source-content/1", { ...value, document: documentIdentity }),
    nativeInput: keyOf("native-source-program/1", documentIdentity, analysisKey),
    nativeImplementation,
  };
}
