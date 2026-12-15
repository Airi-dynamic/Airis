import { fromHtml } from "hast-util-from-html";
export const REVIEW_NATIVE_DELIVERY = 1;

// Only the live review renderer supplies this boundary. A serialized review
// flag cannot detach arbitrary authored HTML from its document repair context.
const prepared = new WeakMap();
export function prepareReviewWeb(html, { position, kind } = {}) {
  const tree = fromHtml(html, { fragment: true });
  // Retain every repaired sibling if a future renderer emits more than one.
  const root = tree.children.length === 1 ? tree.children[0] : tree;
  prepared.set(
    root,
    position && kind && typeof root.properties?.id === "string"
      ? Object.freeze({
          start: position.start.offset,
          end: position.end.offset,
          kind,
          id: root.properties.id,
        })
      : null,
  );
  return root;
}
export const isPreparedReviewWeb = (node) => prepared.has(node);
export const reviewWebOrigin = (node) => prepared.get(node) ?? null;
export function transferReviewWebOrigin(from, to) {
  if (prepared.has(from)) prepared.set(to, prepared.get(from));
}
