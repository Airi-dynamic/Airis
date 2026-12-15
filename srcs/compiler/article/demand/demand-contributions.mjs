import { occurrenceContributions } from "../catalog/occurrence-contributions.mjs";
import { contributionStore } from "../catalog/occurrence-contribution-store.mjs";
import { isSemanticPart } from "../../semantic/article/semantic-delivery-contract.mjs";

const hash = /^[a-f0-9]{64}$/u;
export const demandPosition = (part) =>
  part.kind === "ready" ? part.result.block.sourcePosition : part.sourcePosition;
export const positionDemandPart = (part, sourcePosition) =>
  part.kind === "ready"
    ? { ...part, result: { ...part.result, block: { ...part.result.block, sourcePosition } } }
    : { ...part, sourcePosition };
export const validDemandPart = (part) =>
  part?.kind === "pending"
    ? hash.test(part.input)
    : part?.kind === "ready"
      ? isSemanticPart(part.result?.block) && part.result.block.kind === "block"
      : part?.kind === "literal" && isSemanticPart(part);
const metadata = (value) =>
  value?.version === 1 &&
  value.kind === "development-demand" &&
  typeof value.document === "string" &&
  hash.test(value.sourceDigest) &&
  hash.test(value.implementation) &&
  hash.test(value.analysisKey);
const content = (part) => (part.kind === "literal" ? part : positionDemandPart(part, null));
export const demandContributions = occurrenceContributions({
  validPart: validDemandPart,
  validDocument: (value) =>
    metadata(value) && Array.isArray(value.parts) && value.parts.every(validDemandPart),
  positionOf: demandPosition,
  withPosition: positionDemandPart,
  contentOf: content,
  leafSummary: (part) => ({ pendingCount: Number(part.kind === "pending") }),
  branchSummary: (left, right) => ({ pendingCount: left.pendingCount + right.pendingCount }),
});
export function* pendingDemandOccurrences(value) {
  const native = demandContributions.native(value);
  if (!native) {
    for (const [ordinal, part] of value.parts.entries())
      if (part.kind === "pending") yield [ordinal, part.input];
    return;
  }
  function* visit(node, ordinal = 0) {
    if (!node || node.pendingCount === 0) return;
    if (node.left) {
      yield* visit(node.left, ordinal);
      yield* visit(node.right, ordinal + node.left.count);
    } else if (node.value.value.kind === "pending") yield [ordinal, node.value.value.input];
  }
  yield* visit(native.root);
}
export const demandContributionStore = contributionStore({
  nativeContributionTree: demandContributions.native,
  restoreContributionTree: demandContributions.restore,
  deliveryContent: content,
  isSemanticPart: validDemandPart,
  validMetadata: metadata,
  withoutPosition: content,
  withPosition: positionDemandPart,
  errorCode: "DEVELOPMENT_DEMAND_INVALID",
  leafSummary: demandContributions.leafSummary,
  branchSummary: demandContributions.branchSummary,
});
