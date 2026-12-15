import { articleOriginOf } from "../../document/input/document-origin.mjs";
import { isArticleDeliveryPlan } from "../../article/article-delivery-plan.mjs";
import { nativeSearchProjectionPlan } from "../../search/projection/search-projection-plan.mjs";
import { preparedArticleUnitAt } from "../../semantic/article/semantic-page-state.mjs";
import { nativeUnitDelivery } from "../../article/units/unit-delivery-reader.mjs";
import { compositionBoundary } from "../../article/units/native-composition-unit-reader.mjs";
import { logicalSourceBoundary } from "./logical-source-boundary.mjs";

const native = new WeakMap();
export async function consumeLogicalDocumentSource(access, operation) {
  const token = Object.freeze({});
  native.set(token, access);
  try {
    return await operation(token);
  } finally {
    native.delete(token);
  }
}

export function logicalDocumentSource(token) {
  const access = native.get(token);
  if (!access) throw logicalSourceBoundary();
  return access;
}

/** Existing callers keep their actual native plan. This adapter exposes the
 * same source operations without manufacturing another ArticleDeliveryPlan. */
export function legacyLogicalDocumentSource(plan) {
  if (!isArticleDeliveryPlan(plan)) throw compositionBoundary();
  const search = nativeSearchProjectionPlan(plan.projection),
    article = plan.boundary?.childNodes[0];
  if (!search || article?.tagName !== "article") throw compositionBoundary();
  return {
    article,
    origin: articleOriginOf(plan),
    evidence: plan.root.facts.evidence,
    literalOwnership: false,
    palette: () => (plan.root.palette ?? [])[Symbol.iterator](),
    *collisionIds() {
      const stack = [plan.root];
      while (stack.length) {
        const node = stack.pop();
        if (node.left) stack.push(node.right, node.left);
        else yield* node.facts.collisionIds;
      }
    },
    idForOwner: (node) => plan.projection.idForOwner(node),
    sectionAt: (ordinal) => search.sections[ordinal],
    unitDescriptor: (ordinal) => {
      const placed = preparedArticleUnitAt(plan.root, ordinal),
        unit = placed.unit;
      if (!nativeUnitDelivery(unit?.value, unit?.delivery)) throw compositionBoundary();
      return {
        reference: unit.reference,
        block: placed.block,
        palette: placed.palette,
        occurrence: unit.occurrence,
        scope: plan.projection.scopeForUnit(ordinal),
      };
    },
    *groups() {
      const stack = search.root ? [search.root] : [];
      while (stack.length) {
        const node = stack.pop();
        if (node.left) stack.push(node.right, node.left);
        else yield node.value;
      }
    },
  };
}
