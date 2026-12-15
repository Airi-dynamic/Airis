import { viewportCaret } from "../util";
import { activeReadingSurface } from "../reader/reader-surface";
import { readerGeometry, readerLayoutChangesGeometry } from "./layout/reader-geometry";
import { intersectViewport } from "./layout/visible-viewport";
import { captureReadingPoint, resolveReadingPoint, type LogicalReadingPoint } from "./windows/reading-point";

/** Shared by font zoom and appearance switching; measures only the reading point. */
export interface ReadingAnchor {
  headingId?: string;
  point?: LogicalReadingPoint | null;
  fraction?: number;
  screenY: number;
  resolveY: () => number | null;
}
/** A logical anchor retains coordinates only. A long-lived control gesture
 * must not keep an old Text, Range or detached paragraph alive after eviction. */
const logicalReadingAnchor = (
  point: LogicalReadingPoint,
  fraction: number,
  screenY: number,
): ReadingAnchor => ({
  point,
  fraction,
  screenY,
  resolveY: () => {
    const next = resolveReadingPoint(point);
    if (!next) return null;
    const range = document.createRange();
    range.setStart(next.node, next.offset);
    range.setEnd(next.node, Math.min(next.node.length, next.offset + 1));
    const rect = range.getBoundingClientRect();
    return rect.height > 0 ? rect.top + rect.height * fraction : null;
  },
});

let retainedAnchor: { anchor: ReadingAnchor; release: () => void } | null = null;

/** A committed destination remains the reading point while background work
 * corrects geometry. Decorations may finish before that reading intent does. */
export function retainReadingAnchor(anchor: ReadingAnchor, signal?: AbortSignal): AbortSignal {
  signal?.throwIfAborted();
  retainedAnchor?.release();
  const lifetime = new AbortController();
  const release = () => {
    if (retainedAnchor?.anchor === anchor) retainedAnchor = null;
    lifetime.abort();
    signal?.removeEventListener("abort", release);
  };
  retainedAnchor = { anchor, release };
  signal?.addEventListener("abort", release, { once: true });
  releaseOnReadingInput(release, lifetime.signal);
  return lifetime.signal;
}

function releaseOnReadingInput(release: () => void, signal: AbortSignal) {
  for (const type of [
    "wheel",
    "touchstart",
    "pointerdown",
    "keydown",
    "pagehide",
    "hashchange",
    "popstate",
    "compiler:patch-committed",
  ])
    addEventListener(type, release, { capture: true, passive: true, signal });
  addEventListener(
    "airi:reader-navigation",
    (event) => {
      if ((event as CustomEvent).detail?.active) release();
    },
    { signal },
  );
}

export const retainedReadingAnchor = (): ReadingAnchor | null => retainedAnchor?.anchor ?? null;

export const readingPointAnchor = (point: LogicalReadingPoint, screenY: number): ReadingAnchor =>
  logicalReadingAnchor(point, 0, screenY);
