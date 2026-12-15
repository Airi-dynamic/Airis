import { readerGeometry, readerContentViewport, type ReaderRect } from "../reading/layout/reader-geometry";
import { intersectViewport, visibleViewportBounds } from "../reading/layout/visible-viewport";

/** CV belongs to the reading camera, not the transient uncovered text area.
 * A small preview must not move the camera's four corners or cut a full-height
 * strip out of a pinned target. Persistent sidebars and the map still bound it. */
export function cvContentViewport(viewport?: ReaderRect): ReaderRect {
  // Search temporarily reveals the text behind the translucent right workspace.
  // Its frame must share that visible camera while pointer ownership stays put.
  if (document.getElementById("app")?.classList.contains("search-match-peek"))
    return intersectViewport(readerGeometry().workspace, viewport);
  // 源码视图下主内容区就是源码工作区本身：它铺到视口右缘（只留 6px），
  // 不再为正文地图让位。四角要落在它的真实边角上，而不是正文留下的旧矩形。
  if (document.documentElement.dataset.readerMain === "source") {
    const shell = document.querySelector<HTMLElement>(".airi-source-reader");
    if (shell?.isConnected) {
      const rect = shell.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return intersectViewport(rect, viewport);
    }
  }
  return intersectViewport(readerContentViewport(), viewport);
}

export function cvElementViewport(element: HTMLElement, viewport?: ReaderRect): ReaderRect {
  const rect = element.getBoundingClientRect();
  return intersectViewport(
    {
      left: rect.left,
      right: rect.right,
      top: Math.max(readerGeometry().top, rect.top),
      bottom: rect.bottom,
    },
    viewport,
  );
}

export function cvFigureScrollport(element: Element | null): HTMLElement | null {
  return element?.closest<HTMLElement>(".dg-viewport,.af-scroll,.ch-viewport") ?? null;
}

function clipToScrollport(bounds: ReaderRect, element: HTMLElement, clipsX: boolean, clipsY: boolean) {
  const rect = element.getBoundingClientRect();
  const sx = element.offsetWidth ? rect.width / element.offsetWidth : 1;
  const sy = element.offsetHeight ? rect.height / element.offsetHeight : 1;
  const left = rect.left + element.clientLeft * sx;
  const top = rect.top + element.clientTop * sy;
  return {
    left: clipsX ? Math.max(bounds.left, left) : bounds.left,
    right: clipsX ? Math.min(bounds.right, left + element.clientWidth * sx) : bounds.right,
    top: clipsY ? Math.max(bounds.top, top) : bounds.top,
    bottom: clipsY ? Math.min(bounds.bottom, top + element.clientHeight * sy) : bounds.bottom,
  };
}

export function cvFigureViewport(scrollport: HTMLElement, viewport?: ReaderRect): ReaderRect {
  return clipToScrollport(cvTargetViewport(scrollport, true, viewport), scrollport, true, true);
}

/** Frame, captions and search share region ownership. Only the frame is clipped
 * by inner scrollports; captions may use the rest of their owning region. A
 * top-layer popover escapes its former ancestors' overflow and layout bounds. */
export function cvTargetViewport(element: Element, clipAncestors = true, viewport?: ReaderRect): ReaderRect {
  const pane = element.closest<HTMLElement>("#pane-left,#pane-right");
  let bounds = element.closest(".topbar,.tb-restore,:popover-open")
    ? (viewport ?? visibleViewportBounds())
    : pane
      ? cvElementViewport(pane, viewport)
      : element.closest(".airi-source-reader")
        ? intersectViewport(readerGeometry().workspace, viewport)
        : element.closest("#content-wrap")
          ? cvContentViewport(viewport)
          : (viewport ?? visibleViewportBounds());
  if (!clipAncestors) return bounds;
  for (
    let parent = element.matches(":popover-open") ? null : element.parentElement;
    parent && parent !== document.body;
    parent = parent.parentElement
  ) {
    const style = getComputedStyle(parent);
    const clipsX = /^(auto|scroll|hidden|clip)$/.test(style.overflowX);
    const clipsY = /^(auto|scroll|hidden|clip)$/.test(style.overflowY);
    if (clipsX || clipsY) bounds = clipToScrollport(bounds, parent, clipsX, clipsY);
    if (parent.matches(":popover-open")) break;
  }
  return bounds;
}
