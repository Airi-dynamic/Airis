// A continuous run of empty shard blocks has no text, margins or line
// boxes. Its exact block size is the sum of its published reservations.
// Keep the native elements (including their IDs and keyboard order) but let
// the browser skip style and layout below a distant section until needed.
export function reserveEmptySections(article: HTMLElement): void {
  if (
    !CSS.supports("content-visibility", "auto") ||
    !CSS.supports("contain-intrinsic-block-size", "1px") ||
    document.getElementById("reading-layout-seed")
  )
    return;
  sections: for (const body of article.querySelectorAll<HTMLElement>(
    ".section-body[data-section-body]:not([style])",
  )) {
    if (body.childElementCount < 2) continue;
    let height = 0;
    for (let node = body.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === Node.TEXT_NODE && !node.textContent?.trim()) continue;
      if (
        !(node instanceof HTMLDivElement) ||
        !node.hasAttribute("data-shard") ||
        node.hasChildNodes() ||
        !/^\d+px$/.test(node.style.minHeight)
      )
        continue sections;
      height += parseFloat(node.style.minHeight);
    }
    if (!height) continue;
    const size = height + "px";
    // The optional map runs in a separate bundle. Its clones need the same
    // ownership marker as the reader, even without shared JS module state.
    body.dataset.readerReservedSize = size;
    body.style.containIntrinsicBlockSize = size;
    body.style.contentVisibility = "auto";
  }
}

/** Measuring a child forces the browser to lay out a skipped subtree.
 * During one map read, use the same contiguous reservations as the reader.
 * A populated or independently resized section needs native geometry. */
export function emptySectionBoxes() {
  type Box = Pick<DOMRect, "top" | "bottom" | "height">;
  const boxes = new Map<HTMLElement, Box>();
  return (root: HTMLElement): Box => {
    const body = root.parentElement;
    const size = body?.dataset.readerReservedSize;
    if (!body || !size) return root.getBoundingClientRect();
    const known = boxes.get(root);
    if (known) return known;
    const section = body.getBoundingClientRect();
    if (section.height !== parseFloat(size)) return root.getBoundingClientRect();
    let top = section.top;
    const rows: [HTMLElement, Box][] = [];
    for (const child of body.children) {
      if (!(child instanceof HTMLDivElement) || !child.hasAttribute("data-shard") || child.hasChildNodes())
        return root.getBoundingClientRect();
      const height = parseFloat(child.style.minHeight);
      rows.push([child, { top, height, bottom: top + height }]);
      top += height;
    }
    if (top !== section.bottom) return root.getBoundingClientRect();
    for (const [child, box] of rows) boxes.set(child, box);
    return boxes.get(root) ?? root.getBoundingClientRect();
  };
}

/** A populated section must recover normal margin collapse, overflow and
 * fixed descendants. Mirrors also need the native, unreserved flow. */
export function releaseEmptySection(body: HTMLElement | null, target = body): void {
  if (!body || !target) return;
  const size = body.dataset.readerReservedSize;
  if (!size) return;
  if (target.style.containIntrinsicBlockSize === size)
    target.style.removeProperty("contain-intrinsic-block-size");
  if (target.style.contentVisibility === "auto") target.style.removeProperty("content-visibility");
  if (!target.style.length) target.removeAttribute("style");
  delete target.dataset.readerReservedSize;
}
