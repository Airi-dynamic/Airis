import { demandContributions, demandPosition } from "./demand-contributions.mjs";
import { deliveryContent, restoreContributionTree } from "../../semantic/article/semantic-contributions.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import { isSemanticPart } from "../../semantic/article/semantic-delivery-contract.mjs";
import { canonical, digest } from "../../storage/content-identity.mjs";

/** The completion boundary changes demand records into semantic references,
 * not back into a flat document. Only native ready subtrees can be retained;
 * pending records depend on this generation's separately verified results. */
export class DemandSemanticProjection {
  #ready = new WeakMap();
  #leaves = new Map();
  #branches = new WeakMap();
  #references = new WeakMap();
  #outputs = new WeakMap();
  #empty = Object.freeze({});
  project(plan, results, onWork) {
    const native = demandContributions.native(plan);
    if (!native) return null;
    const work = {
      demandSemanticNodesVisited: 0,
      demandSemanticNodesInherited: 0,
      demandSemanticLeavesMapped: 0,
      demandSemanticLeavesReused: 0,
    };
    const visit = (node) => {
      if (!node) return null;
      work.demandSemanticNodesVisited++;
      const previous = node.pendingCount === 0 && this.#ready.get(node);
      if (previous) {
        work.demandSemanticNodesInherited += node.count;
        return previous;
      }
      let next;
      if (node.left) {
        const left = visit(node.left),
          right = visit(node.right);
        let rights = this.#branches.get(left);
        next = rights?.get(right);
        if (!next) {
          next = Object.freeze({
            count: node.count,
            height: node.height,
            left,
            right,
            ordinalSpan: left.ordinalSpan + right.ordinalSpan,
            authorCount: left.authorCount + right.authorCount,
          });
          if (!rights) {
            rights = new WeakMap();
            this.#branches.set(left, rights);
          }
          rights.set(right, next);
          const a = this.#outputs.get(left),
            b = this.#outputs.get(right);
          this.#outputs.set(
            next,
            a === this.#empty ? b : b === this.#empty ? a : Object.freeze({ ...a, ...b }),
          );
        }
      } else {
        const record = node.value,
          part = record.value;
        const result = part.kind === "pending" ? results.get(part.input)?.result : part.result;
        if (part.kind !== "literal" && !result?.block) throw Error("missing verified demand contribution");
        const value =
          part.kind === "literal"
            ? part
            : immutable({ ...result.block, sourcePosition: demandPosition(part) });
        if (!isSemanticPart(value)) throw Error("invalid completed demand contribution");
        const content = deliveryContent(value);
        // Pending -> ready changes the demand node, not its produced content.
        // Weak bounded interning preserves the same semantic occurrence without
        // retaining payloads beyond the owning plans/readers.
        const key =
          part.kind === "literal"
            ? null
            : digest(
                canonical([
                  record.ordinalGap,
                  record.relative,
                  content,
                  result.semanticPage,
                  result.symbolOutputs ?? {},
                ]),
              );
        next = key && this.#leaves.get(key)?.deref();
        if (next) work.demandSemanticLeavesReused++;
        else {
          next = Object.freeze({
            count: 1,
            height: 1,
            ordinalSpan: record.ordinalGap,
            authorCount: Number(record.relative !== null),
            value: Object.freeze({ ...record, value, content }),
          });
          work.demandSemanticLeavesMapped++;
          if (result) this.#references.set(content, result.semanticPage);
          const outputs = result?.symbolOutputs;
          this.#outputs.set(
            next,
            outputs && Object.keys(outputs).length ? immutable({ ...outputs }) : this.#empty,
          );
          if (key) {
            if (this.#leaves.size >= 32768) this.#leaves.delete(this.#leaves.keys().next().value);
            this.#leaves.set(key, new WeakRef(next));
          }
        }
      }
      if (node.pendingCount === 0) this.#ready.set(node, next);
      return next;
    };
    const root = visit(native.root);
    onWork?.(work);
    return {
      semanticDocument: restoreContributionTree({ version: 2 }, root, native.index),
      // Lookup is tied to the authenticated content object, not just its hash.
      // A wire object cannot claim the producer's prepared reference.
      preparedBlocks: Object.freeze({
        get: (body, part) => (part?.body === body ? this.#references.get(part) : undefined),
      }),
      symbolOutputs: this.#outputs.get(root) ?? this.#empty,
    };
  }
  clear() {
    this.#ready = new WeakMap();
    this.#leaves.clear();
    this.#branches = new WeakMap();
    this.#references = new WeakMap();
    this.#outputs = new WeakMap();
  }
}
