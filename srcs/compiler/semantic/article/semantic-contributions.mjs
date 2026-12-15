import { occurrenceContributions } from "../../article/catalog/occurrence-contributions.mjs";
import { isSemanticPart, isPlainSemanticDocument } from "./semantic-delivery-contract.mjs";

export function deliveryContent(part) {
  if (part.kind !== "block") return part;
  const { sourcePosition: _position, ...content } = part;
  return Object.freeze(content);
}
const family = occurrenceContributions({
  validDocument: isPlainSemanticDocument,
  validPart: isSemanticPart,
  positionOf: (part) => (part.kind === "block" ? part.sourcePosition : null),
  withPosition: (part, sourcePosition) => ({ ...part, sourcePosition }),
  contentOf: deliveryContent,
});
export const semanticContributionFamily = family;
export const hasNativeSemanticContributions = family.has;
export const nativeContributionTree = family.native;
export const restoreContributionTree = family.restore;
export const captureSemanticContributions = family.capture;
export const replaceSemanticContributions = family.replace;

export const semanticPayloads = family.payloads;
export const semanticContributions = family.contributions;
