import type { ReaderRect } from "./reader-geometry";

/** Visible bounds in the same CSS pixels as getBoundingClientRect(). */
export function visibleViewportBounds(): ReaderRect {
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  return {
    left,
    top,
    right: left + (viewport?.width ?? innerWidth),
    bottom: top + (viewport?.height ?? innerHeight),
  };
}

/** Fixed tracks follow a keyboard or browser chrome. A native pinch pans
 * across those tracks without resizing them or changing their scroll range. */
export function fixedViewportBounds(): ReaderRect {
  if (window.visualViewport && window.visualViewport.scale <= 1.01) return visibleViewportBounds();
  return { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
}

/** A native keyboard can clip the layout viewport at normal page scale. */
export function obscuredViewportBottom(): number {
  const obscured = innerHeight - fixedViewportBounds().bottom;
  return obscured > 1 ? obscured : 0;
}

export function intersectViewport(rect: ReaderRect, viewport = visibleViewportBounds()): ReaderRect {
  return {
    left: Math.max(rect.left, viewport.left),
    top: Math.max(rect.top, viewport.top),
    right: Math.min(rect.right, viewport.right),
    bottom: Math.min(rect.bottom, viewport.bottom),
  };
}
