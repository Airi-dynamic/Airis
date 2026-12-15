/** Shared viewport geometry. No owner table or full-article walk belongs here. */
import { isMountedFoldToggle } from "../windows/shard-fold-state";
import { obscuredViewportBottom } from "./visible-viewport";
export interface ReaderRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}
const articleViewportEvent = "airi:read-article-viewport";

/** Optional figure runtimes share the main reader's geometry owner, rather
 * than retaining another bundle's independent viewport cache. */
export function readArticleViewport(): ReaderRect {
  const demand: { viewport?: ReaderRect } = {};
  dispatchEvent(new CustomEvent(articleViewportEvent, { detail: demand }));
  return demand.viewport!;
}
export interface ReaderGeometrySnapshot {
  revision: number;
  /** Stable host bounds. Transient popovers must never resize a workspace. */
  workspace: ReaderRect;
  /** Reflow boundary shared by code, diagrams and the article backdrop. */
  article: ReaderRect;
  /** Area not covered by either sidebar, before transient popovers. */
  reading: ReaderRect;
  /** Space still available to controls after popovers have been placed. */
  content: ReaderRect;
  overlay: ReaderRect | null;
  occlusions: ReaderRect[];
  top: number;
  reserve: number;
}
let revision = 0;
let cached: ReaderGeometrySnapshot | null = null;
let floatingElements: HTMLElement[] | null = null;
let frame = 0;
let initialized = false;
const reasons = new Set<string>();
const stableOcclusionMembership = new Set([
  "theme",
  "bounds",
  "map-bounds",
  "topbar",
  "fonts",
  "typography",
  "font-scale",
  "heading-mount",
  "heading-unmount",
  "fold",
  "context-fold",
  "airi:content-materialized",
  "airi:content-evicted",
  "airi:review-window-materialized",
  "airi:review-window-evicted",
  "airi:visual-layout-commit",
]);

/** Palette commits repaint the current geometry; box consumers can keep it. */
export function readerLayoutChangesGeometry(event: Event): boolean {
  const detail = (event as CustomEvent).detail;
  const causes = detail?.reasons ?? [detail?.reason ?? "layout"];
  return !Array.isArray(causes) || !causes.length || causes.some((cause) => cause !== "theme");
}

export function notifyReaderLayout(reason = "layout"): void {
  // Color changes do not invalidate the committed viewport rectangles. Any
  // actual font/box change still arrives through their resize/layout channels.
  if (reason !== "theme") cached = null;
  // Flow and font updates move existing floating surfaces; they do not open
  // new ones. Discovery is needed only when presentation changes membership.
  if (!stableOcclusionMembership.has(reason)) floatingElements = null;
  reasons.add(reason);
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    revision++;
    const changed = [...reasons];
    reasons.clear();
    cached = changed.some((reason) => reason !== "theme") ? null : cached ? { ...cached, revision } : null;
    dispatchEvent(
      new CustomEvent("airi:reader-layout", {
        detail: { revision, reasons: changed },
      }),
    );
  });
}

