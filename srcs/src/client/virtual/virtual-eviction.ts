import { ownsPointerWithin } from "../overlay/pointer-ownership";
import { readerSurfaceLockedTarget } from "../reader/reader-surface";
import { logicalSelectionOwned } from "../logical/state/logical-selection-owner";

/** Selection can span a virtual window without either endpoint being inside it. */
export function protectsVirtualWindow(root: HTMLElement, selection = getSelection()): boolean {
  if (
    ownsPointerWithin(root) ||
    root.contains(readerSurfaceLockedTarget()) ||
    root.contains(document.activeElement) ||
    root.contains(selection?.anchorNode ?? null) ||
    root.contains(selection?.focusNode ?? null)
  )
    return true;
  if (selection && !selection.isCollapsed && !logicalSelectionOwned(selection))
    for (let i = 0; i < selection.rangeCount; i++)
      if (selection.getRangeAt(i).intersectsNode(root)) return true;
  return false;
}

/** Retry only deferred mounted windows, never scan the document on a timer.
 * Observer notifications are edge-triggered: a rejected eviction must survive
 * until its pin expires or selection/focus protection is released. */
export function virtualEvictionQueue(options: {
  eligible(root: HTMLElement): boolean;
  pinnedUntil(root: HTMLElement): number;
  evict(roots: HTMLElement[]): void;
}) {
  const pending = new Set<HTMLElement>();
  let cancelFrame: (() => void) | null = null;
  let timer = 0,
    closed = false;
  const cancel = () => {
    cancelFrame?.();
    cancelFrame = null;
    clearTimeout(timer);
    timer = 0;
  };
  const flush = () => {
    cancel();
    if (closed) return;
    const now = performance.now(),
      selection = getSelection(),
      ready: HTMLElement[] = [];
    let next = Infinity;
    for (const root of pending) {
      if (!root.isConnected || !root.childNodes.length || !options.eligible(root)) {
        pending.delete(root);
        continue;
      }
      const until = options.pinnedUntil(root);
      if (until > now) next = Math.min(next, until);
      else if (!protectsVirtualWindow(root, selection)) {
        pending.delete(root);
        ready.push(root);
      }
    }
    if (ready.length) options.evict(ready);
    if (Number.isFinite(next)) timer = window.setTimeout(wake, Math.max(1, next - performance.now()));
  };
  const wake = () => {
    if (closed || !pending.size || cancelFrame) return;
    if (document.visibilityState === "hidden") {
      const id = window.setTimeout(flush, 32);
      cancelFrame = () => clearTimeout(id);
    } else {
      const id = requestAnimationFrame(flush);
      cancelFrame = () => cancelAnimationFrame(id);
    }
  };
  const dispose = () => {
    closed = true;
    cancel();
    pending.clear();
    removeEventListener("airi:pointer-ownership", wake);
    document.removeEventListener("selectionchange", wake);
    document.removeEventListener("focusout", wake);
    removeEventListener("airi:reader-surface-lock", wake);
    removeEventListener("pagehide", onPageHide);
    removeEventListener("pageshow", onPageShow);
  };
  // BFCache retains the same queue. Pause work without discarding its pending
  // windows, then recheck selection and pins when the reader actually resumes.
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) cancel();
    else dispose();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) wake();
  };
  addEventListener("airi:pointer-ownership", wake);
  document.addEventListener("selectionchange", wake);
  document.addEventListener("focusout", wake);
  addEventListener("airi:reader-surface-lock", wake);
  addEventListener("pagehide", onPageHide);
  addEventListener("pageshow", onPageShow);
  return {
    request(root: HTMLElement) {
      if (closed) return;
      pending.add(root);
      wake();
    },
    forget(root: HTMLElement) {
      pending.delete(root);
    },
    flush,
    dispose,
  };
}
