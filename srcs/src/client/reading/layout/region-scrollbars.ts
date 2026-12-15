/**
 * 目录与整页的叠加滚动条。
 *
 * 浏览器仍负责滚动、惯性与无障碍语义，原生滑块隐藏后由这里画直角滑块：
 * 左目录的位于其右缘，右目录的位于其内容区右缘，整页的位于视口右缘。正文刻意不
 * 接管滚动本身，仍走 window 的原生滚动，避免超长页面的嵌套滚动性能开销；
 * 整页那条只是叠加轨道 —— 系统滑块在十万行的正文里既没有最小长度（只剩几个
 * 像素高），又是随滚动淡出的叠加条，指针移进它所在的竖条之前就已经消失。
 */

import { DEFAULTS } from "../../reader/preferences/defaults";
import { ownPointer } from "../../overlay/pointer-ownership";
import { fixedControlContact } from "../../overlay/fixed-control-contact";
import { navigateDocumentEdge } from "../../reader/navigation/reader-edge-navigation";
import { readerGeometry, readerLayoutChangesGeometry } from "./reader-geometry";
import { scrollTargetId } from "./scroll-target-id";
import { fixedViewportBounds } from "./visible-viewport";
import {
  documentScrollPosition,
  documentScrollMaximum,
  scrollDocumentBy,
  cancelDocumentScrub,
  finishDocumentScrub,
  scrubDocumentTo,
} from "../document-scroll";

/** 读取 app.ts 在 :root 设置的 CSS 几何变量（rail/thumb 与 app-tokens.css 同源），
 *  未设置（首帧兜底）时回退 defaults.ts。 */