const captureExactReadingAnchor = (
  contentWrap: HTMLElement,
  clientX: number,
  clientY: number,
): ReadingAnchor => {
  const article = contentWrap.querySelector<HTMLElement>(".content");
  const x = Math.min(innerWidth - 1, Math.max(0, clientX));
  let y = Math.min(innerHeight - 1, Math.max(0, clientY));
  // Sticky Context controls can cover the requested reading line. A toolbar
  // has no text owner to restore after a window replacement; sample the first
  // exposed line below it rather than silently falling back to a container.
  let hit: Element | null;
  for (;;) {
    hit = document.elementFromPoint(x, y);
    const control = hit?.closest("button,.ctx-toolbar,.reader-block-toggle,[data-search-ignore]");
    if (!control || !article?.contains(control)) break;
    const next = Math.min(innerHeight - 1, control.getBoundingClientRect().bottom + 1);
    if (next <= y) break;
    y = next;
  }
  const caret = viewportCaret(x, y);
  const node = caret?.node;
  const offset = caret?.offset ?? 0;
  if (
    article &&
    node &&
    article.contains(node) &&
    !node.parentElement?.closest("button,.ctx-toolbar,.reader-block-toggle,[data-search-ignore]")
  ) {
    const range = document.createRange();
    const textLen = node.nodeType === Node.TEXT_NODE ? (node.nodeValue?.length ?? 0) : 0;
    try {
      if (textLen) {
        const start = Math.min(Math.max(0, offset), textLen - 1);
        range.setStart(node, start);
        range.setEnd(node, start + 1);
      } else {
        range.setStart(node, Math.max(0, offset));
        range.collapse(true);
      }
      const before = range.getBoundingClientRect();
      // A caret in an SVG/canvas gap may be an element boundary with an empty
      // range at (0, 0). It has no reading position: use the hit element below.
      if (before.height > 0 && before.bottom >= y && before.top < innerHeight) {
        const frac = Math.min(1, Math.max(0, (y - before.top) / before.height));
        const point = textLen ? captureReadingPoint(node as Text, range.startOffset) : null;
        if (point) return logicalReadingAnchor(point, frac, before.top + before.height * frac);
        const attachedStart = range.startOffset,
          attachedEnd = range.endOffset;
        return {
          point,
          fraction: frac,
          screenY: before.top + before.height * frac,
          resolveY: () => {
            if (
              !node.isConnected ||
              range.startContainer !== node ||
              range.endContainer !== node ||
              range.startOffset !== attachedStart ||
              range.endOffset !== attachedEnd
            )
              return null;
            const r = range.getBoundingClientRect();
            return r.height > 0 ? r.top + r.height * frac : null;
          },
        };
      }
    } catch {
      /* 某些浏览器不允许在替换元素上放 caret，回退到元素锚点 */
    }
  }

  // A logical window's structural boxes change when gaps and the physical
  // band are rebased. Their fractional height is not a reading address. The
  // reader transaction owns the logical row when no real text point is hit.
  if (article?.hasAttribute("data-logical-window")) return { screenY: y, resolveY: () => null };

  let el = hit;
  if (!article || !el || !article.contains(el)) {
    const centerY = Math.min(innerHeight - 1, Math.max(0, innerHeight * 0.5));
    el = document.elementFromPoint(innerWidth * 0.5, centerY);
    if (!article || !el || !article.contains(el)) el = article;
  }
  let before = el?.getBoundingClientRect();
  // SVG strokes can be hit even when their geometric box has zero height.
  // Anchor their enclosing surface rather than inventing a vertical position.
  while (el && !(before && before.height > 0)) {
    el = el === article ? null : el.parentElement;
    before = el?.getBoundingClientRect();
  }
  const frac = before && before.height > 0 ? Math.min(1, Math.max(0, (y - before.top) / before.height)) : 0;
  return {
    screenY: before && before.height > 0 ? before.top + before.height * frac : y,
    resolveY: () => {
      if (!el?.isConnected) return null;
      const r = el.getBoundingClientRect();
      return r.height > 0 ? r.top + r.height * frac : null;
    },
  };
};