export function readerGeometry(): ReaderGeometrySnapshot {
  if (cached) return cached;
  const bar = document.getElementById("topbar");
  let top = bar && !bar.classList.contains("hidden") ? Math.max(0, bar.getBoundingClientRect().bottom) : 0;
  const tabs = document.querySelector<HTMLElement>(".reader-workspace-tabs:not([hidden])");
  if (tabs) top = Math.max(top, tabs.getBoundingClientRect().bottom);
  const wrap = document.getElementById("content-wrap")?.getBoundingClientRect();
  const map = document.getElementById("reading-map")?.getBoundingClientRect();
  const pane = document.getElementById("pane-right");
  const rect =
    pane && !pane.classList.contains("collapsed") && !pane.hidden && !pane.inert
      ? pane.getBoundingClientRect()
      : null;
  const overlay =
    pane && rect && rect.width > 0 && rect.right > 0 && rect.left < innerWidth
      ? {
          // Clip to the final panel edge throughout its entry animation.
          left: Math.min(
            rect.left,
            innerWidth - (parseFloat(getComputedStyle(pane).right) || 0) - rect.width,
          ),
          right: Math.min(innerWidth, rect.right),
          top: Math.max(top, rect.top),
          bottom: Math.min(innerHeight, rect.bottom),
        }
      : null;
  // Class collections use the browser's class index. The combined selector
  // used here previously walked the whole resident article on every geometry
  // invalidation, including tens of thousands of folded Context descendants.
  const floating: HTMLElement[] = floatingElements ?? [];
  if (!floatingElements) {
    const settings = document.getElementById("reader-settings");
    if (settings && !settings.hidden) floating.push(settings);
    for (const node of document.getElementsByClassName("reader-info-preview"))
      if (node instanceof HTMLElement && !node.hidden) floating.push(node);
    for (const node of document.getElementsByClassName("reader-project-details"))
      if (node instanceof HTMLElement && node.closest("[data-reader-project][open]")) floating.push(node);
    for (const node of document.getElementsByClassName("cb-guide-panel"))
      if (node instanceof HTMLElement && node.hasAttribute("data-reader-guide-floating")) floating.push(node);
    for (const node of document.getElementsByClassName("section-evidence"))
      if (node instanceof HTMLElement && node.parentElement?.hasAttribute("data-section-related-open"))
        floating.push(node);
    floatingElements = floating;
  }
  const occlusions: ReaderRect[] = overlay ? [overlay] : [];
  let visibleLeft = 0,
    visibleRight = innerWidth;
  floating.forEach((element) => {
    if (!element.isConnected) return;
    const box = element.getBoundingClientRect();
    if (box.width <= 0) return;
    occlusions.push({
      left: Math.max(0, box.left),
      right: Math.min(innerWidth, box.right),
      top: Math.max(0, box.top),
      bottom: Math.min(innerHeight, box.bottom),
    });
    // A heading disclosure masks its rectangle without narrowing the reading camera.
    if (element.matches(".section-evidence")) return;
    if (box.left > innerWidth / 2) visibleRight = Math.min(visibleRight, box.left);
    else visibleLeft = Math.max(visibleLeft, box.right);
  });
  const leftPane = document.getElementById("pane-left");
  const drawer = document.getElementById("app")?.classList.contains("is-narrow");
  const leftCover =
    drawer && leftPane && !leftPane.classList.contains("collapsed") && !leftPane.inert
      ? leftPane.getBoundingClientRect().right
      : 0;
  const reserve = map && map.width > 0 ? innerWidth - map.left : 0;
  const workspace = {
    left: Math.max(0, wrap?.left ?? 0),
    right: Math.max(0, wrap?.right ?? innerWidth),
    top: Math.max(top, 0),
    bottom: innerHeight,
  };
  // A drawer covers the article, but does not reflow it. In column mode the
  // right pane moves the map and reserves space in the article itself.
  const right = Math.min(workspace.right, overlay?.left ?? innerWidth, innerWidth - reserve);
  const article = drawer ? workspace : { ...workspace, right: Math.max(workspace.left, right) };
  const readingLeft = Math.max(workspace.left, leftCover);
  const reading = { ...workspace, left: readingLeft, right: Math.max(readingLeft, right) };
  const left = Math.max(readingLeft, visibleLeft);
  cached = {
    revision,
    workspace,
    article,
    reading,
    top,
    reserve,
    overlay,
    occlusions,
    content: { ...reading, left, right: Math.max(left, Math.min(reading.right, visibleRight)) },
  };
  return cached;
}

export function readerContentViewport(): ReaderRect {
  return readerGeometry().reading;
}

