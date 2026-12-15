import { setSearchNavigationPending } from "./navigation-state";
import { cvOverlay } from "../../overlay/cv-overlay";
import { readerGeometry, readerLayoutChangesGeometry } from "../../reading/layout/reader-geometry";
import { activateReadingSurface } from "../../reader/reader-surface";
import { cvContentViewport, cvTargetViewport } from "../../overlay/cv-viewport";
import { visibleViewportBounds } from "../../reading/layout/visible-viewport";
/** One cancellable owner of search scrolling and transient CV geometry. */
import { rememberSearchRange, restoreSearchRange } from "../engine/stable-range";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { createSearchAnnotation } from "../../reticle/reticle-annotation";
import { searchFrame, sightOffset, cornerArrowPath, corners } from "../../reticle/reticle-geometry";
import { createRectMotion } from "../../reticle/reticle-motion";
import { revealAncestors, warmReadingViewport } from "../../reading/windows/section-folds";
import { reserveReadingAnchor, retainReadingAnchor, readingPointAnchor } from "../../reading/reading-anchor";
import { captureReadingPoint, retainReadingPoints } from "../../reading/windows/reading-point";
import { holdFigureTarget } from "../../figures/figure-target";
import { activateDeferredVisualLayouts } from "../../reading/layout/deferred-layout";
import {
  rememberReadingInlineViewport,
  reserveReadingInlineTail,
  releaseReadingInlineTail,
} from "../../reading/windows/reading-inline-viewport";
import { figureScrollRange, scrollFigureTo } from "../../figures/figure-scroll";
import {
  scrollDocumentTo,
  scrollDocumentBy,
  documentScrollPosition,
  documentPositionFromWindow,
} from "../../reading/document-scroll";
const cfg = PUBLIC_CONFIG.appearance.cv.search;
const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
/* 跳转只演最后这么多屏。
   全程动画在长文档里是双重代价：12 号文档高 160 万像素，一次跨半篇的跳转会沿路把
   几十个分片物化一遍（正是浏览期卡顿的来源），而那些一闪而过的内容读者根本读不到。
   于是远距离先瞬时落到目标同侧 3 屏处，再动画走完这一段 —— 方向和「滚了很远」的
   体感都在，代价与读者自己滚 3 屏相同。 */
const APPROACH_VIEWPORTS = 3;
/**
 * 动画滚动到 to。纯表现层：无论是否动画、是否被打断，结束时滚动位置一律等于 to，
 * 因为后续的稳定化循环与浮层跟踪都以「已居中」为前提。
 */
const animateScroll = async (from: number, to: number, alive: () => boolean): Promise<void> => {
  const duration = PUBLIC_CONFIG.reader.search.scrollAnimationMs;
  const settle = () => scrollDocumentTo(to);
  if (!duration || Math.abs(to - from) < 8 || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    settle();
    return;
  }
  const limit = innerHeight * APPROACH_VIEWPORTS;
  const start = Math.abs(to - from) > limit ? to + (from > to ? limit : -limit) : from;
  const span = to - start;
  scrollDocumentTo(start);
  let aborted = false;
  const abort = () => {
    aborted = true;
  };
  // 读者自己动手就立刻让位：继续硬滚会和他的手抢方向。
  const events = ["wheel", "touchstart", "keydown", "mousedown"] as const;
  for (const event of events) addEventListener(event, abort, { passive: true, capture: true });
  try {
    const began = await frame();
    for (;;) {
      if (!alive()) return;
      if (aborted) {
        settle();
        return;
      }
      const t = Math.min(1, (performance.now() - began) / duration);
      // 三次缓出：起步快、抵达慢，读者对「要停在哪」有预期，落点不显得突然。
      scrollDocumentTo(start + span * (1 - (1 - t) ** 3));
      if (t >= 1) return;
      await frame();
    }
  } finally {
    for (const event of events) removeEventListener(event, abort, { capture: true });
  }
};
async function visibleViewport(): Promise<{ top: number; bottom: number }> {
  if (window === window.top) return visibleViewportBounds();
  // IntersectionObserver clips through iframe ancestors, including cross-origin
  // ones, without reading or controlling the embedding page's DOM.
  return new Promise((resolve) => {
    const probe = document.createElement("div");
    Object.assign(probe.style, { position: "fixed", inset: "0", pointerEvents: "none", opacity: "0" });
    document.body.append(probe);
    let timer = 0;
    const finish = (rect?: DOMRectReadOnly) => {
      observer.disconnect();
      probe.remove();
      clearTimeout(timer);
      resolve(
        rect && rect.height > 0 ? { top: rect.top, bottom: rect.bottom } : { top: 0, bottom: innerHeight },
      );
    };
    const observer = new IntersectionObserver((entries) => finish(entries[0]?.intersectionRect));
    observer.observe(probe);
    timer = window.setTimeout(() => finish(), PUBLIC_CONFIG.reader.search.viewportProbeMs);
  });
}
let serial = 0,
  cleanup: (() => void) | null = null,
  focusPreparation: AbortController | null = null,
  readingIntent: AbortController | null = null;
