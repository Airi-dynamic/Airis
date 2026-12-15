/** The embedded Monaco viewport and the document viewport are independent.
 * Upstream revealRange only handles the former. Never scroll hidden ancestor
 * divs with scrollIntoView: doing so bypasses Monaco's own scroll state. */
import { scrollDocumentBy } from "../../reading/document-scroll.ts";
export function revealArticlePeek(node, preview) {
  if (!node?.isConnected || !node.closest(".airi-code-frame")) return false;
  const position = preview.getSelection()?.getStartPosition() ?? preview.getPosition();
  const visible = position && preview.getScrolledVisiblePosition(position);
  const editorNode = preview.getDomNode();
  if (!visible || !editorNode) return false;
  const rect = editorNode.getBoundingClientRect();
  const widget = node.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || widget.height <= 0) return false;
  const viewport = globalThis.visualViewport;
  const top =
    Math.max(
      viewport?.offsetTop ?? 0,
      document.getElementById("topbar")?.getBoundingClientRect().bottom ?? 0,
    ) + 8;
  const bottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight) - 8;
  const targetTop = rect.top + visible.top;
  const targetBottom = targetTop + visible.height;
  if (targetTop >= top && targetBottom <= bottom && widget.top >= top) return false;
  // Prefer the whole Peek when it fits; for a tall widget, retain its header
  // and actual selected token. User wheel/scroll remains unrestricted later.
  const regionTop = Math.min(widget.top, targetTop);
  const regionBottom = widget.height <= bottom - top ? Math.max(widget.bottom, targetBottom) : targetBottom;
  const delta = regionTop < top ? regionTop - top : Math.max(0, regionBottom - bottom);
  if (!Number.isFinite(delta) || Math.abs(delta) < 1) return false;
  scrollDocumentBy(delta);
  return true;
}

/** History is a horizontal strip, not a document navigation request. */
export function revealHistoryStep(trail) {
  const current = trail?.querySelector("[aria-current=step]");
  if (!current || trail.clientWidth <= 0) return;
  const outer = trail.getBoundingClientRect(),
    inner = current.getBoundingClientRect();
  const left = outer.left + trail.clientLeft,
    right = left + trail.clientWidth;
  const delta = inner.left < left ? inner.left - left : Math.max(0, inner.right - right);
  if (Number.isFinite(delta) && delta) trail.scrollLeft += delta;
}