export function initReaderGeometry(contentWrap: HTMLElement): void {
  if (initialized) return;
  initialized = true;
  const lifetime = new AbortController();
  const visualViewport = window.visualViewport;
  let previous = "";
  const fitDrawers = () => {
    const obscured = obscuredViewportBottom();
    const bottom = obscured ? innerHeight - obscured : 0;
    const key = `${bottom}/${obscured}`;
    if (key === previous) return;
    previous = key;
    const root = document.documentElement;
    // The on-screen keyboard shrinks the visible area at normal scale. The
    // same change during pinch zoom must not resize the reading layout.
    if (obscured) {
      root.style.setProperty("--reader-drawer-bottom", `${bottom}px`);
      root.style.setProperty("--reader-obscured-bottom", `${obscured}px`);
    } else {
      root.style.removeProperty("--reader-drawer-bottom");
      root.style.removeProperty("--reader-obscured-bottom");
    }
  };
  for (const type of ["resize", "scroll"])
    visualViewport?.addEventListener(type, fitDrawers, { passive: true, signal: lifetime.signal });
  addEventListener("resize", fitDrawers, { passive: true, signal: lifetime.signal });
  fitDrawers();
  const backdrop = document.getElementById("mascot-backdrop");
  if (backdrop) {
    const centerBackdrop = () => {
      const { left, right } = readerGeometry().article;
      const width = `${right - left}px`;
      const start = `${left}px`;
      if (backdrop.style.left !== start) backdrop.style.left = start;
      if (backdrop.style.width !== width) backdrop.style.width = width;
    };
    addEventListener("airi:reader-layout", centerBackdrop, { signal: lifetime.signal });
    centerBackdrop();
  }
  addEventListener(
    articleViewportEvent,
    (event) => {
      (event as CustomEvent<{ viewport: ReaderRect }>).detail.viewport = readerGeometry().article;
    },
    { signal: lifetime.signal },
  );
  addEventListener("airi:document-scroll-range", () => notifyReaderLayout("document-scroll-range"), {
    signal: lifetime.signal,
  });
  addEventListener("resize", () => notifyReaderLayout("resize"), {
    passive: true,
    signal: lifetime.signal,
  });
  for (const event of [
    "airi:section-visibility",
    "airi:visual-layout-commit",
    "airi:dsl-source-visibility-changed",
  ])
    addEventListener(event, () => notifyReaderLayout(event), {
      signal: lifetime.signal,
    });
  contentWrap.addEventListener(
    "toggle",
    (event) => {
      if (!isMountedFoldToggle(event)) notifyReaderLayout("fold");
    },
    { capture: true, signal: lifetime.signal },
  );
  for (const event of [
    "airi:content-materialized",
    "airi:content-evicted",
    "airi:review-window-materialized",
    "airi:review-window-evicted",
  ])
    contentWrap.addEventListener(event, () => notifyReaderLayout(event), {
      signal: lifetime.signal,
    });
  addEventListener("compiler:patch-committed", () => notifyReaderLayout("patch"), {
    signal: lifetime.signal,
  });
  // Unicode subsets can finish after initial layout or after a shard mounts.
  // Publish through the existing coalesced layout channel; never walk the article.
  for (const event of ["loadingdone", "loadingerror"])
    document.fonts?.addEventListener(event, () => notifyReaderLayout("fonts"), { signal: lifetime.signal });
  const resize = new ResizeObserver((entries) => {
    for (const entry of entries)
      notifyReaderLayout(
        entry.target === contentWrap || (entry.target as HTMLElement).classList.contains("content")
          ? "bounds"
          : entry.target.id === "pane-right"
            ? "overlay"
            : entry.target.id === "reading-map"
              ? "map-bounds"
              : "topbar",
      );
  });
  for (const element of [
    contentWrap,
    contentWrap.querySelector(".content"),
    document.getElementById("topbar"),
    document.getElementById("pane-right"),
    document.getElementById("reading-map"),
  ])
    if (element) resize.observe(element);
  addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    lifetime.abort();
    resize.disconnect();
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    initialized = false;
  });
}