export function cancelSearchFocus() {
  serial++;
  readingIntent?.abort();
  readingIntent = null;
  focusPreparation?.abort();
  focusPreparation = null;
  cleanup?.();
  cleanup = null;
  setSearchNavigationPending(false);
}
export async function focusSearchRange(range: Range, positioned = false): Promise<void> {
  activateReadingSurface("document", "navigation");
  rememberSearchRange(range);
  if (!restoreSearchRange(range)) throw new Error("目标文字已更新，请重试定位");
  if (range.startContainer.parentElement?.closest("[data-search-overlay]")) {
    cancelSearchFocus();
    range.startContainer.parentElement.scrollIntoView({
      block: "nearest",
      inline: "nearest",
      behavior: "instant",
    });
    return;
  }
  const began = performance.now();
  // 读者出发时的位置。要在任何 scrollIntoView 之前取，动画回放的是「他从哪来」。
  const departure = documentScrollPosition();
  const previousBox =
    document.querySelector<HTMLElement>(".search-reticle") ?? document.getElementById("reticle");
  const previousRect = previousBox?.getBoundingClientRect();
  const origin = previousRect && previousRect.width > 0 && previousRect.height > 0 ? previousRect : null;
  cancelSearchFocus();
  const revision = serial;
  const target = range.startContainer.parentElement;
  if (!target) return;
  const logicalWindow = !!target.closest("article[data-logical-window]");
  const preparation = new AbortController(),
    contentWrap = document.getElementById("content-wrap"),
    geometry = readerGeometry(),
    reservation = contentWrap
      ? reserveReadingAnchor(
          contentWrap,
          (geometry.content.left + geometry.content.right) / 2,
          innerHeight / 2,
          preparation.signal,
        )
      : null;
  focusPreparation = preparation;
  retainReadingPoints(
    [
      range.startContainer instanceof Text
        ? captureReadingPoint(range.startContainer, range.startOffset)
        : null,
      range.endContainer instanceof Text ? captureReadingPoint(range.endContainer, range.endOffset) : null,
    ].filter((point) => point !== null),
    preparation.signal,
  );
  dispatchEvent(new CustomEvent("airi:search-state", { detail: { active: true } }));
  const inputEvents = ["wheel", "touchstart", "pointerdown", "keydown", "compiler:patch-committed"] as const;
  const relinquish = () => cancelSearchFocus();
  const releaseInput = () => {
    for (const type of inputEvents) removeEventListener(type, relinquish, { capture: true });
  };
  for (const type of inputEvents) addEventListener(type, relinquish, { passive: true, capture: true });
  cleanup = () => {
    preparation.abort();
    releaseInput();
    dispatchEvent(new CustomEvent("airi:search-state", { detail: { active: false } }));
  };
  const warm = async () => {
    try {
      await warmReadingViewport(target, preparation.signal);
      return revision === serial;
    } catch (error) {
      if (preparation.signal.aborted) return false;
      reservation?.release();
      cancelSearchFocus();
      throw error;
    }
  };
  setSearchNavigationPending(true);
  // Destination preparation has finished by this point. Its signal can now
  // release a paged figure endpoint; keep the mounted word for this focus
  // operation before yielding to another member-window commit.
  await holdFigureTarget(target, preparation.signal);
  if (revision !== serial) return;
  // Commit the current-match counter/highlight before expanding or measuring
  // a distant source block. A rAF callback alone precedes paint; its queued
  // task yields the rendering opportunity before the expensive local layout.
  await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  if (revision !== serial) return;
  performance.clearMeasures("airi-search:navigation-feedback");
  performance.measure("airi-search:navigation-feedback", { start: began });
  revealAncestors(target);
  const figureViewport = target.closest<HTMLElement>(".dg-viewport,.af-scroll");
  if (!positioned && figureViewport) {
    reservation?.release();
    // Reveal the outer viewport before asking an offscreen compatibility
    // diagram to lay out. Scrolling the raw word here would clamp its logical
    // camera to the finite native band.
    figureViewport.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }
  if (!(await warm())) return;
  reservation?.release();
  // A private logical range supplied its final placement already. A figure
  // likewise owns its logical camera rather than the finite physical band;
  // center the actual text range through that owner below.
  if (!positioned && !figureViewport)
    target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" as ScrollBehavior });

  const deferred = target.closest<HTMLElement>("[data-visual-layout-deferred],[data-visual-layout-pending]");
  if (deferred) {
    await activateDeferredVisualLayouts(deferred);
    if (revision !== serial) return;
  }
  const start = performance.now();
  // Wait for the actual layout commit, not merely observer queue removal.
  while (
    (deferred?.hasAttribute("data-visual-layout-deferred") ||
      deferred?.hasAttribute("data-visual-layout-pending")) &&
    performance.now() - start < PUBLIC_CONFIG.reader.search.focusTimeoutMs
  ) {
    await frame();
    if (revision !== serial) return;
    if (!target.isConnected) {
      cancelSearchFocus();
      return;
    }
  }
  if (
    deferred?.hasAttribute("data-visual-layout-deferred") ||
    deferred?.hasAttribute("data-visual-layout-pending")
  ) {
    cancelSearchFocus();
    throw new Error("目标布局准备超时；可再次定位重试");
  }
  const topbar = document.getElementById("topbar");
  const wrap = document.getElementById("content-wrap");
  let viewport = await visibleViewport();
  if (revision !== serial) return;
  const spacers: HTMLElement[] = [];
  const padding = new Map<HTMLElement, [string, string]>();
  const listGutters = new Set<HTMLElement>(),
    inlineTailOwner = Symbol("search-inline-tail");
  let overlay: HTMLElement | null = null,
    searchLinks: SVGSVGElement | null = null,
    tracking = 0,
    timer = 0,
    fadeTimer = 0,
    peekTimer = 0;
  let motion: ReturnType<typeof createRectMotion> | null = null;
  const disposers: (() => void)[] = [];
  const release = (keepSpace = false) => {
    preparation.abort();
    if (focusPreparation === preparation) focusPreparation = null;
    releaseInput();
    const returnFrame = motion?.current;
    motion?.stop();
    motion = null;
    cancelAnimationFrame(tracking);
    clearTimeout(timer);
    clearTimeout(fadeTimer);
    clearTimeout(peekTimer);
    document.getElementById("app")?.classList.remove("search-match-peek");
    overlay?.remove();
    searchLinks?.remove();
    disposers.splice(0).forEach((dispose) => dispose());
    for (const viewport of listGutters) releaseReadingInlineTail(viewport, inlineTailOwner, keepSpace);
    listGutters.clear();
    if (!keepSpace && (spacers.length || padding.size)) {
      const anchored = restoreSearchRange(range);
      const before = range.getBoundingClientRect().top;
      spacers.forEach((s) => s.remove());
      padding.forEach(([left, right], el) => {
        el.style.paddingLeft = left;
        el.style.paddingRight = right;
      });
      const after = range.getBoundingClientRect().top;
      if (anchored && target.isConnected && Math.abs(after - before) > 1) scrollDocumentBy(after - before);
    }
    document.getElementById("cv-overlay")?.removeAttribute("data-search-focus");
    dispatchEvent(new CustomEvent("airi:search-state", { detail: { active: false, frame: returnFrame } }));
  };
  cleanup = () => release();
  // CSS overflow policy is stable for one focus operation. Do not repeatedly
  // read every ancestor's scroll geometry on each stabilization frame.
  const scrollers: HTMLElement[] = [];
  for (let el: HTMLElement | null = target; el && el !== document.body; el = el.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(el).overflowX)) scrollers.push(el);
  }
  const center = () => {
    if (!restoreSearchRange(range)) {
      cancelSearchFocus();
      throw new Error("目标文字已更新，请重试定位");
    }
    for (const el of scrollers) {
      if (el.matches('[data-native-structure="list"]')) rememberReadingInlineViewport(el);
      if (el.matches(".dg-viewport,.af-scroll")) {
        const rect = range.getBoundingClientRect(),
          box = el.getBoundingClientRect(),
          scrolling = figureScrollRange(el),
          left = scrolling.left + rect.left + rect.width / 2 - box.left - el.clientLeft - scrolling.width / 2,
          top = scrolling.top + rect.top + rect.height / 2 - box.top - el.clientTop - scrolling.height / 2;
        scrollFigureTo(el, {
          left: Math.max(0, Math.min(scrolling.maximumLeft, left)),
          top: Math.max(0, Math.min(scrolling.maximumTop, top)),
        });
        continue;
      }
      if (el.matches(".rd-cell > code")) {
        const rect = range.getBoundingClientRect(),
          box = el.getBoundingClientRect();
        el.closest("[data-review-diff]")!.dispatchEvent(
          new CustomEvent("airi:review-horizontal-request", {
            detail: { position: el.scrollLeft + (rect.left + rect.right - box.left - box.right) / 2 },
          }),
        );
        continue;
      }
      if (el.scrollWidth > el.clientWidth + 2) {
        const rect = range.getBoundingClientRect(),
          box = el.getBoundingClientRect();
        const desired = el.scrollLeft + (rect.left + rect.right - box.left - box.right) / 2;
        const maximum = el.scrollWidth - el.clientWidth;
        if (desired > maximum + 1 && el.matches('[data-native-structure="list"]')) {
          // A nested list overflows a normal block box. End padding remains
          // inside that box, so it cannot extend the overflowing child's end;
          // repeatedly adding it eventually widens the viewport itself.
          // Keep the viewport fixed and extend only its native scroll content.
          const extent = el.scrollWidth,
            inset = parseFloat(getComputedStyle(el).paddingLeft) || 0;
          reserveReadingInlineTail(el, Math.ceil(extent - inset + desired - maximum), inlineTailOwner);
          listGutters.add(el);
        } else if (desired < -1 || desired > maximum + 1) {
          if (!padding.has(el)) padding.set(el, [el.style.paddingLeft, el.style.paddingRight]);
          const style = getComputedStyle(el);
          if (desired < 0) el.style.paddingLeft = `${parseFloat(style.paddingLeft) - desired}px`;
          else el.style.paddingRight = `${parseFloat(style.paddingRight) + desired - maximum}px`;
        }
        const next = range.getBoundingClientRect();
        el.scrollLeft += (next.left + next.right - box.left - box.right) / 2;
      }
    }
    // Keep the workspace interactive while revealing a covered match through it.
    // Opacity changes never resize the article or change pointer ownership.
    const geometry = readerGeometry();
    const match = range.getBoundingClientRect();
    if (
      geometry.overlay &&
      match.right > Math.min(geometry.overlay.left, innerWidth - geometry.reserve) &&
      match.left < geometry.overlay.right &&
      !peekTimer
    ) {
      document.getElementById("app")?.classList.add("search-match-peek");
      peekTimer = window.setTimeout(() => {
        document.getElementById("app")?.classList.remove("search-match-peek");
        dispatchEvent(new Event("airi:search-peek-ended"));
      }, 4200);
    }
    const top = Math.max(viewport.top, topbar?.getBoundingClientRect().bottom ?? 0);
    const desired = (top + viewport.bottom) / 2;
    const rect = range.getBoundingClientRect();
    const y = scrollY + (rect.top + rect.bottom) / 2 - desired;
    const max = document.documentElement.scrollHeight - innerHeight;
    if (wrap && y > max + 1) {
      const spacer = document.createElement("div");
      spacer.dataset.searchIgnore = "";
      spacer.className = "search-scroll-space";
      spacer.style.height = `${Math.ceil(y - max)}px`;
      wrap.append(spacer);
      spacers.push(spacer);
    }
    scrollDocumentTo(documentPositionFromWindow(Math.max(0, y)));
  };
  center();
  if (revision !== serial) return;
  /* 先让 center() 在真实落点上把几何全部算完（横向居中、首尾补白垫片都依赖它），
     再把「从读者原来的位置滚过来」这段路补演一遍。反过来做不行：动画途中反复重算
     几何会边滚边改布局，落点自己就在漂。
     动画结束时滚动位置精确等于落点，后面的稳定化循环与浮层跟踪都以「已居中」为前提；
     期间若有分片物化改变了高度，那个循环会继续纠正。 */
  // A logical destination already owns its prepared native band. Replaying
  // the approach would request unrelated bands on every animation frame,
  // retiring the destination only to load it again. The reticle still moves
  // from the preceding match; the reading window presents its real target.
  if (!logicalWindow) {
    await animateScroll(departure, documentScrollPosition(), () => revision === serial);
    if (revision !== serial) return;
    // The approach can expose a different wave of neighboring shards. Their
    // procedural layouts must finish before a quiet range is considered settled.
    if (!(await warm())) return;
    center();
  }
  // The accepted word owns its screen position beyond the reticle's visual
  // lifetime. Native map/reader geometry must preserve this point until a new
  // reader action replaces it, rather than sampling an unrelated top line.
  if (range.startContainer instanceof Text) {
    const point = captureReadingPoint(range.startContainer, range.startOffset);
    if (point) {
      readingIntent = new AbortController();
      const intent = retainReadingAnchor(
        readingPointAnchor(point, range.getBoundingClientRect().top),
        readingIntent.signal,
      );
      retainReadingPoints([point], intent);
    }
  }
  const visual = createSearchAnnotation();
  overlay = visual.box;
  searchLinks = visual.links;
  cvOverlay().append(searchLinks, overlay);
  cvOverlay().setAttribute("data-search-focus", "true");
  dispatchEvent(new CustomEvent("airi:search-state", { detail: { active: true } }));
  let latestBounds = cvContentViewport();
  let latestTargetBounds = cvTargetViewport(target, false);
  let measuredCenter = NaN;
  let zooming = false;
  motion = createRectMotion(origin, (roi) => {
    Object.assign(overlay!.style, {
      left: roi.left + "px",
      top: roi.top + "px",
      width: roi.width + "px",
      height: roi.height + "px",
      transform: "none",
      translate: "none",
    });
    visual.path.setAttribute("d", cornerArrowPath(corners(roi), latestBounds, "shafts"));
    visual.heads.setAttribute("d", cornerArrowPath(corners(roi), latestBounds, "heads"));
    visual.view.render(roi, latestTargetBounds);
  });
  const track = () => {
    tracking = 0;
    if (revision !== serial || !target.isConnected || !restoreSearchRange(range)) {
      cancelSearchFocus();
      return;
    }
    if (target.closest("[hidden],[inert]")) {
      cancelSearchFocus();
      return;
    }
    const rect = range.getBoundingClientRect(),
      content = cvTargetViewport(target);
    measuredCenter = rect.top + rect.height / 2;
    const bounds = {
      left: Math.max(0, content?.left ?? 0),
      right: Math.min(innerWidth, content?.right ?? innerWidth),
      top: Math.max(viewport.top, content.top),
      bottom: Math.min(content.bottom, viewport.bottom),
    };
    if (
      rect.width < 1 ||
      rect.height < 1 ||
      bounds.right <= bounds.left ||
      bounds.bottom <= bounds.top ||
      rect.bottom <= bounds.top ||
      rect.top >= bounds.bottom ||
      rect.right <= bounds.left ||
      rect.left >= bounds.right
    ) {
      overlay!.style.visibility = "hidden";
      searchLinks!.style.visibility = "hidden";
      return;
    }
    overlay!.style.visibility = "visible";
    searchLinks!.style.visibility = "visible";
    const roi = searchFrame(rect, bounds),
      sight = sightOffset(roi, rect);
    /* 边界夹取会把框整体推回内容列内，准信不能跟着走：它标记的是命中词。 */
    overlay!.style.setProperty("--rt-sight-dx", `${sight.x.toFixed(2)}px`);
    overlay!.style.setProperty("--rt-sight-dy", `${sight.y.toFixed(2)}px`);
    const camera = cvContentViewport(),
      captions = cvTargetViewport(target, false);
    latestBounds = {
      ...camera,
      top: Math.max(viewport.top, camera.top),
      bottom: Math.min(viewport.bottom, camera.bottom),
    };
    latestTargetBounds = {
      ...captions,
      top: Math.max(viewport.top, captions.top),
      bottom: Math.min(viewport.bottom, captions.bottom),
    };
    motion!.to(roi, zooming);
    zooming = false;
  };
  const schedule = () => {
    if (!tracking) tracking = requestAnimationFrame(track);
  };
  const refreshViewport = () => {
    void visibleViewport().then((next) => {
      if (revision === serial) {
        viewport = next;
        visual.view.invalidate();
        schedule();
      }
    });
  };
  for (const event of [
    "scroll",
    "resize",
    "airi:reading-layout",
    "airi:section-visibility",
    "airi:search-peek-ended",
  ]) {
    window.addEventListener(event, schedule, true);
    disposers.push(() => window.removeEventListener(event, schedule, true));
  }
  window.addEventListener("resize", refreshViewport);
  disposers.push(() => window.removeEventListener("resize", refreshViewport));
  const zoomed = () => {
    zooming = true;
    if (window === window.top) {
      viewport = visibleViewportBounds();
      schedule();
    } else refreshViewport();
  };
  for (const event of ["resize", "scroll"]) {
    window.visualViewport?.addEventListener(event, zoomed, { passive: true });
    disposers.push(() => window.visualViewport?.removeEventListener(event, zoomed));
  }
  const layoutChanged = (event: Event) => {
    if (readerLayoutChangesGeometry(event)) schedule();
  };
  window.addEventListener("airi:reader-layout", layoutChanged);
  disposers.push(() => window.removeEventListener("airi:reader-layout", layoutChanged));
  const observer = new ResizeObserver(schedule);
  observer.observe(target);
  if (wrap) observer.observe(wrap);
  disposers.push(() => observer.disconnect());
  // Intersection geometry also changes when an embedding page scrolls.
  if (window !== window.top) {
    const probe = document.createElement("div");
    Object.assign(probe.style, {
      position: "fixed",
      inset: "0",
      pointerEvents: "none",
      visibility: "hidden",
    });
    document.body.append(probe);
    const intersection = new IntersectionObserver(
      (entries) => {
        const rect = entries[0]?.intersectionRect;
        if (rect) {
          viewport = { top: rect.top, bottom: rect.bottom };
          schedule();
        }
      },
      { threshold: Array.from({ length: 101 }, (_, i) => i / 100) },
    );
    intersection.observe(probe);
    disposers.push(() => {
      intersection.disconnect();
      probe.remove();
    });
  }
  track();
  // Native windows have already committed their measured text, fonts and
  // component geometry. Observers track that result immediately; compatibility
  // renderers still stabilize centering while their visible handoff is running.
  // track() has already measured the centered target. Reuse that first sample
  // instead of waiting an extra frame just to establish the same baseline.
  let stable = 0,
    previous = documentPositionFromWindow(scrollY + measuredCenter),
    quietSince = performance.now();
  for (
    let i = 0;
    !logicalWindow &&
    i < PUBLIC_CONFIG.reader.search.focusMaxFrames &&
    (stable < PUBLIC_CONFIG.reader.search.focusStableFrames || performance.now() - quietSince < 250);
    i++
  ) {
    await frame();
    if (revision !== serial) return;
    if (!target.isConnected) {
      cancelSearchFocus();
      return;
    }
    center();
    track();
    const rect = range.getBoundingClientRect(),
      value = documentPositionFromWindow(scrollY + rect.top + rect.height / 2);
    stable = Math.abs(value - previous) < 1 ? stable + 1 : 0;
    if (!stable) quietSince = performance.now();
    previous = value;
  }
  releaseInput();
  setSearchNavigationPending(false);
  performance.clearMeasures("airi-search:navigation-complete");
  performance.measure("airi-search:navigation-complete", { start: began });
  const total = cfg.periodMs * cfg.cycles + cfg.holdMs;
  fadeTimer = window.setTimeout(() => {
    searchLinks?.classList.add("is-fading");
  }, total);
  // Preserve temporary end-of-document space until search replacement/close.
  timer = window.setTimeout(() => {
    if (revision === serial) release(true);
  }, total + cfg.fadeMs);
}
