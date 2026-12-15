import { randomBytes } from "node:crypto";
import rehypeRaw from "rehype-raw";
import { isGeneratedWebUnit } from "../../document/domain/generated-web.mjs";
import { transferUnitTicket } from "../units/unit-reference.mjs";
import { transferReviewWebOrigin } from "../../review/review-web-unit.mjs";

const owned = new WeakSet(),
  accepted = new WeakSet(),
  parse = rehypeRaw();

/** Only native lowerers grant this lease. Authored attributes and serialized
 * trees cannot certify a closed region or recover invocation source positions. */
export function markRegionWeb(node) {
  owned.add(node);
  return node;
}
export const isAcceptedRegionWeb = (node) => accepted.has(node);

/** First perform the ordinary whole-document HTML5 repair, including authored
 * containers and foster parenting. A private, invocation-only attribute carries
 * the actual generated element through parse5; it is removed before any output
 * or cache identity is produced. Never replace a region with an opaque comment
 * until the parser has decided its real parent and contents. */
export function acceptDocumentRegionWeb(tree, file) {
  const property = "dataAiriRegion" + randomBytes(16).toString("hex"),
    origins = [],
    pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === "element" && (owned.has(node) || isGeneratedWebUnit(node))) {
      origins.push(node);
      node.properties ??= {};
      node.properties[property] = String(origins.length - 1);
    }
    for (const child of node.children ?? []) pending.push(child);
  }
  let result;
  try {
    result = parse(tree, file);
  } finally {
    for (const node of origins) delete node.properties[property];
  }
  const found = new Map(),
    visit = [result];
  while (visit.length) {
    const node = visit.pop(),
      marker = node.properties?.[property];
    if (marker !== undefined) {
      delete node.properties[property];
      const origin = origins[Number(marker)];
      if (!origin || node.tagName !== origin.tagName || found.has(origin))
        throw Error("HTML5 repair duplicated or changed a native region root");
      found.set(origin, node);
      node.position = origin.position;
      if (origin.data) node.data = { ...origin.data };
      transferUnitTicket(origin, node);
      transferReviewWebOrigin(origin, node);
      accepted.add(node);
    }
    for (const child of node.children ?? []) visit.push(child);
  }
  return result;
}
