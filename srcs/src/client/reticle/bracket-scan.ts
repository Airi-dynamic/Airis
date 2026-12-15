import { createBracketPlot } from "./bracket-plot";
import { matchedPairs, sameLine, scopeReader } from "./bracket-pairs";
import { add, mountBracketHeader } from "./bracket-header";
import { excerptChrome, excerptEditorControl, excerptOverlay } from "../code/excerpt-interaction";
import { restoreReadingAnchor } from "../reading/reading-anchor";

// A completed traversal grants a short, non-sliding window for revisits.
// Recycled excerpts and other blocks start with their own traversal.
const replayTtlMs = 90_000;
const revisitIntroMs = 350;
const replayUntil = new WeakMap<HTMLElement, number>();

type Point = { x: number; y: number };
export interface LineTracking {
  enabled(): boolean;
  touch(): boolean;
  pointer(): Point | undefined;
}

export function startBracketScan(
  pre: HTMLElement,
  signal: AbortSignal,
  motion: MediaQueryList,
  progress: (value: number) => void,
  tracking: LineTracking,
  tap?: Point,
) {
  if (!pre.getClientRects().length) return;
  const header = pre
    .closest("details.reader-block[open]")
    ?.querySelector<HTMLElement>(":scope > summary.reader-block-toggle");
  const shell = header?.closest<HTMLElement>(".reader-block-shell");
  if (!header || !shell) return;
  const excerpt = matchedPairs(pre);
  const { pairs } = excerpt;
  if (!excerpt.lines.length || !excerpt.hasBrackets || (!pairs.length && !tracking.enabled())) return;
  const reader = scopeReader(pairs);
  const sourceTop = tap && pre.getBoundingClientRect().top;
  const strip = mountBracketHeader(header, pairs, reader.tokens, excerpt.lineNumbers, signal, motion, !!tap);
  if (tap && sourceTop !== undefined) {
    // Keep the selected line under the finger unless the sticky controls
    // need that space. Never reset the scroll position during a later drag.
    const stickyBottom = parseFloat(getComputedStyle(strip.slot).top) + strip.slot.offsetHeight;
    if (sourceTop + tap.y > stickyBottom) {
      restoreReadingAnchor({ screenY: sourceTop, resolveY: () => pre.getBoundingClientRect().top });
    }
  }
  // Source marks share the document's native scroll transform. Only the
  // link to the sticky title changes length when it reaches the toolbar.
  const svg = add(shell, "svg", {
    class: "rt-pairs rt-pair-overlay",
    "aria-hidden": "true",
    "data-search-ignore": "",
  });
  const needsTraversal = performance.now() >= (replayUntil.get(pre) ?? 0);
  let protectedScan = true;
  let deferred: { index: number; x: number; y: number; row?: number; follow: boolean } | undefined;
  const { duration } = reader;
  let frame = 0;
  let startedAt: number | undefined;
  let sweep: number | undefined = -1;
  let automatic = true;
  let focused = -1;
  let activeRow: number | undefined;
  let plot: ReturnType<typeof createBracketPlot>;
  const layout = () => {
    if (signal.aborted || !pre.isConnected) return;
    plot = createBracketPlot(strip, pre, svg, excerpt);
    plot.paint(focused, sweep, activeRow);
  };
  const present = (index: number, order?: number, x?: number, y?: number, row?: number) => {
    const unchanged = index === focused && order === sweep;
    if (unchanged && activeRow === row) return;
    sweep = order;
    focused = index;
    activeRow = row;
    plot.paint(index, sweep, row);
    if (!unchanged && index >= 0 && !motion.matches && (row === undefined || x !== undefined)) {
      const pair = pairs[index];
      if (order === undefined || (pair.close.order === order && !sameLine(pair))) plot.highlight(index, x, y);
    }
  };
  const followPointer = () => {
    const pointer = tracking.enabled() && tracking.pointer();
    if (!pointer || pointer.y < strip.slot.getBoundingClientRect().bottom) return;
    const origin = svg.getBoundingClientRect();
    const hit = plot.locate(pointer.x - origin.left, pointer.y - origin.top, true, true);
    if (hit) present(hit.index, undefined, undefined, undefined, hit.row);
  };
  function scan(now: number) {
    // Start with the first visible frame. The reader processes every token
    // between frames without stretching the scan on slower displays.
    startedAt ??= now;
    const elapsed = motion.matches ? duration : Math.min(duration, now - startedAt);
    const cursor = reader.advance(elapsed);
    if (elapsed < duration) present(cursor.index, cursor.order);
    else present(-1);
    progress(elapsed / duration);
    automatic = elapsed < duration;
    protectedScan = automatic && (needsTraversal || elapsed < revisitIntroMs);
    if (automatic && (protectedScan || !deferred)) {
      frame = requestAnimationFrame(scan);
      return;
    }
    if (!automatic && needsTraversal && !motion.matches) replayUntil.set(pre!, now + replayTtlMs);
    takeOver();
    if (deferred && !deferred.follow)
      present(deferred.index, undefined, deferred.x, deferred.y, deferred.row);
    else followPointer();
    deferred = undefined;
  }
  function takeOver() {
    if (!automatic) return;
    automatic = false;
    cancelAnimationFrame(frame);
    reader.advance(duration);
    progress(1);
  }
  progress(0);
  layout();
  // Resolve the initiating tap against the source, before the expanding
  // toolbar moves it. Present that row only once the first scan completes.
  if (tap) {
    const origin = svg.getBoundingClientRect();
    const source = pre.getBoundingClientRect();
    const x = source.left - origin.left + tap.x;
    const y = source.top - origin.top + tap.y;
    const hit = plot!.locate(x, y, false, tracking.enabled());
    if (hit) deferred = { ...hit, x, y, follow: false };
  }
  frame = requestAnimationFrame(scan);
  const observer = new ResizeObserver(layout);
  observer.observe(header);
  observer.observe(strip.slot);
  observer.observe(shell);
  observer.observe(pre);
  let dwell = 0;
  let pendingIndex = -1;
  let pendingRow: number | undefined;
  let release = 0;
  const cancelPending = () => {
    clearTimeout(dwell);
    dwell = 0;
    clearTimeout(release);
    release = 0;
  };
  const reset = () => {
    cancelPending();
    deferred = undefined;
    if (protectedScan) return;
    takeOver();
    present(-1);
  };
  const scrollLeft = () => Number(pre.dataset.codeScrollLeft ?? pre.scrollLeft);
  let lastLeft = scrollLeft();
  const onScroll = () => {
    const left = scrollLeft();
    const moved = left !== lastLeft;
    lastLeft = left;
    layout();
    if (moved && !automatic) followPointer();
  };
  addEventListener(
    "scroll",
    () => {
      plot.scroll();
      if (!automatic && activeRow !== undefined) followPointer();
      plot.paint(focused, sweep, activeRow);
    },
    { signal, passive: true },
  );
  pre.addEventListener("scroll", onScroll, { signal });
  addEventListener(
    "airi:presentation-commit",
    (event) => {
      if ((event as CustomEvent).detail?.root === pre) onScroll();
    },
    { signal },
  );
  // Monaco and the static projection are siblings on one reading surface.
  const surface = header.parentElement!;
  const select = (index: number, x: number, y: number, row?: number) => {
    takeOver();
    present(index, undefined, x, y, row);
  };
  const focus = (event: MouseEvent) => {
    if (signal.aborted || !(event.target instanceof Node) || !surface.contains(event.target)) return false;
    const hover = event.type === "pointermove";
    // WebKit can send compatibility mouse movements at the last tap when a
    // scroll or a rotation changes the native hit. Only real hover may take over.
    if (hover && (tracking.touch() || (event as PointerEvent).pointerType === "touch")) return false;
    if (hover && event.buttons) {
      reset();
      return false;
    }
    const origin = svg.getBoundingClientRect();
    const x = event.clientX - origin.left;
    const y = event.clientY - origin.top;
    const onStrip = strip.slot.contains(event.target);
    if (
      event.target instanceof Element &&
      !onStrip &&
      (excerptChrome(event.target, pre) || excerptEditorControl(event.target, pre))
    ) {
      cancelPending();
      return false;
    }
    const hit = onStrip
      ? { index: strip.locate(event), row: undefined }
      : plot.locate(x, y, hover, tracking.enabled() && (!hover || !!tracking.pointer()));
    const { index, row } = hit ?? { index: -1, row: undefined };
    if (protectedScan) {
      // Do not cut the first traversal short. Resolve passive line hovers
      // from the live pointer at completion, even if the user has scrolled.
      deferred = hit ? { index, x, y, row, follow: hover && row !== undefined } : undefined;
      return (
        onStrip ||
        !!hit ||
        (event.type === "pointerdown" && !!pre.closest(".airi-code-frame")?.contains(event.target))
      );
    }
    if (hover && dwell && pendingIndex === index && pendingRow === row) return true;
    clearTimeout(dwell);
    dwell = 0;
    if (hover && index < 0 && row === undefined) {
      // Moving through blank space must not continually postpone the release.
      if (!automatic && (focused >= 0 || activeRow !== undefined) && !release)
        release = window.setTimeout(reset, 110);
      return false;
    }
    clearTimeout(release);
    release = 0;
    if (!hover) select(index, x, y, row);
    else if (automatic || index !== focused || row !== activeRow) {
      pendingIndex = index;
      pendingRow = row;
      dwell = window.setTimeout(
        () => {
          dwell = 0;
          select(index, x, y, row);
        },
        automatic || row === undefined ? 160 : 55,
      );
    }
    // A click in the empty part of the editor dismisses the highlight without
    // spawning a second CV frame. Preserve native selection and touch unlock.
    return (
      onStrip ||
      index >= 0 ||
      row !== undefined ||
      (event.type === "pointerdown" && !!pre.closest(".airi-code-frame")?.contains(event.target))
    );
  };
  surface.addEventListener("pointermove", focus, { signal, capture: true });
  surface.addEventListener(
    "pointerleave",
    (event) => {
      if (tracking.touch() || event.pointerType === "touch") return;
      const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
      if (excerptOverlay(next, pre) || excerptChrome(next, pre)) {
        cancelPending();
        if (deferred) deferred.follow = false;
        return;
      }
      reset();
    },
    { signal },
  );
  // Monaco can consume a tap without emitting a click. A native scroll
  // cancels the pointer instead of completing this gesture.
  surface.addEventListener(
    "pointerup",
    (event) => {
      if (event.isPrimary && event.pointerType === "touch") focus(event);
    },
    { signal, capture: true },
  );
  signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      clearTimeout(dwell);
      clearTimeout(release);
      cancelAnimationFrame(frame);
      svg.remove();
    },
    { once: true },
  );
  return { focus };
}
