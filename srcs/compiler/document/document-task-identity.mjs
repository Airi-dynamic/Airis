import { keyOf } from "../storage/content-identity.mjs";
import { sourceExcerptAuditIdentity } from "../source/verification/source-excerpt-audit-identity.mjs";

/** Admission and post-render dependency refinement must encode the same task.
 * Scheduling, output paths and observer counters are not semantic inputs. */
export function documentTaskIdentity({
  scope,
  frontKey,
  collection,
  id,
  sourcePath,
  documentPath,
  hash,
  sourceMetadataHash,
  sourceStatusKey,
  navigation,
  title,
  symbolKey = null,
  imageKey,
  authoredAudit,
  sourceExcerptAudit,
  qualityAlgorithm,
  checks,
}) {
  return keyOf(
    scope,
    ...(frontKey ? [{ frontKey }] : []),
    documentPath === undefined
      ? { collection, id, sourcePath }
      : { collection, id, documentPath, locationVersion: 1 },
    hash,
    sourceMetadataHash,
    sourceStatusKey,
    navigation,
    title,
    symbolKey,
    imageKey,
    ...(checks ? [{ checks }] : []),
    ...(qualityAlgorithm
      ? [{ qualityInputVersion: 1 }]
      : authoredAudit
        ? [[authoredAudit.key, authoredAudit.status]]
        : []),
    ...(sourceExcerptAudit ? [sourceExcerptAuditIdentity(sourceExcerptAudit)] : []),
  );
}

/** Image evidence narrows the inventory; it must not discard demo resources. */
export function documentResourceIdentity(document, images) {
  const owned = [
    ...(document.inlineAppKey ? [document.inlineAppKey] : []),
    ...(document.exampleKey ? [["examples", document.exampleKey]] : []),
  ];
  return owned.length ? keyOf(images, ...owned) : images;
}

export const documentDeliveryKey = (taskInput, browserBindings) =>
  keyOf("document-delivery/1", taskInput, browserBindings);
