import { logicalStateIndex } from "../../logical/state/logical-state-store.ts";
import { prepareIndexValue } from "../../../shared/search/index-tree.mjs";

/** One frozen relation query owns its visits. Only its immutable radix root
 * remains resident; the existing page task serializes writes and retires them
 * through its signal before another task can publish a replacement root. */
export class SourceReferenceVisits {
  constructor(root = null) {
    this.root = root;
  }
  async read(page, signal) {
    signal.throwIfAborted();
    if (!this.root) return;
    const key = String(page);
    return (await logicalStateIndex(signal).getMany(this.root, [key])).get(key);
  }
  async write(records, signal) {
    signal.throwIfAborted();
    // Capture values before IO; Monaco can keep updating its live view while
    // the requested page and the previous reading point are being prepared.
    const edits = records.map(([page, value]) => [String(page), prepareIndexValue(value)]),
      next = await logicalStateIndex(signal).apply(this.root, edits);
    signal.throwIfAborted();
    this.root = next.root;
  }
}

/** Physical window rebasing does not change a logical reading point. Ignore
 * its model-local snapshot/scroll origin when checking a prepared departure. */
export function sourceReferenceViewKey(state) {
  const view = state?.view;
  return JSON.stringify({
    reference: state?.reference,
    view: view && {
      abi: view.abi,
      anchor: view.anchor,
      anchorTop: view.anchorTop,
      horizontalAnchor: view.horizontalAnchor,
      anchorLeft: view.anchorLeft,
      selections: view.selections,
      markers: view.markers,
      sourceMatches: view.sourceMatches,
      sourceMatchBounds: view.sourceMatchBounds,
    },
  });
}