const cssVar = (name: string, fallback: number): number => {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const railWidth = () => cssVar("--rail-w", DEFAULTS.scrollbar.railWidth);
const thumbMin = () => cssVar("--thumb-min", DEFAULTS.scrollbar.thumbMin);
/** 左栏滚动条紧邻栏宽把手，留出的空隙让两者不会读成同一个控件。 */
const PANE_RAIL_GAP = 3;

interface RegionBinding {
  name: "left" | "explorer" | "right" | "document" | "bookmarks";
  label: string;
  rail: HTMLDivElement;
  thumb: HTMLDivElement;
  getScroller: () => HTMLElement | null;
  activeScroller: HTMLElement | null;
  cancelDrag: (() => void) | null;
  dragTrack: Track | null;
}
type Track = {
  visible: boolean;
  left: number;
  top: number;
  height: number;
  max: number;
  thumb: number;
  travel: number;
  controls: string;
};

const directNav = (pane: HTMLElement | null): HTMLElement | null =>
  pane?.querySelector<HTMLElement>("[data-reader-outline],:scope > nav") ?? null;

export function initRegionScrollbars(): void {
  /* 视口那条原生滑块只在有人替它画轨道时才让位（见 scrollbars.css）：门户等页面
     也加载同一份样式，但没有这条轨道，隐藏原生滑块等于把窗口滚动条整个拿掉。 */
  const lifetime = new AbortController();
  document.documentElement.classList.add("has-region-scrollbars");
  const leftPane = document.getElementById("pane-left");
  const rightPane = document.getElementById("pane-right");
  const content = document.getElementById("content-wrap");
  const globalPane = rightPane?.querySelector<HTMLElement>("[data-gs-pane]") ?? null;
  const globalResults = document.getElementById("gs-results");

  const makeBinding = (
    name: RegionBinding["name"],
    label: string,
    getScroller: () => HTMLElement | null,
  ): RegionBinding => {
    const rail = document.createElement("div");
    rail.className = "region-scrollbar";
    rail.dataset.scrollRegion = name;
    rail.tabIndex = 0;
    rail.setAttribute("role", "scrollbar");
    rail.setAttribute("aria-label", label);
    rail.setAttribute("aria-orientation", "vertical");
    rail.setAttribute("aria-valuemin", "0");
    const thumb = document.createElement("div");
    thumb.className = "region-scrollbar-thumb";
    thumb.setAttribute("aria-hidden", "true");
    rail.append(thumb);
    document.body.append(rail);
    return {
      name,
      label,
      rail,
      thumb,
      getScroller,
      activeScroller: null,
      cancelDrag: null,
      dragTrack: null,
    };
  };

  const bindings: RegionBinding[] = [
    makeBinding("left", "滚动章节目录", () => directNav(leftPane)),
    makeBinding(
      "explorer",
      "滚动源码树",
      () => leftPane?.querySelector<HTMLElement>(".reader-explorer") ?? null,
    ),
    makeBinding("bookmarks", "滚动书签缓存", () =>
      leftPane?.hasAttribute("data-bookmarks-open") ? document.getElementById("bookmark-list") : null,
    ),
    makeBinding("right", "滚动全部文档或搜索结果", () =>
      rightPane?.hasAttribute("data-page-search")
        ? document.getElementById("page-search-results")
        : globalPane && !globalPane.hidden
          ? globalResults
          : directNav(rightPane),
    ),
    makeBinding("document", "滚动整页正文", () =>
      document.scrollingElement instanceof HTMLElement ? document.scrollingElement : null,
    ),
  ];

  const tracks = new Map<RegionBinding, Track>();
  const managed = new Set<HTMLElement>();
  const bindScroller = (binding: RegionBinding, scroller: HTMLElement | null) => {
    if (binding.activeScroller === scroller) return;
    binding.cancelDrag?.();
    const old = binding.activeScroller;
    old?.removeEventListener("scroll", schedule);
    if (old && !bindings.some((other) => other !== binding && other.activeScroller === old)) {
      delete old.dataset.regionScroller;
      managed.delete(old);
    }
    binding.activeScroller = scroller;
    if (!scroller) return;
    scrollTargetId(binding.name === "document" ? (content ?? scroller) : scroller);
    if (binding.name !== "document") {
      scroller.dataset.regionScroller = binding.name;
      managed.add(scroller);
      scroller.addEventListener("scroll", schedule, { passive: true, signal: lifetime.signal });
    }
  };
  let frame = 0,
    dirty = true;
  const measure = (binding: RegionBinding, width: number, documentWidth: number, minimum: number): Track => {
    const whole = binding.name === "document",
      scroller = binding.getScroller();
    bindScroller(binding, scroller);
    const geometry = readerGeometry();
    if (!scroller)
      return {
        visible: false,
        left: 0,
        top: 0,
        height: 0,
        max: 0,
        thumb: 0,
        travel: 0,
        controls: "",
      };
    const pane =
      binding.name === "left" || binding.name === "explorer" || binding.name === "bookmarks"
        ? leftPane
        : binding.name === "right"
          ? rightPane
          : null;
    // Reading the HTML element's rectangle can traverse skipped content in a
    // huge document. The document rail only needs the shared viewport/range.
    const rect = whole ? { top: geometry.top, bottom: innerHeight } : scroller.getBoundingClientRect();
    const paneRect = pane?.getBoundingClientRect();
    // A keyboard clips the rail. A pinch belongs to the native viewport
    // and does not redefine the logical range of a scrollbar.
    const visible = fixedViewportBounds();
    const top = Math.max(visible.top, rect.top),
      height = Math.max(0, Math.min(visible.bottom, rect.bottom) - top);
    const viewport = scroller.clientHeight;
    const max = whole ? documentScrollMaximum() : Math.max(0, scroller.scrollHeight - viewport);
    const thumb = Math.min(height, Math.max(minimum, (height * viewport) / Math.max(1, max + viewport)));
    return {
      visible:
        !(whole && geometry.overlay) &&
        !scroller.inert &&
        max > 1 &&
        height >= DEFAULTS.scrollbar.minTrackHeight &&
        viewport > 0 &&
        (whole ||
          Boolean(
            paneRect &&
            !pane?.classList.contains("collapsed") &&
            paneRect.right > 0 &&
            paneRect.left < innerWidth,
          )),
      left: whole
        ? innerWidth -
          documentWidth -
          (document.getElementById("right-edge")?.getBoundingClientRect().width ?? 0)
        : Math.min(paneRect?.right ?? innerWidth, scroller.getBoundingClientRect().right) -
          width -
          (binding.name === "right" ? 2 : PANE_RAIL_GAP),
      top,
      height,
      max,
      thumb,
      travel: Math.max(0, height - thumb),
      controls: whole ? (content ?? scroller).id : scroller.id,
    };
  };
  const sync = () => {
    frame = 0;
    const layoutChanged = dirty;
    if (layoutChanged) {
      // All reads precede all rail writes. On ordinary scroll only the thumb
      // transform changes; do not remeasure the document three times a frame.
      const width = cssVar("--region-scroll-hit-width", railWidth()),
        documentWidth = cssVar("--document-scroll-hit-width", width),
        minimum = thumbMin();
      bindings.forEach((binding) => tracks.set(binding, measure(binding, width, documentWidth, minimum)));
      dirty = false;
    }
    for (const binding of bindings) {
      const track = tracks.get(binding);
      if (!track) continue;
      // Preserve the captured drag scale while the browser toolbar, viewport or
      // virtual document adjusts. A scroller change still cancels capture.
      const display = binding.dragTrack ?? track;
      if (layoutChanged) {
        binding.rail.classList.toggle("is-scrollable", display.visible);
        binding.rail.tabIndex = display.visible ? 0 : -1;
        binding.rail.setAttribute("aria-hidden", String(!display.visible));
        binding.rail.style.left = `${Math.round(display.left)}px`;
        binding.rail.style.top = `${Math.round(display.top)}px`;
        binding.rail.style.height = `${Math.round(display.height)}px`;
        binding.rail.setAttribute("aria-valuemax", String(Math.round(display.max)));
        if (display.controls) binding.rail.setAttribute("aria-controls", display.controls);
        else binding.rail.removeAttribute("aria-controls");
        binding.thumb.style.height = `${display.thumb}px`;
      }
      if (!display.visible) continue;
      const rawPosition =
        binding.name === "document" ? documentScrollPosition() : (binding.activeScroller?.scrollTop ?? 0);
      // Safari can report negative scroll offsets, or offsets beyond the end,
      // during elastic scrolling. Neither should displace the painted thumb.
      const position = Math.min(display.max, Math.max(0, rawPosition));
      const value = String(Math.round(position));
      if (binding.rail.getAttribute("aria-valuenow") !== value)
        binding.rail.setAttribute("aria-valuenow", value);
      binding.thumb.style.transform = `translateY(${display.max ? (display.travel * position) / display.max : 0}px)`;
    }
  };
  function schedule() {
    if (!frame) frame = requestAnimationFrame(sync);
  }
  const invalidate = () => {
    dirty = true;
    schedule();
  };
  addEventListener(
    "airi:reader-layout",
    (event) => {
      if (readerLayoutChangesGeometry(event)) invalidate();
    },
    { signal: lifetime.signal },
  );
  for (const name of ["airi:sidebar-layout", "airi:right-results-layout"])
    addEventListener(name, invalidate, { signal: lifetime.signal });

  for (const binding of bindings) {
    /* 视口滚动的事件落在 document 上，documentElement 收不到，只能听 window。 */
    if (binding.name === "document")
      addEventListener("scroll", schedule, { passive: true, signal: lifetime.signal });

    binding.rail.addEventListener("pointerdown", (event) => {
      const scroller = binding.getScroller();
      const track = tracks.get(binding);
      if (!scroller || !track?.visible || event.defaultPrevented || event.button !== 0 || !event.isPrimary)
        return;
      const thumbRect = binding.thumb.getBoundingClientRect();
      const touch = event.pointerType === "touch" || event.pointerType === "pen";
      const onThumb = event.clientY >= thumbRect.top && event.clientY <= thumbRect.bottom;
      if (touch || event.target === binding.thumb) {
        const whole = binding.name === "document";
        const travel = Math.max(1, track.travel);
        const start = Math.min(track.max, Math.max(0, whole ? documentScrollPosition() : scroller.scrollTop));
        const contact = touch ? fixedControlContact(event) : null;
        const layoutWidth = innerWidth;
        const positionAt = (y: number) => start + ((y - event.clientY) * track.max) / travel;
        const moveTo = (position: number) => {
          if (whole) scrubDocumentTo(position);
          else scroller.scrollTo({ top: position, behavior: "instant" });
        };
        let position = start;
        let moved = false;
        let update = 0;
        let lastY = event.clientY;
        const cancel = ownPointer(event, binding.rail, {
          kind: "control",
          capture: true,
          move: (next) => {
            // A result pane can be replaced or folded during capture. This
            // gesture belongs to its original scroller, never the new surface.
            if (
              binding.getScroller() !== scroller ||
              !scroller.isConnected ||
              (touch && innerWidth !== layoutWidth)
            ) {
              binding.cancelDrag?.();
              return;
            }
            const y = contact?.(next).y ?? next.clientY;
            moved ||= !touch || Math.abs(y - event.clientY) > 6;
            if (!moved) return;
            const requested = touch ? position + ((y - lastY) * track.max) / travel : positionAt(y);
            lastY = y;
            const clamped = Math.min(track.max, Math.max(0, requested));
            if (clamped === position) return;
            position = clamped;
            if (!update)
              update = requestAnimationFrame(() => {
                update = 0;
                moveTo(position);
              });
          },
          end: (release) => {
            if (update) cancelAnimationFrame(update);
            binding.cancelDrag = null;
            binding.dragTrack = null;
            binding.rail.classList.remove("is-dragging");
            invalidate();
            if (release?.type !== "pointerup") {
              if (whole) cancelDocumentScrub();
              return;
            }
            if (moved) {
              if (update) moveTo(position);
              if (whole && !touch && (position === 0 || position === track.max))
                navigateDocumentEdge(position === track.max);
            } else if (touch && !onThumb) {
              moveTo(
                Math.min(
                  track.max,
                  Math.max(0, ((event.clientY - track.top - track.thumb / 2) * track.max) / travel),
                ),
              );
            }
            if (whole) finishDocumentScrub();
          },
        });
        if (cancel) {
          binding.cancelDrag = cancel;
          binding.dragTrack = track;
          binding.rail.classList.add("is-dragging");
        }
        return;
      }
      event.preventDefault();
      if (binding.name === "document") {
        scrollDocumentBy(
          (event.clientY < thumbRect.top ? -1 : 1) * innerHeight * DEFAULTS.scrollbar.pageStepFactor,
          "smooth",
        );
        return;
      }
      scroller.scrollBy({
        top:
          (event.clientY < thumbRect.top ? -1 : 1) *
          scroller.clientHeight *
          DEFAULTS.scrollbar.pageStepFactor,
        behavior: "smooth",
      });
    });
    binding.rail.addEventListener("keydown", (event) => {
      const scroller = binding.getScroller();
      if (!scroller) return;
      const delta =
        event.key === "ArrowDown"
          ? DEFAULTS.scrollbar.arrowStep
          : event.key === "ArrowUp"
            ? -DEFAULTS.scrollbar.arrowStep
            : event.key === "PageDown"
              ? scroller.clientHeight * DEFAULTS.scrollbar.pageStepFactor
              : event.key === "PageUp"
                ? -scroller.clientHeight * DEFAULTS.scrollbar.pageStepFactor
                : null;
      if (binding.name === "document") {
        if (delta !== null) scrollDocumentBy(delta, "smooth");
        else if (event.key === "Home" || event.key === "End") navigateDocumentEdge(event.key === "End");
        else return;
      } else if (delta !== null) scroller.scrollBy({ top: delta, behavior: "smooth" });
      else if (event.key === "Home") scroller.scrollTo({ top: 0, behavior: "smooth" });
      else if (event.key === "End") scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
      else return;
      event.preventDefault();
    });
  }

  const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(invalidate);
  [
    leftPane,
    directNav(leftPane),
    leftPane?.querySelector(".reader-explorer"),
    directNav(leftPane)?.querySelector(":scope > ul"),
    rightPane,
    directNav(rightPane),
    globalPane,
    globalResults,
    document.documentElement,
  ].forEach((element) => {
    if (element instanceof Element) resizeObserver?.observe(element);
  });
  const mutationObserver = new MutationObserver(invalidate);
  if (rightPane) {
    mutationObserver.observe(rightPane, {
      attributes: true,
      childList: true,
      subtree: true,
      attributeFilter: ["hidden", "class"],
    });
  }
  addEventListener("resize", invalidate, { passive: true, signal: lifetime.signal });
  for (const type of ["resize", "scroll"])
    visualViewport?.addEventListener(type, invalidate, { passive: true, signal: lifetime.signal });
  addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    lifetime.abort();
    cancelAnimationFrame(frame);
    resizeObserver?.disconnect();
    mutationObserver.disconnect();
    for (const scroller of managed) {
      delete scroller.dataset.regionScroller;
      scroller.removeEventListener("scroll", schedule);
    }
    managed.clear();
    bindings.forEach((binding) => {
      binding.cancelDrag?.();
      binding.rail.remove();
    });
    document.documentElement.classList.remove("has-region-scrollbars");
  });
  // Accessing fonts.ready forces a style update in Chromium. Do it after the
  // initializer has returned, in the same coalesced geometry lane.
  setTimeout(() => {
    void document.fonts.ready.then(() => {
      if (!lifetime.signal.aborted) invalidate();
    });
  }, 0);
  schedule();
}
