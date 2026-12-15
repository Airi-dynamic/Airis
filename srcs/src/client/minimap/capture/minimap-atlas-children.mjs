/** Retain unchanged native subtrees in their style/layout scope between
 * captures. Moving every root through a DocumentFragment makes Chrome lay out
 * the same large atomic scene again even when only the camera changed. */
export function reconcileMinimapAtlasChildren(parent, elements) {
  const active = new Set(elements);
  for (const element of [...parent.children]) if (!active.has(element)) element.remove();
  let cursor = parent.firstElementChild;
  for (const element of elements) {
    if (element === cursor) cursor = cursor.nextElementSibling;
    else parent.insertBefore(element, cursor);
  }
}
