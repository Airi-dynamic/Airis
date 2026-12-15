import { createNativeWebPlacement } from "./logical-native-fields.mjs";
import { openNativeLogicalProgram } from "./logical-native-program-view.mjs";
import { searchOwnerInsertionId } from "../../../src/shared/search/search-owner-id.mjs";
import { canonical, digest } from "../../storage/content-identity.mjs";

const identity = (...values) => digest(canonical(values));

/** Bind only authenticated insertion sites. An authored ID that happens to
 * resemble a generated owner remains an authored Web name. */
export function nativeUnitWebPlacement(row, unit) {
  const current = new Map(row.edits.map((edit) => [edit.at, edit.text])),
    ownedIds = [];
  for (const edit of unit.delivery.owners) {
    const previous = searchOwnerInsertionId(edit.text),
      next = searchOwnerInsertionId(current.get(edit.at));
    if (previous && next) ownedIds.push([previous, next]);
  }
  return createNativeWebPlacement({ ...row.webPlacement, ownedIds });
}

export function openNativeContributionView({
  store,
  reference,
  placement,
  sourceIdentity,
  firstShard = 0,
  signal,
}) {
  const context = typeof placement?.field === "function" ? placement : createNativeWebPlacement(placement);
  return openNativeLogicalProgram({
    store,
    reference,
    placement: context,
    firstShard,
    signal,
    nodeIdentity: (node, metadata) => {
      if (!metadata) return undefined;
      if (metadata.named) return identity("named", context.id(metadata.named), node.tagName);
      return metadata.occurrence
        ? identity("source-literal", sourceIdentity, metadata.occurrence, node.nodeName)
        : undefined;
    },
  });
}