export function captureReadingAnchor(
  contentWrap: HTMLElement,
  clientX: number,
  clientY: number,
): ReadingAnchor {
  const exact = captureExactReadingAnchor(contentWrap, clientX, clientY);
  const article = contentWrap.querySelector<HTMLElement>(".content[data-logical-window]");
  if (exact.point || !article) return exact;
  const toolbar = document
      .elementFromPoint(clientX, clientY)
      ?.closest<HTMLElement>(".ctx-toolbar,.reader-block-toggle"),
    y = toolbar ? Math.max(clientY, toolbar.getBoundingClientRect().bottom + 14) : clientY,
    line = Number.parseFloat(getComputedStyle(article).lineHeight) || 24,
    articleBox = article.getBoundingClientRect(),
    listLines = article.querySelectorAll<HTMLElement>(
      '[data-native-structure="list"] .reader-list-line,[data-native-structure="list"] p,li[data-native-list-atomic]',
    );
  // A paragraph margin or a sticky control has no text address. Two nearby
  // lines supply an authored point without retaining a structural box ratio.
  for (const next of [y, y + line, y - line]) {
    if (next < 0 || next >= innerHeight) continue;
    const candidate = next === clientY ? exact : captureExactReadingAnchor(contentWrap, clientX, next);
    if (candidate.point) return candidate;
    // A horizontally scrolled native list can have a short text line well to
    // the left of the reading column's center. Its empty right side is not a
    // logical point. Use a visible glyph line at the same vertical position;
    // native caret handling still supplies its exact Unicode text offset.
    for (const row of listLines) {
      const box = row.getBoundingClientRect(),
        left = Math.max(0, articleBox.left, box.left),
        right = Math.min(innerWidth, articleBox.right, box.right);
      if (!(right > left && box.top <= next && box.bottom >= next)) continue;
      const text = captureExactReadingAnchor(contentWrap, left + Math.min(8, (right - left) / 2), next);
      if (text.point) return text;
    }
    const head = document.elementFromPoint(clientX, next)?.closest(".section-head"),
      title =
        head?.querySelector<HTMLElement>(".section-topic") ??
        head?.querySelector<HTMLElement>("h1,h2,h3,h4,h5,h6");
    if (title) {
      const box = title.getBoundingClientRect();
      // A short grid heading may end well before the content center. Ask for
      // its first text line, rather than a caret in the empty grid cell.
      const text = captureExactReadingAnchor(
        contentWrap,
        box.left + Math.min(8, box.width / 2),
        box.top + Math.min(line / 2, box.height / 2),
      );
      if (text.point) return text;
    }
  }
  return exact;
}

export const restoreReadingAnchor = (anchor: ReadingAnchor) => {
  const nextY = anchor.resolveY(); // 读取布局，确保字号变更已经完成 reflow
  if (nextY === null || !Number.isFinite(nextY)) return;
  const delta = nextY - anchor.screenY;
  if (Math.abs(delta) < 0.25) return;
  // Override smooth for this operation only. Rewriting the root's inline style
  // before/after scrolling invalidates styles again after the layout flush above.
  // This delta was measured on an already mounted word in the current native
  // band. Compensate it before paint. Requesting a new logical destination
  // would prepare another window and leave the resized text displaced until
  // that asynchronous preparation commits.
  scrollBy({ top: delta, behavior: "instant" });
};

/** Native windows retain this logical point until their new geometry commits;
 * resident views still receive the immediate physical anchor correction. */
export function changeReadingPresentation(anchor: ReadingAnchor, change: () => void): void {
  dispatchEvent(new CustomEvent("airi:presentation-start", { detail: { anchor } }));
  try {
    change();
    restoreReadingAnchor(anchor);
  } finally {
    dispatchEvent(new Event("airi:presentation-commit"));
  }
}

/** CSS can reflow before resize is delivered. Keep the first exposed reading
 * line from the previous width, then place it below the new toolbar. */
