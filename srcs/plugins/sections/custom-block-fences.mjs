/** Fence names are lexical input; loading parser implementations belongs to DSL validation. */
import { domainEntrypoints } from "../../compiler/document/domain/domain-entrypoints.mjs";
import { isReviewFence } from "../markdown/review-fences.mjs";
import { mediaFences } from "../markdown/media-fence.mjs";
export const detailsFence = "details";
export const ACTIVE_DSL_FENCES = new Set([
  "section",
  detailsFence,
  ...mediaFences,
  ...Object.keys(domainEntrypoints),
]);
export const isDslFence = (node) =>
  node?.type === "code" && (ACTIVE_DSL_FENCES.has(node.lang) || isReviewFence(node));
