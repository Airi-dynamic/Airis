import { sourceCollisionIds } from "../../scripts/authoring/source/source-id-index.mjs";
import { renderedContentEvidence } from "../../render/content/rendered-content-evidence.mjs";
import { independentWebUnitRoot } from "./regions/web-unit-boundary.mjs";

export function articleUnitFacts(unit) {
  const delivery = unit?.delivery ?? unit?.searchOnly,
    html = unit?.html;
  return Object.freeze({
    compatible: delivery
      ? Boolean(unit.value?.closedMarkup && independentWebUnitRoot(unit.value.root?.tagName))
      : typeof html === "string" && !/\bid="[^"]*$/u.test(html),
    collisionIds: Object.freeze([
      ...(delivery ? delivery.collisionIds : sourceCollisionIds(typeof html === "string" ? html : "")),
    ]),
    evidence: Object.freeze({
      ...(delivery ? delivery.evidence : renderedContentEvidence(typeof html === "string" ? html : "")),
    }),
  });
}
export function joinArticleFacts(left, right) {
  return Object.freeze({
    compatible: left.compatible && right.compatible,
    evidence: Object.freeze({
      contexts: left.evidence.contexts + right.evidence.contexts,
      errors: left.evidence.errors || right.evidence.errors,
      code: left.evidence.code || right.evidence.code,
      diagram: left.evidence.diagram || right.evidence.diagram,
    }),
  });
}

/** Occurrence-counted reservations, maintained from certified preparation deltas.
 * Duplicate authored IDs remain reserved until their last occurrence disappears.
 * It is worker-owned, synchronous state; failed assembly discards it with the
 * rest of the page state. No digest or serialized flag grants reuse. */
export class ArticleCollisionIndex {
  #root = null;
  #counts = new Map();
  #revision = 0;
  update(root, work) {
    const changed = new Map();
    const adjust = (node, step) => {
      if (!node) return;
      if (node.left) {
        adjust(node.left, step);
        adjust(node.right, step);
        return;
      }
      work.unitArticleFactLeavesRead++;
      for (const id of node.facts.collisionIds) {
        const before = this.#counts.get(id) ?? 0,
          count = before + step;
        if (!changed.has(id)) changed.set(id, Boolean(before));
        if (count < 0) throw Error("article collision reservation underflow");
        if (count) this.#counts.set(id, count);
        else this.#counts.delete(id);
      }
    };
    const diff = (before, after) => {
      work.unitArticleFactNodesVisited++;
      if (before === after) return;
      if (
        before?.left &&
        after?.left &&
        before.count === after.count &&
        before.left.count === after.left.count
      ) {
        diff(before.left, after.left);
        diff(before.right, after.right);
      } else {
        adjust(before, -1);
        adjust(after, 1);
      }
    };
    try {
      diff(this.#root, root);
      this.#root = root;
    } catch (error) {
      this.clear();
      throw error;
    }
    if ([...changed].some(([id, before]) => before !== this.#counts.has(id))) this.#revision++;
    const counts = this.#counts;
    return Object.freeze({
      revision: this.#revision,
      has: (id) => counts.has(id),
      [Symbol.iterator]: () => counts.keys(),
    });
  }
  clear() {
    this.#root = null;
    this.#counts.clear();
    this.#revision++;
  }
}
