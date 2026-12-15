import { keyOf } from "../storage/content-identity.mjs";
import { sourceExcerptAuditIdentity } from "../source/verification/source-excerpt-audit-identity.mjs";

/** Publication reuse follows the actual page/search/outline recipes, never the
 * mere absence of author edits. The full transaction/root key remains fresh. */
export function collectionPublicationKey({ taskScope, searchKey, outlineKey, documents, documentInputs }) {
  return keyOf(
    "collection-publication/3",
    taskScope,
    searchKey,
    outlineKey,
    documents.map((document) => {
      const { id, sourcePath, documentPath, authoredAudit, sourceExcerptAudit, qualityAlgorithm, title } =
        document;
      return {
        id,
        path: documentPath ?? sourcePath,
        body: documentInputs.get(document),
        author: qualityAlgorithm ? null : authoredAudit ? [authoredAudit.key, authoredAudit.status] : null,
        excerpt: sourceExcerptAuditIdentity(sourceExcerptAudit),
        title,
      };
    }),
  );
}

export function canReuseCollectionPublication(
  before,
  key,
  { force = false, verify, inputChanged = false } = {},
) {
  // Repair-only admission must retain the existing cache-recovery pipeline.
  return (
    inputChanged &&
    !force &&
    verify !== "full" &&
    /^[a-f0-9]{64}$/u.test(key) &&
    before?.publicationKey === key &&
    Boolean(before.outputs) &&
    Object.values(before.docs ?? {}).every((document) => Boolean(document.search))
  );
}