export function trackViewportReadingAnchor(contentWrap: HTMLElement): () => ReadingAnchor | null {
  const article = contentWrap.querySelector<HTMLElement>(".content");
  // A resident page can grow again after the synchronous width change:
  // WebKit replaces intrinsic sizes as newly exposed shards finish layout.
  // Keep the same reading point through these commits. Logical windows
  // already restore their own addresses during the presentation transaction.
  if (article && !article.hasAttribute("data-logical-window")) {
    let reflow: AbortController | undefined;
    addEventListener("airi:presentation-start", (event) => {
      reflow?.abort();
      const anchor = (event as CustomEvent<{ anchor?: ReadingAnchor }>).detail?.anchor;
      if (!anchor || activeReadingSurface() !== "document") return;
      const lifetime = new AbortController();
      reflow = lifetime;
      const release = () => lifetime.abort();
      let frame = 0;
      const observer = new ResizeObserver(() => {
        // Scrolling may uncover more intrinsic boxes. Finish this resize
        // delivery before asking the browser to lay them out.
        if (frame || lifetime.signal.aborted) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (article.isConnected && activeReadingSurface() === "document") restoreReadingAnchor(anchor);
        });
      });
      lifetime.signal.addEventListener(
        "abort",
        () => {
          observer.disconnect();
          cancelAnimationFrame(frame);
        },
        { once: true },
      );
      releaseOnReadingInput(release, lifetime.signal);
      addEventListener("airi:reader-surface", release, { signal: lifetime.signal });
      addEventListener("airi:reader-resident-document", release, { signal: lifetime.signal });
      observer.observe(article);
    });
  }
  let sample: { anchor: ReadingAnchor; top: number; scroll: number; width: number } | null = null;
  let width = innerWidth;
  let lastScroll = scrollY;
  let scrollFrame = 0;
  let timer = 0;
  let measured = 0;
  let interactive = document.documentElement.classList.contains("boot-ready");
  const measure = () => {
    if (innerWidth !== width || activeReadingSurface() !== "document") return;
    const { left, right, top, bottom } = intersectViewport(readerGeometry().content);
    if (!(right > left && bottom > top)) return;
    const x = (left + right) / 2;
    const y = Math.min(top + 24, bottom - 1);
    if (!article?.contains(document.elementFromPoint(x, y))) return;
    let anchor = captureReadingAnchor(contentWrap, x, y);
    // A seam between paragraphs can hit an enclosing section. Prefer the
    // nearby authored line to a fraction of that section's changing height.
    if (!anchor.point && y + 24 < bottom && article.contains(document.elementFromPoint(x, y + 24))) {
      const next = captureReadingAnchor(contentWrap, x, y + 24);
      if (next.point) anchor = next;
    }
    lastScroll = scrollY;
    sample = { anchor, top, scroll: lastScroll, width };
    measured = performance.now();
  };
  const schedule = () => {
    if (!interactive || timer || activeReadingSurface() !== "document") return;
    timer = window.setTimeout(
      () => {
        timer = 0;
        measure();
      },
      Math.max(0, 120 - (performance.now() - measured)),
    );
  };
  if (interactive) requestAnimationFrame(measure);
  else
    addEventListener(
      "airi:reader-ready",
      () => {
        interactive = true;
        schedule();
      },
      { once: true },
    );
  addEventListener(
    "scroll",
    () => {
      if (sample && !scrollFrame)
        scrollFrame = requestAnimationFrame(() => {
          scrollFrame = 0;
          // A resize or its scroll correction can arrive before this read.
          // That delta belongs to the new width, not to the retained line.
          if (innerWidth === sample?.width) lastScroll = scrollY;
        });
      schedule();
    },
    { passive: true },
  );
  addEventListener("airi:reader-layout", (event) => {
    if (readerLayoutChangesGeometry(event)) schedule();
  });
  addEventListener("airi:reader-surface", () => {
    if (activeReadingSurface() !== "document") sample = null;
    else {
      width = innerWidth;
      schedule();
    }
  });
  return () => {
    width = innerWidth;
    if (scrollFrame && width === sample?.width) lastScroll = scrollY;
    schedule();
    if (!sample) return null;
    const { anchor, top, scroll } = sample;
    const offset = Math.max(0, anchor.screenY - top - (lastScroll - scroll));
    return {
      ...anchor,
      get screenY() {
        const { top, bottom } = intersectViewport(readerGeometry().content);
        return top + Math.min(offset, Math.max(0, bottom - top - 1));
      },
    };
  };
}

/** Keep a committed reading point while an offscreen destination prepares.
 * Release immediately before placement; abort relinquishes it to user input. */
export function reserveReadingAnchor(
  contentWrap: HTMLElement,
  clientX: number,
  clientY: number,
  signal: AbortSignal,
) {
  const anchor = captureReadingAnchor(contentWrap, clientX, clientY),
    lifetime = new AbortController();
  let released = false;
  const restore = () => {
    if (!released && !signal.aborted) restoreReadingAnchor(anchor);
  };
  const size = new ResizeObserver(restore);
  const release = () => {
    if (released) return;
    restore();
    released = true;
    size.disconnect();
    lifetime.abort();
    signal.removeEventListener("abort", release);
  };
  if (signal.aborted) release();
  else {
    signal.addEventListener("abort", release, { once: true });
    size.observe(contentWrap);
    contentWrap.addEventListener("airi:content-materialized", restore, { signal: lifetime.signal });
    addEventListener("airi:reader-layout", restore, { signal: lifetime.signal });
  }
  return { restore, release };
}
