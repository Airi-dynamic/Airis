import { ASYNC_LAYOUT_SELECTOR, containsLayoutOwner } from "../reading/layout/layout-participants";
import {
  bindMinimapInteraction,
  paintMinimapHandle,
  type ReadingSurfaceSnapshot,
} from "./minimap-interaction";
import { createMinimapOverview, coveredMinimapSpan, type MinimapPaintCoverage } from "./minimap-overview";
import { createMinimapPreparation } from "./minimap-preparation";
import { createMinimapSourceReads } from "./minimap-source-reads";
import { decodeReadingImages } from "../reading/windows/reading-images";
import { readingExperienceMilestone } from "../reading/reading-experience";
import type { ReadingLiveFragment } from "../reading/windows/reading-render-fragment";
import type { Row, LiveProvider, MinimapRuntimeHost } from "./minimap-runtime-contract";
import { bridgeMinimapSectionGuides } from "./capture/minimap-section-guides";
import { readerTouchMedia } from "../reader/reader-layout-media";
import { intersectViewport } from "../reading/layout/visible-viewport";

const MAX_NATIVE_BATCH_ROWS = 64;
const NATIVE_ZOOM_SETTLE_MS = 160;
const READER_SCROLL_SETTLE_MS = 160;

// An awaited RAF resumes in a microtask before that frame is painted. Cold
// native preparation must not immediately fill that same presentation frame.
const afterPaint = (signal?: AbortSignal) => {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    let frame = 0,
      task: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      cancelAnimationFrame(frame);
      clearTimeout(task);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    frame = requestAnimationFrame(() => {
      task = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      }, 0);
    });
  });
};

export function initLiveMinimap(
  element: HTMLElement,
  signal: AbortSignal,
  host: MinimapRuntimeHost,
  documentAvailable = true,
) {
  const canvas = element.querySelector("canvas")!,
    originalBackground = element.style.background,
    originalClip = element.style.clipPath,
    originalCanvasHeight = canvas.style.height,
    originalCanvasTransform = canvas.style.transform;
  const touch = readerTouchMedia();
  canvas.style.display = "none";
  const overview = createMinimapOverview(host.tiles, signal, () => {
    if (detailIncomplete) schedule();
  });
  const surface = document.createElement("div");
  surface.dataset.minimapLive = "";
  surface.ariaHidden = "true";
  surface.inert = true;
  surface.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none;contain:strict";
  // A shared style scope prevents inserting a mirror from invalidating the
  // thousands of selectors and layout objects in the real giant article.
  const shadow = surface.attachShadow({ mode: "open" }),
    scopeStyle = document.createElement("style");
  let styleEnvironment = "";
  function syncStyles() {
    const environment = "native";
    if (styleEnvironment === environment) return;
    scopeStyle.textContent =
      host.mirror.css() +
      "\n[data-reading-render-sandbox],[data-reading-render-sandbox] *{content-visibility:visible!important;animation:none!important;transition:none!important;caret-color:transparent!important}.content{max-width:none!important}.ctx-toolbar{position:static!important}[data-minimap-sidebar] .reader-sidebar-body{display:block;overflow:visible;height:auto}";
    styleEnvironment = environment;
  }
  syncStyles();
  const themeRoot = document.createElement("html");
  themeRoot.dataset.minimapRoot = "";
  themeRoot.style.cssText = "position:relative;width:100%;height:100%;overflow:visible";
  const themeBody = document.createElement("body");
  themeBody.style.cssText = "margin:0;width:100%;height:100%;overflow:visible";
  themeRoot.append(themeBody);
  shadow.append(scopeStyle, themeRoot);
  const stage = document.createElement("div");
  stage.style.cssText = "position:absolute;left:0;top:0;contain:layout style;pointer-events:none";
  let plane = document.createElement("div");
  plane.dataset.minimapPlane = "";
  plane.style.cssText = "position:absolute;left:0;top:0;transform-origin:0 0;pointer-events:none";
  themeBody.append(stage, plane);
  const handle = document.createElement("div");
  handle.className = "reading-render-viewport";
  handle.style.cssText =
    "position:absolute;top:0;inset-inline:0;border:1px solid var(--accent);background:color-mix(in srgb,var(--accent) 8%,transparent);box-sizing:border-box;touch-action:none;cursor:grab";
  const range = document.createElement("div");
  range.hidden = true;
  handle.append(range);
  element.append(surface, handle);
  const waiting = createMinimapPreparation(element);
  let pictureReady = false;
  let selected = "document",
    snapshot: ReadingSurfaceSnapshot | null = null,
    frame = 0,
    preparing = false,
    hovered = false,
    pinned = false;
  let key = "",
    epoch = 0,
    preparation = new AbortController(),
    typographyPending = false;
  let lastActivity = performance.now(),
    lastCameraMove = lastActivity,
    lastDocumentScroll = -Infinity,
    inputRevision = 0,
    prefetchTimer: ReturnType<typeof setTimeout> | undefined;
  const prefetchWait = (activity = lastActivity) => 350 - (performance.now() - activity);
  let detailCamera = "",
    detailInput = -1,
    detailShown = false,
    detailIncomplete = true;
  let bootstrapInput = -1,
    bootstrapKey = "";
  const sourceReads = createMinimapSourceReads(signal);
  let fineBand = new Set<string>(),
    activePreparation:
      { version: number; band: Set<string>; rows: Set<string>; input: number; working?: string } | undefined;
  const ownFineBand = (rows: Row[], provider: LiveProvider) => {
    fineBand = new Set(rows.map((row) => row.id));
    sourceReads.retain(provider, fineBand);
    const active = activePreparation;
    if (
      active?.version === epoch &&
      (!fineBand.size ||
        ![...fineBand].some((id) => active.band.has(id)) ||
        (inputRevision !== active.input &&
          ((active.working !== undefined && !fineBand.has(active.working)) ||
            ![...fineBand].some((id) => active.rows.has(id)))))
    ) {
      // Cancel work with no remaining visible consumer. A boundary row entering
      // the camera must not starve another row that is still being observed.
      preparation.abort();
      preparation = new AbortController();
      epoch++;
    }
  };
  const noteInput = (event: Event) => {
    lastActivity = performance.now();
    if (event.type !== "pointermove" || (event as PointerEvent).buttons) inputRevision++;
  };
  for (const event of [
    "pointerdown",
    "pointermove",
    "wheel",
    "keydown",
    "resize",
    "input",
    "airi:reader-navigation",
  ])
    addEventListener(event, noteInput, { signal, passive: true, capture: true });
  let fragments = new Map<
    string,
    {
      fragment: ReadingLiveFragment;
      top: number;
      height: number;
      rowRevision?: number;
      dirty?: boolean;
      refreshLayout?: boolean;
      stale?: boolean;
    }
  >();
  // A geometry-only refresh can continue to show the same reading content.
  // A changed source, disclosure or figure view must retire its old pixels.
  const needsPreparation = (id: string) => {
    const saved = fragments.get(id);
    return !saved || saved.dirty || saved.refreshLayout;
  };
  const syncEnvironment = () => host.mirror.environment(themeRoot, themeBody);
  // Mirror root/body attributes and the toolbar metric inherited by the
  // article. The camera moves without changing any of these inputs.
  const environment = new MutationObserver((records) => {
    if (
      records.some(
        ({ target, attributeName, oldValue }) =>
          attributeName && (target as HTMLElement).getAttribute(attributeName) !== oldValue,
      )
    )
      syncEnvironment();
  });
  for (
    let node: HTMLElement | null = document.querySelector("article.content") ?? document.body;
    node;
    node = node.parentElement
  )
    environment.observe(node, { attributes: true, attributeOldValue: true });
  signal.addEventListener("abort", () => environment.disconnect(), { once: true });
  for (const event of [
    "resize",
    "airi:reading-theme",
    "airi:reading-render-styles",
    "compiler:patch-committed",
  ])
    addEventListener(event, syncEnvironment, { signal });
  addEventListener(
    "airi:typography-start",
    () => {
      // A pending old-profile RAF must not run immediately before the new font
      // transaction. Detach before the reader captures its anchor, too: that read
      // must not force a layout of mirror DOM about to be replaced.
      typographyPending = true;
      cancelAnimationFrame(frame);
      frame = 0;
      // A fragment waiting for fonts/images may still own connected staging DOM.
      // Cancel that profile before removing its stage: its continuation must
      // fail its abort/epoch checks, never accept a detached zero-height layout.
      preparation.abort();
      sourceReads.clear();
      preparation = new AbortController();
      epoch++;
      stage.replaceChildren();
      stage.remove();
      plane.remove();
    },
    { signal },
  );
  addEventListener(
    "airi:typography-style-change",
    () => {
      // The source's anchor read must not lay out the old mirror at a new font only
      // to throw that layout away during the ensuing presentation commit. Retain
      // its DOM detached within this transaction, then attach the selected trees
      // together before the frame is painted.
      plane.remove();
      syncEnvironment();
      schedule();
    },
    { signal },
  );
  const trace: any[] = [];
  const traceFrames = new URL(location.href).searchParams.has("reader-timing");
  let frameQueuedAt: number | undefined;
  let pictureDiagnostic = "";
  let firstLocalPaint = false,
    firstCompletePaint = false,
    paintMilestonePending = false;
  let latestPicture:
    | { profile: string; provider: string; committedAt: number; from: number; to: number; covered: number }
    | undefined;
  let coveragePeriod:
    { provider: string; state: "empty" | "partial" | "complete"; since: number } | undefined;
  let lastCamera: any,
    decoration: ReadingLiveFragment | null = null;
  type Presentation = {
    plane: HTMLDivElement;
    fragments: typeof fragments;
    key: string;
    source: object | undefined;
    detailCamera: string;
    detailInput: number;
    detailShown: boolean;
    detailIncomplete: boolean;
    bootstrapInput: number;
    bootstrapKey: string;
  };
  // A provider owns its completed native band independently of pointer focus.
  // All inactive bands share one weighted node budget; no visit history is kept.
  const presentations = new Map<string, Presentation>();
  let presentationSource: object | undefined;
  const savePresentation = () => {
    presentations.delete(selected);
    presentations.set(selected, {
      plane,
      fragments,
      key,
      source: presentationSource,
      detailCamera,
      detailInput,
      detailShown,
      detailIncomplete,
      bootstrapInput,
      bootstrapKey,
    });
  };
  const releasePresentationBand = (value: Presentation) => {
    for (const { fragment } of value.fragments.values()) fragment.dispose();
    value.fragments.clear();
    value.plane.replaceChildren();
    value.plane.remove();
    value.detailIncomplete = true;
    value.bootstrapInput = -1;
    value.bootstrapKey = "";
  };
  const retirePresentation = (id: string, value: Presentation) => {
    releasePresentationBand(value);
    presentations.delete(id);
  };
  // 缓存去留只由各区域自己的滚动进度决定（paint 末尾按该区域相机裁剪保留带）。
  // 切换焦点只是换一个区域占用画布，不能借机丢弃任何区域已经画好的带：
  // 区域数量是固定的少数几个，每个区域的保留带又受它自己的相机约束，总量有界。
  const record = (kind: string, detail: any = {}) => {
    trace.push({ time: performance.now(), kind, ...detail });
    if (trace.length > 100) trace.shift();
    if (traceFrames) console.debug("[map timing]", JSON.stringify(trace.at(-1)));
  };
  const providers = new Map<string, LiveProvider>();
  let nativePaintPending = false;
  const schedule = () => {
    if (!frame && !typographyPending && !signal.aborted && !document.hidden) {
      if (traceFrames) frameQueuedAt = performance.now();
      frame = requestAnimationFrame(paint);
    }
  };
  // Boot already prepares the real first screen. Keep its optional fine mirror
  // from competing for the same frames; the overview and handle can paint now.
  if (document.documentElement.classList.contains("is-booting")) {
    const boot = new MutationObserver(() => {
      if (!document.documentElement.classList.contains("boot-ready")) return;
      boot.disconnect();
      void afterPaint().then(schedule);
    });
    boot.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    signal.addEventListener("abort", () => boot.disconnect(), { once: true });
  }
  addEventListener(
    "airi:typography-commit",
    () => {
      // The reader has applied typography and restored its text anchor. Publish the
      // mirror, handle and CV in that same frame, before the browser can show a
      // new article with the previous camera or a second, delayed font reflow.
      typographyPending = false;
      cancelAnimationFrame(frame);
      frame = 0;
      themeBody.append(stage);
      paint();
    },
    { signal },
  );
  for (const event of ["airi:reading-render-styles", "compiler:patch-committed"])
    addEventListener(
      event,
      (event) => {
        styleEnvironment = "";
        if (event.type === "compiler:patch-committed") sourceReads.clear();
        schedule();
      },
      { signal },
    );
  for (const [id, provider] of host.providers({
    signal,
    stage,
    invalidate: schedule,
    syncEnvironment,
    documentAvailable,
  }))
    providers.set(id, provider);
  overview.select(selected);
  const documentProvider = providers.get("document");
  const viewUpdates = new Map<HTMLElement, boolean>();
  addEventListener(
    "airi:presentation-commit",
    (event) => {
      const detail = (event as CustomEvent).detail;
      const target = detail?.root;
      const root =
        target instanceof Element
          ? target.closest<HTMLElement>("[data-diagram],[data-figure],pre,[data-review-diff]")
          : null;
      if (!root) return;
      // Publishing the authored default camera does not replace its certified
      // pixels. A later layout still invalidates them, even at that camera.
      if (
        detail.authored &&
        detail.baseline &&
        detail.previousBaseline !== false &&
        (detail.kind === "view" || (detail.kind === "layout" && detail.layoutRevision === 1))
      )
        return;
      if (detail.kind === "view" && !detail.relationsChanged) {
        viewUpdates.set(root, !!detail.flowChanged || !!viewUpdates.get(root));
        schedule();
        return;
      }
      const id = documentProvider?.invalidatePresentation?.(root);
      if (!id) return;
      sourceReads.release(id);
      const documentPresentation = presentations.get("document");
      const saved = (selected === "document" ? fragments : documentPresentation?.fragments)?.get(id);
      if (saved) saved.dirty = true;
      if (selected !== "document") {
        if (documentPresentation) documentPresentation.detailIncomplete = true;
        return;
      }
      if (activePreparation?.rows.has(id)) {
        preparation.abort();
        preparation = new AbortController();
        epoch++;
      }
      detailIncomplete = true;
      schedule();
    },
    { signal },
  );
  function applyViewUpdates(allowPreparation: boolean) {
    const documentPresentation = presentations.get("document");
    const documentFragments = selected === "document" ? fragments : documentPresentation?.fragments;
    for (const [root, flowChanged] of viewUpdates) {
      const row = documentProvider?.presentationRow?.(root);
      const saved = row && documentFragments?.get(row.id);
      if (!row || !saved) continue;
      if (!saved.fragment.syncView) host.mirror.syncView(row, saved.fragment);
      const synced = saved.fragment.syncView?.(root),
        reflow = flowChanged || saved.fragment.viewFlowChanged;
      if (synced === false || (reflow && (!allowPreparation || !saved.fragment.element.isConnected))) {
        saved.dirty = true;
        documentProvider?.invalidatePresentation?.(root);
        if (documentPresentation) documentPresentation.detailIncomplete = true;
        continue;
      }
      if (reflow) {
        saved.fragment.viewFlowChanged = false;
        row.exact = false;
        documentProvider?.layout?.([saved.fragment]);
        saved.height = saved.fragment.height;
        documentProvider?.commit?.([{ row, fragment: saved.fragment }]);
      }
    }
    viewUpdates.clear();
  }
  let bookmarkDragging = false;
  const interaction = bindMinimapInteraction(element, host.pointer.own, {
    signal,
    handle,
    snapshot: (): ReadingSurfaceSnapshot | null => {
      // Native scrolling can move the reader before the next map paint.
      // Start input at the provider's current reading position.
      if (typographyPending) return null;
      const width = element.clientWidth;
      const height = element.clientHeight - interaction.controlsHeight;
      if (!width || height <= 0) return null;
      const current = providers.get(selected)?.snapshot(width, height);
      return current ? { ...current, touchNavigation: touch.matches } : null;
    },
    repaint: schedule,
    begin: () => {
      host.surface.cancelNavigation();
      providers.get(selected)?.begin?.();
    },
    end: (cancelled) => {
      providers.get(selected)?.end?.(cancelled);
      // Capture release can reveal a different surface from the one queued
      // during the gesture. Resolve once after release/leave handlers settle;
      // an older queued choice must not replace that fresh pointer intent.
      queueMicrotask(() => {
        if (signal.aborted) return;
        host.surface.refresh();
        choose(host.surface.current());
      });
    },
    navigate: (center, final, frozen, touchDrag) =>
      providers.get(frozen.provider)?.navigate(center, final, frozen, touchDrag),
    navigateEdge: (end, surface) => {
      const navigate = providers.get(surface.provider)?.navigateEdge;
      if (!navigate) return false;
      navigate(end);
      return true;
    },
  });
  const discardProjection = (placementOnly = false) => {
    documentProvider!.invalidateProjection!(placementOnly);
    if (selected !== "document") {
      const saved = presentations.get("document");
      if (saved) {
        saved.detailIncomplete = true;
        if (!placementOnly) saved.key = "";
      }
      if (!placementOnly) overview.retire("document");
      schedule();
      return;
    }
    if (!placementOnly) {
      preparation.abort();
      sourceReads.clear();
      preparation = new AbortController();
      epoch++;
      pictureReady = false;
    }
    detailIncomplete = true;
    if (!placementOnly) snapshot = null;
    // The held pointer owns its frozen logical coordinates. A reader state
    // commit changes available pixels, not that continuous navigation gesture.
    // The transaction has already installed current-Y pixel permissions.
    // Redraw current source segments in this same synchronous commit. A
    // temporary visibility:hidden here cannot be presented, but would force
    // every native descendant to restyle before paint's geometry reads.
    // paint itself removes only regions without current drawing authority.
    cancelAnimationFrame(frame);
    frame = 0;
    try {
      paint(undefined, false);
    } catch (error) {
      // Optional map paint cannot roll back an already committed disclosure.
      canvas.style.display = "none";
      surface.style.visibility = "hidden";
      console.error("地图提交后的当前画面暂不可用", error);
      schedule();
    }
  };
  host.projection.subscribe(documentProvider, discardProjection, schedule, signal, () =>
    snapshot && selected === "document" ? interaction.camera(snapshot) : undefined,
  );
  const states = new Map<string, { span?: number; fit: boolean; zoomX: number }>();
  const choose = (id: string) => {
    const rightOpen = document.getElementById("app")?.classList.contains("right-overlay-open"),
      left = document.getElementById("pane-left"),
      bookmarksOpen = !!left?.matches("[data-bookmarks-open]:not(.collapsed)"),
      explorerOpen = !!left?.querySelector(".reader-explorer:not([hidden], [inert])"),
      outlineOpen = !!left?.querySelector("[data-reader-outline]:not([hidden], [inert])");
    // The right directory is a short collection, not a reading body. Its focus
    // must not take the map away from the document the reader is still in.
    if (id === "right") id = "document";
    if (id === "source") id = "document";
    if (id === "context" && host.surface.current() !== "context") id = "document";
    if (id === "bookmarks" || id === "outline" || id === "explorer")
      id = bookmarksOpen ? "bookmarks" : explorerOpen ? "explorer" : outlineOpen ? "outline" : "document";
    // An unavailable document atlas must leave an empty map, not impersonate
    // another visible content surface.
    if (!providers.has(id) && id !== "document") return;
    if (id === selected) return;
    if (interaction.active) {
      const live =
        selected === "right"
          ? rightOpen
          : selected === "bookmarks"
            ? bookmarksOpen
            : selected === "outline" || selected === "explorer"
              ? !left?.classList.contains("collapsed") &&
                (selected === "explorer" ? explorerOpen : outlineOpen)
              : true;
      if (live) return;
      // A hidden source cannot keep owning pointer capture. A hover alone can
      // wait until release, but closing/replacing the source cancels its gesture.
      interaction.cancel();
    }
    const { span, fit, zoomX } = interaction.controller;
    states.set(selected, { span, fit, zoomX });
    preparation.abort();
    sourceReads.clear();
    preparation = new AbortController();
    epoch++;
    fineBand.clear();
    clearTimeout(prefetchTimer);
    decoration?.dispose();
    decoration = null;
    savePresentation();
    plane.remove();
    selected = id;
    const saved = presentations.get(id);
    plane = saved?.plane ?? (plane.cloneNode(false) as HTMLDivElement);
    fragments = saved?.fragments ?? new Map();
    key = saved?.key ?? "";
    presentationSource = saved?.source;
    detailCamera = saved?.detailCamera ?? "";
    detailInput = saved?.detailInput ?? -1;
    detailShown = saved?.detailShown ?? false;
    detailIncomplete = saved?.detailIncomplete ?? true;
    bootstrapInput = saved?.bootstrapInput ?? -1;
    bootstrapKey = saved?.bootstrapKey ?? "";
    snapshot = null;
    lastCamera = undefined;
    pictureReady = false;
    // Never expose another provider's canvas or frozen navigation coordinates
    // while the new owner is validating its current source and profile.
    canvas.style.display = "none";
    surface.style.visibility = "hidden";
    handle.hidden = true;
    overview.select(id);
    savePresentation();
    element.dataset.minimapProvider = id;
    element.setAttribute(
      "aria-label",
      (
        {
          bookmarks: "书签缓存概览",
          right: "右栏内容概览",
          outline: "章节目录概览",
          context: "上下文目录概览",
          explorer: "源码目录概览",
        } as Record<string, string>
      )[id] ?? "周边正文概览",
    );
    interaction.cancel();
    interaction.controller.reset();
    Object.assign(interaction.controller, states.get(id) ?? {});
    // 上面隐藏画布只是撤销旧区域的像素授权；新区域保留的带在同一个任务里画回，
    // 读者看不到中间那一帧空白。
    cancelAnimationFrame(frame);
    frame = 0;
    try {
      paint(undefined, false);
    } catch (error) {
      console.error("地图切换区域后的画面暂不可用", error);
      schedule();
    }
  };
  addEventListener(
    "airi:right-visibility",
    (event) => {
      const open = !!(event as CustomEvent).detail.open;
      if (!open && selected === "right") {
        pinned = false;
        choose(host.surface.current());
      }
    },
    { signal },
  );
  addEventListener(
    "airi:bookmarks-visibility",
    (event) => {
      if (!(event as CustomEvent).detail.open && selected === "bookmarks") {
        pinned = false;
        if (interaction.active) interaction.cancel();
        choose("bookmarks");
      }
    },
    { signal },
  );
  element.dataset.readerMinimap = "";
  element.dataset.mapState = "ready";
  element.dataset.nativeRender = "4";
  element.dataset.minimapProvider = selected;
  element.addEventListener("pointerenter", () => (hovered = true), { signal });
  element.addEventListener(
    "pointerleave",
    () => {
      hovered = false;
      pinned = false;
      if (!bookmarkDragging) choose(host.surface.current());
    },
    { signal },
  );
  host.surface.subscribe((next) => {
    if (!bookmarkDragging && !hovered && !pinned) choose(next);
  }, signal);
  addEventListener(
    "airi:bookmark-drag",
    (event) => {
      bookmarkDragging = !!(event as CustomEvent).detail.active;
      if (!bookmarkDragging) {
        host.surface.refresh();
        choose(host.surface.current());
      }
    },
    { signal },
  );
  addEventListener(
    "airi:reader-surface-lock",
    (event) => {
      const d = (event as CustomEvent).detail;
      // CV can lock a semantic owner older than the pointer's content target.
      // A lock inside the map preserves its current source; it never picks one.
      pinned = hovered && !!d.target?.closest("[data-reader-minimap]");
    },
    { signal },
  );
  addEventListener(
    "scroll",
    (event) => {
      // Keep the handle responsive, but do not rebuild mirror rows while the
      // reader's native scroll and text materialization are still active.
      lastActivity = performance.now();
      if (event.target === document && selected === "document" && !interaction.active) {
        if (lastActivity - lastDocumentScroll >= READER_SCROLL_SETTLE_MS && preparing) {
          preparation.abort();
          preparation = new AbortController();
          epoch++;
        }
        lastDocumentScroll = lastActivity;
      }
      schedule();
    },
    { signal, passive: true, capture: true },
  );
  for (const event of [
    "resize",
    "airi:reader-layout",
    "airi:reading-prepared",
    "airi:reader-surface",
    "airi:sidebar-layout",
    "airi:right-results-layout",
    "airi:presentation-commit",
  ])
    addEventListener(event, schedule, { signal, passive: true });
  const hostResize = new ResizeObserver(schedule);
  hostResize.observe(element);
  let viewportWasMagnified = (window.visualViewport?.scale ?? 1) > 1.01;
  let nativeZoomTimer = 0;
  const viewportChanged = () => {
    const magnified = (window.visualViewport?.scale ?? 1) > 1.01;
    if (magnified || viewportWasMagnified) {
      if (!nativeZoomTimer && preparing && !interaction.active) {
        preparation.abort();
        preparation = new AbortController();
        epoch++;
      }
      clearTimeout(nativeZoomTimer);
      nativeZoomTimer = window.setTimeout(() => {
        nativeZoomTimer = 0;
        schedule();
      }, NATIVE_ZOOM_SETTLE_MS);
    }
    viewportWasMagnified = magnified;
    schedule();
  };
  for (const type of ["resize", "scroll"])
    window.visualViewport?.addEventListener(type, viewportChanged, { passive: true, signal });
  signal.addEventListener("abort", () => clearTimeout(nativeZoomTimer), { once: true });
  // Only rows in the left pane consume horizontal wheel input. Keep the
  // document and its long article out of the blocking wheel region.
  document.getElementById("pane-left")?.addEventListener(
    "wheel",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const region = target?.closest<HTMLElement>(
        "#pane-left [data-reader-outline],#pane-left .reader-explorer,#pane-left #bookmark-list",
      );
      const horizontal =
        event.shiftKey && Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (!region || !horizontal || (!event.shiftKey && Math.abs(event.deltaX) <= Math.abs(event.deltaY)))
        return;
      const id =
        region.id === "bookmark-list"
          ? "bookmarks"
          : region.matches(".reader-explorer")
            ? "explorer"
            : "outline";
      choose(id);
      if (snapshot?.provider !== selected) paint();
      const box = region.getBoundingClientRect();
      const distance = horizontal * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.width : 1);
      if (interaction.resizeBy(distance / 5)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    { signal, passive: false, capture: true },
  );
  // 侧栏区域够不到地图手柄，原地横向拖动即调缩放，与手柄横拖同向同速。
  // 书签卡片自带横向拖出手势，交互控件也各有拖动语义，都不接管。
  let zoomDrag: { id: number; x: number; y: number; region: HTMLElement; zooming: boolean } | null = null;
  const endZoomDrag = () => {
    const drag = zoomDrag;
    zoomDrag = null;
    if (!drag?.zooming) return;
    delete drag.region.dataset.minimapZooming;
    // 拖动结束时落下的 click 不能再触发目录跳转；没有 click 跟随时下一轮即撤销。
    const swallow = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => removeEventListener("click", swallow, true), 0);
  };
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType !== "mouse" || event.button !== 0 || !event.isPrimary) return;
      const target = event.target instanceof Element ? event.target : null;
      if (
        !target ||
        target.closest(
          "[data-bookmark-id],.reader-sash,input,textarea,select,[role=slider],[contenteditable=true]",
        )
      )
        return;
      const region = target.closest<HTMLElement>(
        "#pane-left [data-reader-outline],#pane-left .reader-explorer,#pane-left #bookmark-list",
      );
      if (region)
        zoomDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, region, zooming: false };
    },
    { signal, capture: true, passive: true },
  );
  document.addEventListener(
    "pointermove",
    (event) => {
      const drag = zoomDrag;
      if (!drag || event.pointerId !== drag.id) return;
      if (!(event.buttons & 1)) return endZoomDrag();
      const dx = event.clientX - drag.x,
        dy = event.clientY - drag.y;
      if (!drag.zooming) {
        if (Math.hypot(dx, dy) <= 6) return;
        if (Math.abs(dx) <= Math.abs(dy) * 1.5) {
          zoomDrag = null;
          return;
        }
        drag.zooming = true;
        drag.region.dataset.minimapZooming = "";
        getSelection()?.removeAllRanges();
        choose(
          drag.region.id === "bookmark-list"
            ? "bookmarks"
            : drag.region.matches(".reader-explorer")
              ? "explorer"
              : "outline",
        );
        if (snapshot?.provider !== selected) paint();
      }
      event.preventDefault();
      // 按下时还分不清是选字还是缩放；一旦判定为缩放，就清掉沿途扩出的选区。
      getSelection()?.removeAllRanges();
      interaction.resizeBy(dx);
      drag.x = event.clientX;
      drag.y = event.clientY;
    },
    { signal, capture: true, passive: false },
  );
  for (const type of ["pointerup", "pointercancel"])
    document.addEventListener(
      type,
      (event) => {
        if (zoomDrag && (event as PointerEvent).pointerId === zoomDrag.id) endZoomDrag();
      },
      { signal, capture: true },
    );
  for (const type of ["dragstart", "selectstart"])
    document.addEventListener(
      type,
      (event) => {
        if (zoomDrag?.zooming) event.preventDefault();
      },
      { signal, capture: true },
    );
  addEventListener(
    "wheel",
    (event) => {
      if (!event.defaultPrevented && !element.contains(event.target as Node)) interaction.follow();
    },
    { signal, passive: true },
  );
  document.addEventListener(
    "visibilitychange",
    () => {
      if (!document.hidden) schedule();
    },
    { signal },
  );
  function reset(next: string, provider: LiveProvider, camera: any, allowPreparation: boolean) {
    const started = performance.now();
    preparation.abort();
    sourceReads.clear();
    preparation = new AbortController();
    epoch++;
    const same = key.startsWith(selected + "/");
    key = next;
    if (same && provider.layout && provider.reuseLayout !== false) {
      // Prefetched DOM can be rebuilt later; only the displayed band participates
      // in this synchronous layout transition.
      for (const [id, saved] of fragments) {
        const row = provider.row?.(id),
          top = provider.position?.(id) ?? saved.top,
          height = row?.height ?? saved.height;
        const reusable =
          row?.exact &&
          saved.fragment.preparedIdentity &&
          provider.preparedIdentity?.(row) === saved.fragment.preparedIdentity;
        const outside = top + height < camera.from || top > camera.to;
        // Same immutable prefetched trees survive a palette switch, detached from
        // painting. Keep the existing finite camera guard band, not visit history.
        if (
          (provider.row && !row) ||
          // Detached prefetch has no current pixels and cannot be measured in
          // its new environment. A removed plane still owns its visible trees.
          (!reusable && !saved.fragment.element.parentElement) ||
          (outside &&
            (!reusable || top + height < camera.from - camera.span || top > camera.to + camera.span))
        ) {
          saved.fragment.dispose();
          fragments.delete(id);
        }
      }
      const reflow: ReadingLiveFragment[] = [],
        batch = document.createDocumentFragment();
      for (const [id, saved] of fragments) {
        const row = provider.row?.(id);
        const nativeResize =
          selected === "document" &&
          snapshot?.nativeOnly &&
          !saved.dirty &&
          !saved.stale &&
          saved.rowRevision === provider.rowRevision?.(id);
        saved.refreshLayout = false;
        // Immutable native payloads include markup and exact box metadata. Palette
        // changes often select the same payload; inherited colors update the
        // existing tree without cloning, reattaching styles or redoing its layout.
        if (
          row?.exact &&
          saved.fragment.preparedIdentity &&
          provider.preparedIdentity?.(row) === saved.fragment.preparedIdentity
        ) {
          saved.dirty = false;
          saved.stale = false;
          continue;
        }
        if (!allowPreparation) {
          // Mobile browser chrome can change the viewport during a drag.
          // Reflow content already on screen in the new environment. Hiding
          // those live rows until the next cold batch flashes an empty map.
          if (
            !saved.dirty &&
            !saved.stale &&
            saved.fragment.element.parentElement === plane &&
            !containsLayoutOwner(saved.fragment.element, ASYNC_LAYOUT_SELECTOR)
          )
            reflow.push(saved.fragment);
          else if (nativeResize) saved.refreshLayout = true;
          else saved.dirty = true;
          continue;
        }
        const exact = row?.exact && provider.bootstrap?.(row, saved.fragment);
        if (exact && (exact === saved.fragment || !exact.element.querySelector("img"))) {
          for (const name of ["--font-scale", "--code-font-scale", "--dsl-font-scale"])
            exact.element.style.removeProperty(name);
          const top = provider.position?.(id) ?? saved.top;
          exact.element.dataset.minimapAddress = id;
          exact.element.style.top = top - exact.origin + "px";
          if (exact !== saved.fragment) {
            batch.append(exact.element);
            saved.fragment.dispose();
          }
          fragments.set(id, {
            fragment: exact,
            top,
            height: exact.height,
            dirty: false,
            rowRevision: provider.rowRevision?.(id),
          });
        } else {
          if (exact) exact.dispose();
          reflow.push(saved.fragment);
          const asynchronous = !!containsLayoutOwner(saved.fragment.element, ASYNC_LAYOUT_SELECTOR);
          saved.refreshLayout = !!nativeResize && asynchronous;
          saved.dirty = !nativeResize && asynchronous;
        }
      }
      if (batch.childNodes.length) plane.append(batch);
      if (!plane.isConnected) themeBody.append(plane);
      const layoutStarted = performance.now();
      if (reflow.length) provider.layout(reflow);
      record("native-layout", {
        count: reflow.length,
        ms: performance.now() - layoutStarted,
        prepareMs: layoutStarted - started,
      });
      for (const saved of fragments.values()) saved.height = saved.fragment.height;
    } else {
      for (const [id, saved] of [...fragments]) {
        const row = same ? provider.row?.(id) : undefined,
          ready = allowPreparation && row?.bootstrapReady?.() ? provider.bootstrap?.(row) : null;
        if (ready === saved.fragment && row) {
          // A native disclosure has already updated and measured this exact
          // live tree in its plane. Reparenting it here would discard that
          // browser layout and force the complete band to lay out again.
          saved.top = row.top;
          saved.height = ready.height;
          saved.dirty = saved.stale = false;
          ready.element.style.top = row.top - ready.origin + "px";
          continue;
        }
        saved.fragment.dispose();
        fragments.delete(id);
        if (ready && row) {
          ready.element.dataset.minimapAddress = id;
          ready.element.style.top = row.top - ready.origin + "px";
          plane.append(ready.element);
          fragments.set(id, {
            fragment: ready,
            top: row.top,
            height: ready.height,
            rowRevision: provider.rowRevision?.(id),
          });
        }
      }
      if (!fragments.size) plane.replaceChildren();
    }
    const commitStarted = performance.now();
    const geometryChanged = !!(
      same &&
      provider.row &&
      provider.commit?.(
        [...fragments].flatMap(([id, saved]) => {
          const row = provider.row!(id);
          return row?.height && !saved.dirty ? [{ row, fragment: saved.fragment }] : [];
        }),
      )
    );
    record("layout", { key, ms: performance.now() - started, commitMs: performance.now() - commitStarted });
    return geometryChanged;
  }
  // One confirmed missing file can serve many non-adjacent rows. Scrolling
  // the miniature must not turn each one into a fresh range + reload pair.
  // This is local to the mirror, never a negative cache for reader demand.
  const missingFiles = new Set<string>();
  const shardFile = (root: HTMLElement) => {
    const file = root.dataset.shardFile;
    return file ? new URL(file, document.baseURI).href.split("#")[0] : "";
  };
  addEventListener(
    "airi:resource-unavailable",
    (event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.reason === "missing" && detail.url) missingFiles.add(detail.url);
    },
    { signal },
  );
  for (const event of ["online", "compiler:patch-committed"])
    addEventListener(
      event,
      () => {
        missingFiles.clear();
        schedule();
      },
      { signal },
    );
  document.addEventListener(
    "airi:content-materialized",
    (event) => {
      const root = (event as CustomEvent).detail?.root;
      if (missingFiles.size && root instanceof HTMLElement && missingFiles.delete(shardFile(root)))
        schedule();
    },
    { capture: true, signal },
  );
  const blockedShard = (root: HTMLElement) =>
    root.hasAttribute("data-shard-unreachable") ||
    (missingFiles.size > 0 && missingFiles.has(shardFile(root)));
  // Deferred headings share a directory. A failed lookup leaves a readable
  // text title; let the foreground retry it before requesting rich previews.
  const headingsUnavailable = () =>
    document.getElementById("airi-rich-headings")?.hasAttribute("data-heading-unavailable");
  document.addEventListener("airi:rich-heading-mounted", schedule, { signal });
  const blockedSource = ({ root }: Row) =>
    (headingsUnavailable() && root.querySelector("[data-rich-heading-placeholder]")) ||
    blockedShard(root) ||
    (!root.hasAttribute("data-shard") &&
      [...root.querySelectorAll<HTMLElement>("[data-shard]")].some(blockedShard));
  async function prepare(
    rows: Row[],
    provider: LiveProvider,
    version: number,
    pixelBudget: number,
    urgent = new Set<string>(),
  ) {
    if (preparing || !rows.length || host.readingPending?.()) return;
    if (
      provider.prefetchSource &&
      (missingFiles.size ||
        headingsUnavailable() ||
        document.getElementsByClassName("content-shard-offline").length)
    ) {
      rows = rows.filter((row) => !blockedSource(row));
      if (!rows.length) return;
    }
    preparing = true;
    const urgentCommit = urgent.size > 0,
      startedInput = inputRevision;
    const lifetime = AbortSignal.any([signal, preparation.signal]);
    const useSourceReads = urgentCommit && provider.prefetchSource;
    if (useSourceReads) sourceReads.retryFailures();
    const ready: { row: Row; fragment: ReadingLiveFragment; ms: number; rowRevision?: number }[] = [];
    const buffered = new Map<string, { fragment: ReadingLiveFragment; ms: number }>();
    // The queued rows were read together. A later batch result must carry
    // that input revision, even if the provider changes while it is preparing.
    const rowRevisions =
      provider.rowRevision && new Map(rows.map(({ id }) => [id, provider.rowRevision!(id)]));
    const initialBand = new Set(fineBand),
      owner = {
        version,
        band: initialBand,
        rows: new Set(rows.map((row) => row.id)),
        input: startedInput,
        working: undefined as string | undefined,
      };
    activePreparation = owner;
    let batchStarted: number,
      committed = false,
      failed = false,
      pixels = 0,
      count = 0,
      firstVisible = false,
      replan = false;
    const currentBand = () => {
      if (version !== epoch || lifetime.aborted || typographyPending || provider.id !== selected) return null;
      const current = fineBand;
      if (!current.size || ![...current].some((id) => initialBand.has(id))) {
        replan = true;
        return null;
      }
      // Finish usable current pixels before choosing the newly exposed rows.
      // Their arrival changes the next batch, not this layout's validity.
      if ([...current].some((id) => !initialBand.has(id))) replan = true;
      return current;
    };
    const commitReady = () => {
      lifetime.throwIfAborted();
      const band = currentBand();
      if (!band) return false;
      if (!ready.length) return true;
      for (let i = ready.length - 1; i >= 0; i--) {
        const item = ready[i],
          id = item.row.id;
        if (
          (!urgentCommit || band.has(id)) &&
          provider.rowVisible?.(id) !== false &&
          provider.row?.(id)?.height !== 0 &&
          item.rowRevision === provider.rowRevision?.(id) &&
          item.fragment.syncView?.() !== false
        )
          continue;
        const [obsolete] = ready.splice(i, 1);
        obsolete.fragment.dispose();
        owner.rows.delete(obsolete.row.id);
        replan = true;
      }
      const resized = ready.filter(({ fragment }) => fragment.viewFlowChanged);
      if (resized.length) {
        provider.layout?.(resized.map(({ fragment }) => fragment));
        for (const { fragment } of resized) fragment.viewFlowChanged = false;
      }
      provider.commit?.(ready);
      const batch = document.createDocumentFragment();
      let size = 0;
      try {
        while (ready.length) {
          const { row, fragment, ms, rowRevision } = ready[0],
            top = provider.position?.(row.id) ?? row.top;
          for (const name of ["--font-scale", "--code-font-scale", "--dsl-font-scale"])
            fragment.element.style.removeProperty(name);
          fragment.element.dataset.minimapAddress = row.id;
          fragment.element.style.top = top - fragment.origin + "px";
          fragment.element.style.visibility = "";
          const outside = setFragmentPaint(fragment, top, lastCamera, false);
          if (outside) fragment.element.remove();
          else batch.append(fragment.element);
          const previous = fragments.get(row.id);
          fragments.set(row.id, { fragment, top, height: fragment.height, rowRevision });
          ready.shift();
          owner.rows.delete(row.id);
          committed = true;
          size++;
          previous?.fragment.dispose();
          record("fragment", { id: row.id, ms, height: fragment.height, expected: row.height });
        }
      } finally {
        plane.append(batch);
        if (size) {
          delete element.dataset.mapError;
          element.dataset.minimapFragments = String(fragments.size);
          record("commit", { count: size });
          // Adopt ready fragments on the same presentation tick as any queued
          // scroll or layout update. A native commit must not also bootstrap
          // the next unprepared band before presenting the current picture.
          nativePaintPending = true;
          schedule();
        }
      }
      lifetime.throwIfAborted();
      return !!currentBand();
    };
    try {
      await afterPaint(lifetime);
      batchStarted = performance.now();
      for (let index = 0; index < rows.length; index++) {
        let row = rows[index];
        lifetime.throwIfAborted();
        const band = currentBand();
        if (!band) break;
        // An idle pass can outlive the next scroll event. Let the work it has
        // already acquired finish; hold further layout outside the camera.
        if (!urgentCommit && !band.has(row.id) && (interaction.active || prefetchWait() > 0)) break;
        // Newly available directory rows extend demand without revoking the
        // native rows this batch already prepared. Consume that finite buffer
        // while it still belongs to the current band, then choose new work.
        if (replan && committed && !buffered.size) break;
        if (urgentCommit && !band.has(row.id)) {
          urgent.delete(row.id);
          owner.rows.delete(row.id);
          continue;
        }
        if (!needsPreparation(row.id)) {
          owner.rows.delete(row.id);
          continue;
        }
        // Source demand revokes admission, not work already acquired by this
        // finite batch. Its still-current buffered results may finish normally.
        if (!buffered.has(row.id) && host.readingPending?.()) break;
        if (useSourceReads) {
          // Resolve source latency concurrently, but stage just one native
          // layout at a time. A cold heading must not hold ready neighbors.
          const next = await sourceReads.next(
            rows,
            index,
            provider,
            (candidate) => {
              return (
                !host.readingPending?.() &&
                band.has(candidate.id) &&
                !!needsPreparation(candidate.id) &&
                (!(missingFiles.size || headingsUnavailable()) || !blockedSource(candidate))
              );
            },
            lifetime,
            firstVisible && committed && !interaction.active,
          );
          const current = currentBand();
          if (!current || host.readingPending?.()) break;
          if (current.has(rows[next].id) && next !== index) {
            row = rows.splice(next, 1)[0];
            rows.splice(index, 0, row);
          }
          if (!current.has(row.id)) {
            urgent.delete(row.id);
            owner.rows.delete(row.id);
            continue;
          }
          sourceReads.release(row.id);
          // A speculative read may just have confirmed this pack is absent.
          if ((missingFiles.size || headingsUnavailable()) && blockedSource(row)) {
            urgent.delete(row.id);
            owner.rows.delete(row.id);
            continue;
          }
        }
        owner.working = row.id;
        const started = performance.now();
        if (provider.prepareBatch && !buffered.has(row.id)) {
          const batch: Row[] = [];
          let extent = 0;
          for (let next = index; next < rows.length && batch.length < MAX_NATIVE_BATCH_ROWS - count; next++) {
            const candidate = rows[next];
            if (!needsPreparation(candidate.id) || (urgentCommit && !band.has(candidate.id))) continue;
            batch.push(candidate);
            extent += candidate.height + Math.max(0, candidate.gap);
            if (pixels + extent >= pixelBudget) break;
          }
          // The batch remains owned while any of its requested rows is still
          // observed. Pointer changes discard obsolete results below as usual.
          owner.working = undefined;
          const prepared = await provider.prepareBatch(batch, lifetime),
            ms = (performance.now() - started) / batch.length;
          for (let at = 0; at < batch.length; at++)
            buffered.set(batch[at].id, { fragment: prepared[at], ms });
          owner.working = row.id;
        }
        const rowRevision = rowRevisions?.get(row.id),
          prepared = buffered.get(row.id),
          fragment = prepared?.fragment ?? (await provider.prepare(row, lifetime)),
          elapsed = prepared?.ms ?? performance.now() - started;
        buffered.delete(row.id);
        fragment.element.style.visibility = "hidden";
        ready.push({ row, fragment, ms: elapsed, rowRevision });
        lifetime.throwIfAborted();
        const preparedBand = currentBand();
        if (!preparedBand) break;
        if (urgentCommit && !preparedBand.has(row.id)) {
          ready.pop()!.fragment.dispose();
          owner.rows.delete(row.id);
          owner.working = undefined;
          urgent.delete(row.id);
          replan = true;
          continue;
        }
        if (!fragment.element.isConnected && fragment.element.querySelector("img")) {
          stage.append(fragment.element);
          // Image decoding needs a connected stage. Text-only cached fragments can
          // enter the committed plane together, avoiding repeated style invalidation.
          await decodeReadingImages(fragment.element, lifetime, false, true);
        }
        owner.working = undefined;
        lifetime.throwIfAborted();
        const visible = currentBand();
        if (!visible) break;
        pixels += fragment.height + Math.max(0, row.gap);
        count++;
        // Do not keep a usable current picture hidden behind the rest of its band.
        // Subsequent fragments share the existing frame-sized commit batches.
        const presentFirst = !firstVisible && visible.has(row.id);
        if (presentFirst) {
          if (!commitReady()) break;
          firstVisible = true;
        }
        if (urgent.size) {
          urgent.delete(row.id);
          if (!urgent.size) break;
        }
        if (pixels >= pixelBudget || count >= MAX_NATIVE_BATCH_ROWS) break;
        if (presentFirst || performance.now() - batchStarted > 8) {
          if (!commitReady()) break;
          await afterPaint(lifetime);
          batchStarted = performance.now();
          lifetime.throwIfAborted();
          if (!currentBand()) break;
        }
      }
      if (ready.length && currentBand()) {
        if (!urgentCommit) await afterPaint(lifetime);
        commitReady();
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        replan = true;
      } else if (!lifetime.aborted) {
        failed = true;
        currentBand();
        record("error", { error: String(error) });
        element.dataset.mapError = String(error);
      }
    } finally {
      for (const { fragment } of ready) fragment.dispose();
      for (const { fragment } of buffered.values()) fragment.dispose();
      if (activePreparation === owner) activePreparation = undefined;
      preparing = false;
      if ((committed && !failed) || replan || version !== epoch) schedule();
    }
  }
  function setFragmentPaint(fragment: ReadingLiveFragment, top: number, camera: any, hidden: boolean) {
    const outside = hidden || (camera && (top + fragment.height < camera.from || top > camera.to));
    // This suppresses only off-screen mirror layout. Its committed geometry is
    // already known; the real reader is never clipped or size-constrained here.
    const value = outside ? "hidden" : "visible";
    if (fragment.element.style.contentVisibility !== value)
      fragment.element.style.setProperty("content-visibility", value, "important");
    if (outside)
      fragment.element.style.containIntrinsicSize = "auto " + (fragment.height + fragment.origin) + "px";
    else if (camera) host.mirror.paintSubflows(fragment, camera.from - top, camera.to - top);
    return !!outside;
  }
  type Camera = ReturnType<typeof interaction.camera>;
  function positionCamera(next: ReadingSurfaceSnapshot, camera: Camera) {
    const x = (next.width * (1 - camera.zoomX)) / 2;
    const scaleX = (next.width * camera.zoomX) / next.sourceWidth;
    plane.style.transform = `translate3d(${x}px,${-camera.from * camera.scale}px,0) scale(${scaleX},${camera.scale})`;
    paintMinimapHandle(handle, range, camera);
    handle.dataset.readerSurface = selected;
    element.dataset.mapFrom = String(camera.from);
    element.dataset.mapTo = String(camera.to);
    element.dataset.mapSpan = String(camera.span);
  }
  function publishFrame(surface: ReadingSurfaceSnapshot, camera: Camera) {
    dispatchEvent(new CustomEvent("airi:minimap-frame", { detail: { surface, camera } }));
    dispatchEvent(
      new CustomEvent("airi:minimap-present", {
        detail: { surface, camera, detail: element.dataset.minimapDetail },
      }),
    );
  }
  function paint(_time?: number, bootstrap = true) {
    bootstrap &&= !nativePaintPending;
    nativePaintPending = false;
    const settle = READER_SCROLL_SETTLE_MS - (performance.now() - lastDocumentScroll);
    const scrollingReader = selected === "document" && !interaction.active && settle > 0;
    if (scrollingReader) {
      clearTimeout(prefetchTimer);
      prefetchTimer = setTimeout(schedule, settle + 1);
    }
    const allowPreparation = !scrollingReader && !nativeZoomTimer && !host.readingPending?.();
    const queuedMs =
      traceFrames && _time !== undefined && frameQueuedAt !== undefined
        ? performance.now() - frameQueuedAt
        : 0;
    frameQueuedAt = undefined;
    frame = 0;
    if (signal.aborted || typographyPending) return;
    // Pinch panning frequently takes the fixed map outside the visible screen.
    // Retain its last camera and mirror until the browser exposes it again.
    if (viewportWasMagnified && !interaction.active) {
      const visible = intersectViewport(element.getBoundingClientRect());
      if (visible.right <= visible.left || visible.bottom <= visible.top) return;
    }
    applyViewUpdates(allowPreparation);
    syncStyles();
    // The shell fixes the map box size. Reuse it while updating mirror DOM
    // and layer styles so those writes can reach layout together.
    const mapWidth = element.clientWidth;
    const mapHeight = Math.max(0, element.clientHeight - interaction.controlsHeight);
    if (!mapWidth || !mapHeight) {
      if (interaction.active) interaction.cancel();
      if (fineBand.size) {
        fineBand.clear();
        sourceReads.clear();
        preparation.abort();
        preparation = new AbortController();
        epoch++;
      }
      return;
    }
    if (selected === "context" && host.surface.current() !== "context") {
      if (interaction.active) interaction.cancel();
      choose(host.surface.current());
      return;
    }
    const provider = providers.get(selected);
    const initialSnapshot = provider?.snapshot(mapWidth, mapHeight);
    if (!provider || !initialSnapshot) {
      if (interaction.active) interaction.cancel();
      if (snapshot || fineBand.size) {
        preparation.abort();
        sourceReads.clear();
        preparation = new AbortController();
        epoch++;
        fineBand.clear();
      }
      snapshot = null;
      // Null withdraws this source's pixels and navigation, not its residency.
      // Retained bands are revalidated against a fresh non-null snapshot on
      // return. Pending tiles/rows with valid geometry never enter this branch.
      plane.remove();
      overview.suspend();
      lastCamera = undefined;
      canvas.style.display = "none";
      surface.style.visibility = "hidden";
      handle.hidden = true;
      pictureReady = false;
      waiting.hide();
      element.style.clipPath = "";
      element.dataset.mapState = "empty";
      element.dataset.minimapDetail = "empty";
      if (traceFrames && (coveragePeriod?.provider !== selected || coveragePeriod.state !== "empty")) {
        const now = performance.now(),
          previous = coveragePeriod;
        coveragePeriod = { provider: selected, state: "empty", since: now };
        pictureDiagnostic = "";
        record("picture", {
          provider: selected,
          ready: false,
          pixels: false,
          reason: "surface-unavailable",
          coverage: {
            state: "empty",
            covered: 0,
            total: 0,
            since: now,
            ...(previous
              ? {
                  previous: {
                    provider: previous.provider,
                    state: previous.state,
                    durationMs: now - previous.since,
                  },
                }
              : {}),
          },
        });
      }
      return;
    }
    handle.hidden = false;
    element.dataset.mapState = "ready";
    let next: ReadingSurfaceSnapshot = { ...initialSnapshot, touchNavigation: touch.matches };
    if (presentationSource !== next.sourceIdentity) {
      key = "";
      overview.retire(selected);
      presentationSource = next.sourceIdentity;
    }
    const previous = snapshot;
    snapshot = next;
    stage.style.width = next.sourceWidth + "px";
    if (key !== selected + "/" + next.profile) {
      // Media conditions and provider switches can change inherited metrics
      // without mutating an attribute on the article's ancestors.
      syncEnvironment();
      const geometryChanged = reset(
        selected + "/" + next.profile,
        provider,
        interaction.camera(next),
        allowPreparation,
      );
      if (geometryChanged) {
        next = { ...(provider.snapshot(mapWidth, mapHeight) ?? next), touchNavigation: touch.matches };
        snapshot = next;
      }
    }
    if (!plane.isConnected) themeBody.append(plane);
    const hiddenRow = (id: string) => provider.rowVisible?.(id) === false || provider.row?.(id)?.height === 0;
    if (provider.rowRevision)
      for (const [id, saved] of fragments) {
        const revision = provider.rowRevision(id);
        if (saved.rowRevision === revision) continue;
        if (revision === undefined && !provider.row?.(id)) {
          saved.fragment.dispose();
          fragments.delete(id);
        } else saved.dirty = true;
      }
    let camera = interaction.camera(next);
    // Between row boundaries a scroll only moves two layers. Keep subflows
    // inside a tall row in sync without detaching or laying out the other rows.
    if (
      selected === "document" &&
      next.nativeOnly &&
      !detailIncomplete &&
      (scrollingReader ||
        (interaction.controller.press?.followScroll && interaction.controller.press.axis === "vertical")) &&
      previous?.sourceIdentity === next.sourceIdentity &&
      previous?.profile === next.profile &&
      previous.revision === next.revision &&
      previous.height === next.height &&
      lastCamera?.span === camera.span &&
      lastCamera.zoomX === camera.zoomX &&
      lastCamera.height === camera.height &&
      lastCamera.width === camera.width
    ) {
      const rows = provider.range(camera.from, camera.to);
      if (
        rows.length === fineBand.size &&
        rows.every(({ id }) => fineBand.has(id) && !needsPreparation(id))
      ) {
        for (const { id, top } of rows) {
          host.mirror.paintSubflows(fragments.get(id)!.fragment, camera.from - top, camera.to - top);
        }
        lastCamera = camera;
        positionCamera(next, camera);
        publishFrame(next, camera);
        return;
      }
    }
    // Directories have no runtime far-pixel producer. Their current camera must
    // therefore retain its native rows when no delivered overview matches the
    // viewport, scale or live state. The existing async preparation still yields
    // between batches; article/source and large result panes keep local windows.
    const completeSidebar =
      selected === "outline" ||
      selected === "explorer" ||
      ((selected === "right" || selected === "context") && (provider.nativeCount?.() ?? Infinity) <= 256);
    lastCamera = camera;
    let painted: MinimapPaintCoverage | null,
      shown = false,
      projectedBaseline = false,
      baselinePending = false,
      distant = false,
      nativeHoles = new Set<string>();
    let center = 0,
      nativeSpan = 0,
      nativeFrom = 0,
      nativeTo = 0,
      boundedFar = false,
      retainedHoles: Set<string> | undefined,
      workRows: Row[] = [];
    const currentRows = (from: number, to: number, required?: ReadonlySet<string>) =>
      provider.range(from, to, required);
    const nativeWindow = () => {
      // A wide content column can make the minimum aspect-ratio span equal the
      // entire document. That is still a far view at subpixel text density; a
      // ratio against the already-clamped minimum would keep every DOM row live.
      distant =
        camera.span > camera.nativeSpan * 2.5 ||
        (camera.scale < 0.05 && Math.abs(camera.span - camera.total) < 1 / 64);

      center = next.viewportTop + next.viewportHeight / 2;
      // A native-only camera already bounds its span at the source. There is
      // no tile layer to fill the ends when the whole article fits on screen.
      boundedFar = distant && !completeSidebar && !next.nativeOnly;
      // An aspect-ratio minimum can itself cover the whole page. Reuse the far
      // density boundary to keep precise DOM work local even in that case.
      const nearSpan = boundedFar
        ? Math.min(camera.minSpan, Math.max(next.viewportHeight, camera.height / 0.05))
        : camera.minSpan;
      nativeSpan = completeSidebar ? camera.span : Math.min(camera.span * 2, nearSpan * 4);
      nativeFrom = completeSidebar
        ? camera.from
        : Math.max(0, Math.min(next.total - nativeSpan, center - nativeSpan / 2));
      nativeTo = completeSidebar ? camera.to : Math.min(next.total, nativeFrom + nativeSpan);
    };
    const chooseDetail = () => {
      nativeWindow();
      const prebuilt = provider.overview?.(camera.from, camera.to);
      projectedBaseline = Boolean(prebuilt);
      baselinePending = provider.pendingOverview?.() === true;
      nativeHoles = new Set<string>(prebuilt?.native ?? []);

      const nextDetailCamera = [
        selected,
        next.profile,
        camera.from,
        camera.span,
        camera.width,
        camera.height,
      ].join("/");
      if (nextDetailCamera !== detailCamera) lastCameraMove = performance.now();
      overview.warm(prebuilt, camera, nextDetailCamera);
      // A decoder finishing, an idle prefetch, or an unrelated reader-layout event
      // cannot replace a complete native picture while the reader is observing it.
      // Reconsider detail for a changed display camera/profile or explicit input
      // (including a drag clamped at full fit). An incomplete first picture may
      // still acquire its missing content.
      const reconsider =
        nextDetailCamera !== detailCamera || inputRevision !== detailInput || detailIncomplete;
      let pixels =
        reconsider || detailShown ? overview.paint(canvas, prebuilt, camera, nextDetailCamera) : null;
      if (provider.paintMissing) {
        pixels = provider.paintMissing(canvas, camera, interaction.active, pixels, {
          from: Math.max(camera.from, nativeFrom),
          to: Math.min(camera.to, nativeTo),
          coverage: [...fragments].flatMap(([id, saved]) => {
            if (saved.dirty || saved.stale || hiddenRow(id)) return [];
            const top = provider.position?.(id) ?? saved.top;
            return [{ from: top, to: top + saved.fragment.height }];
          }),
        });
        // A projected baseline can finish all of its retained intervals while
        // changed owners are still holes. Retire their native work only when
        // actual pixels cover this camera, including those missing intervals.
        if (pixels && coveredMinimapSpan(camera, pixels.coverage) >= camera.to - camera.from)
          nativeHoles.clear();
      }
      shown = pixels?.complete === true;
      detailCamera = nextDetailCamera;
      detailInput = inputRevision;
      detailShown = shown;
      return pixels;
    };
    const nativeRows = (): Row[] => {
      if (baselinePending) return [];
      // A partial authenticated baseline still owns its unchanged regions.
      // Missing image tiles stay with their decoder; only declared appearance
      // holes require native reading trees, even before all pixels are ready.
      if (!shown && !projectedBaseline) return currentRows(camera.from, camera.to);
      if (!nativeHoles.size) return [];
      return currentRows(camera.from, camera.to, nativeHoles).filter((row) => nativeHoles.has(row.id));
    };
    const chooseWork = (visible: Row[]) => {
      retainedHoles = undefined;
      if (baselinePending) {
        // Geometry pages can arrive after a valid native unit has started.
        // Let that finite owned batch finish; projection arrival chooses the
        // next real holes without turning this wait into all-camera demand.
        workRows = [];
        return;
      }
      if (
        boundedFar &&
        projectedBaseline &&
        !provider.paintMissing &&
        visible.length <= MAX_NATIVE_BATCH_ROWS &&
        visible.some((row) => row.top + row.height < nativeFrom || row.top > nativeTo) &&
        visible.reduce((total, row) => total + row.height, 0) <= nativeSpan
      ) {
        // Sparse holes in a delivered overview fit the usual native budget,
        // even when their visible pixels lie far from the reading position.
        // Retain valid mirrors across nearby camera changes. Lay out new
        // distant rows only after the tiles arrive and the reader settles.
        retainedHoles = new Set(visible.map((row) => row.id));
      }
      // Reader chrome can keep moving while the map camera stays put.
      const completeSparseHoles =
        retainedHoles && shown && !interaction.active && prefetchWait(lastCameraMove) <= 0;
      workRows =
        (shown || projectedBaseline) && !nativeHoles.size
          ? []
          : boundedFar && !completeSparseHoles
            ? currentRows(nativeFrom, nativeTo, shown || projectedBaseline ? nativeHoles : undefined).filter(
                (row) => (!shown && !projectedBaseline) || nativeHoles.has(row.id),
              )
            : visible;
      ownFineBand(workRows, provider);
    };
    painted = chooseDetail();
    let visibleRows = nativeRows();
    chooseWork(visibleRows);
    // Cold synchronous bootstrap belongs to a new input/profile. Native units
    // already reconciled by this disclosure are ready committed work and must
    // rejoin the plane in the same publication, including projection discard.
    // The remaining band stays in the bounded asynchronous preparation loop.
    const booting = document.documentElement.classList.contains("is-booting"),
      coldBootstrap =
        allowPreparation && bootstrap && (bootstrapInput !== inputRevision || bootstrapKey !== key);
    // During a touch drag the destination shard may still be loading. Already
    // available native rows can fill the new band within the same paint budget.
    const showReadyRows =
      allowPreparation ||
      (selected === "document" &&
        next.nativeOnly &&
        next.touchNavigation &&
        (interaction.active || (!nativeZoomTimer && !host.readingPending?.())));
    if (
      !booting &&
      showReadyRows &&
      provider.bootstrap &&
      (coldBootstrap || workRows.some((row) => !fragments.has(row.id) && row.bootstrapReady?.()))
    ) {
      if (coldBootstrap) {
        bootstrapInput = inputRevision;
        bootstrapKey = key;
      }
      const initial = document.createDocumentFragment(),
        reflow: { row: Row; fragment: ReadingLiveFragment }[] = [],
        started = performance.now();
      const firstRows = next.nativeOnly
        ? [...workRows].sort(
            (a, b) => Math.abs(a.top + a.height / 2 - center) - Math.abs(b.top + b.height / 2 - center),
          )
        : workRows;
      for (const row of firstRows) {
        if (fragments.has(row.id) || (!coldBootstrap && !row.bootstrapReady?.())) continue;
        const fragment = provider.bootstrap(row);
        if (!fragment) continue;
        for (const name of ["--font-scale", "--code-font-scale", "--dsl-font-scale"])
          fragment.element.style.removeProperty(name);
        fragment.element.dataset.minimapAddress = row.id;
        fragment.element.style.top = row.top - fragment.origin + "px";
        if (fragment.viewFlowChanged || fragment.element.hasAttribute("data-minimap-needs-layout"))
          reflow.push({ row, fragment });
        initial.append(fragment.element);
        fragments.set(row.id, {
          fragment,
          top: row.top,
          height: fragment.height,
          rowRevision: provider.rowRevision?.(row.id),
        });
        // The remaining camera band goes through prepare() and yields between
        // commits. Cloning its whole DOM here stalls first reading and jumps.
        if (performance.now() - started >= 8) {
          // Continue ready native rows independently of a slow diagram or
          // image in the async queue. Keep the current frame budget intact.
          if (next.nativeOnly && allowPreparation) schedule();
          break;
        }
      }
      if (initial.childNodes.length) plane.append(initial);
      if (reflow.length) {
        provider.layout?.(reflow.map((entry) => entry.fragment));
        for (const { fragment } of reflow) fragment.viewFlowChanged = false;
        provider.commit?.(reflow);
        next = { ...(provider.snapshot(mapWidth, mapHeight) ?? next), touchNavigation: touch.matches };
        snapshot = next;
        camera = interaction.camera(next);
        lastCamera = camera;
        painted = chooseDetail();
        visibleRows = nativeRows();
        chooseWork(visibleRows);
        for (const [id, saved] of fragments) {
          saved.top = provider.position?.(id) ?? saved.top;
          saved.height = saved.fragment.height;
          saved.fragment.element.style.top = saved.top - saved.fragment.origin + "px";
          saved.fragment.element.removeAttribute("data-minimap-needs-layout");
        }
      }
    }
    const refreshedRows: { row: Row; fragment: ReadingLiveFragment }[] = [];
    if (allowPreparation)
      for (const [id, saved] of fragments) {
        if (!hiddenRow(id)) provider.refresh?.(id, saved.fragment);
        if (saved.fragment.viewFlowChanged) {
          const row = provider.row?.(id);
          if (row) refreshedRows.push({ row, fragment: saved.fragment });
        }
      }
    if (refreshedRows.length) {
      provider.layout?.(refreshedRows.map(({ fragment }) => fragment));
      if (provider.commit?.(refreshedRows)) schedule();
    }
    // Publish the new origins and all following positions together.
    for (const [id, saved] of fragments) {
      saved.height = saved.fragment.height;
      const top = provider.position?.(id) ?? saved.top;
      if (top !== saved.top || saved.fragment.viewFlowChanged) {
        saved.top = top;
        saved.fragment.element.style.top = top - saved.fragment.origin + "px";
      }
    }
    for (const { fragment } of refreshedRows) fragment.viewFlowChanged = false;
    decoration?.dispose();
    decoration =
      provider.decoration?.(
        camera.from,
        camera.to,
        [...fragments].flatMap(([id, saved]) =>
          saved.fragment.content &&
          !saved.stale &&
          !saved.dirty &&
          !hiddenRow(id) &&
          (!shown || nativeHoles.has(id)) &&
          saved.top < camera.to &&
          saved.top + saved.height > camera.from
            ? [{ element: saved.fragment.content, top: saved.top, height: saved.height }]
            : [],
        ),
        painted?.coverage ?? [],
      ) ?? null;
    if (decoration) plane.prepend(decoration.element);
    element.style.background = next.background ?? originalBackground;
    surface.style.height = camera.height + "px";
    canvas.style.height = camera.height + "px";
    canvas.style.transform = camera.zoomX > 1 ? `scaleX(${camera.zoomX})` : originalCanvasTransform;
    const clipped = Math.max(0, mapHeight - camera.height);
    // A short projection only paints part of the track. Its empty part is
    // still available to a finger dragging the current reading position.
    element.style.clipPath = !touch.matches && clipped > 1 / 64 ? "inset(0 0 " + clipped + "px 0)" : "";
    plane.style.width = next.sourceWidth + "px";
    positionCamera(next, camera);
    const missingRows = visibleRows.filter((row) => needsPreparation(row.id)),
      missing = missingRows.length;
    // Current-position coarse pixels bridge only a missing near band. They do
    // not own native rows, hide arriving fragments, or mark native work complete.
    const underlay =
      !distant &&
      !painted?.coverage.length &&
      missing > 0 &&
      overview.underlay(canvas, provider.overview?.(camera.from, camera.to), camera);
    const coverage = [...(painted?.coverage ?? [])];
    canvas.style.display = coverage.length || underlay ? "block" : "none";
    surface.style.visibility = shown && !nativeHoles.size && !decoration ? "hidden" : "visible";
    if (selected === "document") {
      let previous: { element: HTMLElement; layoutEnd: number; paintEnd: number } | undefined;
      for (const row of visibleRows) {
        const saved = fragments.get(row.id);
        if (!saved || saved.stale || saved.dirty || hiddenRow(row.id)) {
          previous = undefined;
          continue;
        }
        const marker = saved.fragment.element;
        // Use the source layout to recognize neighbors even when a mirror
        // wraps differently. Raster-backed views can skip intervening rows.
        const gap =
          previous && row.top - previous.layoutEnd <= row.gap + 1 / 64 ? saved.top - previous.paintEnd : 0;
        bridgeMinimapSectionGuides(marker, previous?.element, gap);
        previous = { element: marker, layoutEnd: row.top + row.height, paintEnd: saved.top + saved.height };
      }
    }
    for (const [id, saved] of fragments) {
      const hidden = !!saved.stale || !!saved.dirty || hiddenRow(id) || (!!shown && !nativeHoles.has(id));
      saved.fragment.element.style.visibility = hidden ? "hidden" : "";
      if (!hidden) {
        const from = Math.max(camera.from, saved.top),
          to = Math.min(camera.to, saved.top + saved.height);
        if (to > from) {
          coverage.push({ from, to });
          // A ready native fragment replaces this interval. Compositing its
          // translucent pixels over the same partial raster would double paint.
          if (painted?.coverage.length) {
            const dpr = devicePixelRatio || 1,
              context = canvas.getContext("2d")!;
            context.setTransform(dpr, 0, 0, dpr, 0, 0);
            context.clearRect(
              0,
              (from - camera.from) * camera.scale,
              camera.width,
              (to - from) * camera.scale,
            );
          }
        }
      }
      // A retained offscreen mirror has no pixels to contribute. Detaching it
      // also prevents inherited theme colors from restyling its entire tree.
      if (setFragmentPaint(saved.fragment, saved.top, camera, hidden)) saved.fragment.element.remove();
      else if (saved.fragment.element.parentElement !== plane) plane.append(saved.fragment.element);
    }
    const metadataReady =
      (shown && !nativeHoles.size) ||
      provider.ready?.(camera.from, camera.to, shown ? nativeHoles : undefined) !== false;
    // A decoded baseline must schedule its first paint even in the near view.
    // Metadata can be ready before its images; treating that empty frame as
    // complete prevents the tile decoder's ready callback from repainting it.
    detailIncomplete =
      !metadataReady || missing !== 0 || (projectedBaseline && !shown) || (boundedFar && !shown);
    pictureReady = !detailIncomplete;
    const covered = coveredMinimapSpan(camera, coverage);
    if (traceFrames) {
      latestPicture = {
        profile: key,
        provider: selected,
        committedAt: performance.now(),
        from: camera.from,
        to: camera.to,
        covered,
      };
      if (
        selected === "document" &&
        covered > 0 &&
        !paintMilestonePending &&
        (!firstLocalPaint || (!firstCompletePaint && covered >= camera.to - camera.from))
      ) {
        paintMilestonePending = true;
        void afterPaint(signal)
          .then(() => {
            paintMilestonePending = false;
            // Scrolling may replace the camera before this post-paint turn. The
            // latest composed native picture is what was presented; waiting for
            // the original camera to stop would miss real first pixels.
            const picture = latestPicture;
            if (
              signal.aborted ||
              !picture ||
              picture.profile !== key ||
              picture.provider !== "document" ||
              picture.covered <= 0
            )
              return;
            const { profile: _profile, ...detail } = picture;
            if (!firstLocalPaint) {
              firstLocalPaint = true;
              readingExperienceMilestone("map-first-local-painted", detail);
            }
            if (!firstCompletePaint && picture.covered >= picture.to - picture.from) {
              firstCompletePaint = true;
              readingExperienceMilestone("map-first-camera-painted", detail);
            }
          })
          .catch((error) => {
            paintMilestonePending = false;
            if (!signal.aborted) console.error("地图首次画面观察未完成", error);
          });
      }
    }
    if (traceFrames) {
      const coverageState =
          covered <= 0 ? "empty" : covered >= camera.to - camera.from ? "complete" : "partial",
        changedCoverage = coveragePeriod?.provider !== selected || coveragePeriod.state !== coverageState,
        previous = changedCoverage && coveragePeriod,
        now = performance.now(),
        diagnostic = [
          selected,
          next.profile,
          next.revision,
          shown,
          nativeHoles.size,
          metadataReady,
          missing,
          coverageState,
        ].join("/");
      if (changedCoverage) coveragePeriod = { provider: selected, state: coverageState, since: now };
      if (diagnostic !== pictureDiagnostic) {
        pictureDiagnostic = diagnostic;
        record("picture", {
          provider: selected,
          queuedMs,
          ready: pictureReady,
          pixels: shown,
          holes: nativeHoles.size,
          metadataReady,
          missing,
          unprepared: missingRows
            .slice(0, 6)
            .map(({ id, top, height }) => ({ id, top, height, scheduled: fineBand.has(id) })),
          nativeWindow: [nativeFrom, nativeTo],
          revision: next.revision,
          from: camera.from,
          to: camera.to,
          coverage: {
            state: coverageState,
            covered,
            total: camera.to - camera.from,
            since: coveragePeriod!.since,
            ...(previous
              ? {
                  previous: {
                    provider: previous.provider,
                    state: previous.state,
                    durationMs: now - previous.since,
                  },
                }
              : {}),
          },
        });
      }
    }
    // The first usable native picture ends initial loading. Filling its
    // remaining regions or density is ordinary background preparation.
    const progress = provider.preparationProgress?.();
    waiting.update(
      progress?.completed ?? covered,
      progress?.total ?? camera.to - camera.from,
      pictureReady || covered > 0,
    );
    // Geometry, available pixels and target-density completion are independent.
    // A cold interval never hides the scrollbar or another completed interval.
    handle.hidden = false;
    element.dataset.minimapDetail = pictureReady
      ? shown
        ? "overview"
        : "native"
      : coverage.length || underlay
        ? "partial"
        : "preparing";
    element.dataset.minimapLayout = "0";
    element.dataset.minimapMissing = String(missing);
    publishFrame(next, camera);
    // Complete pixels no longer depend on hidden DOM. Retain only the nearby
    // reading band before returning; the old early return kept every mirror
    // assembled during a cold near view alive after switching to the atlas.
    const pixelOnly = shown && !nativeHoles.size,
      retainFrom = pixelOnly ? next.viewportTop - next.viewportHeight * 2 : nativeFrom - nativeSpan,
      retainTo = pixelOnly ? next.viewportTop + next.viewportHeight * 3 : nativeTo + nativeSpan;
    for (const [id, saved] of fragments)
      if (
        !retainedHoles?.has(id) &&
        (pixelOnly || boundedFar || !shown || !nativeHoles.has(id)) &&
        (saved.top + saved.height < retainFrom || saved.top > retainTo)
      ) {
        saved.fragment.dispose();
        fragments.delete(id);
      }
    element.dataset.minimapFragments = String(fragments.size);
    savePresentation();
    if (booting || pixelOnly || !allowPreparation) return;
    const urgent = new Set(workRows.filter((row) => needsPreparation(row.id)).map((row) => row.id));
    if (!urgent.size) {
      const wait = prefetchWait(retainedHoles && shown ? lastCameraMove : lastActivity);
      if (interaction.active || wait > 0) {
        clearTimeout(prefetchTimer);
        prefetchTimer = setTimeout(schedule, Math.max(30, wait));
        return;
      }
    }
    const rows = boundedFar ? workRows : shown ? visibleRows : provider.range(nativeFrom, nativeTo);
    const pending = urgent.size ? rows.filter((row) => urgent.has(row.id)) : rows;
    // A tall diagram can straddle the reader even when its midpoint is far
    // away. Fill from its near edge before preparing more distant paragraphs.
    const distance = (row: Row) => Math.max(0, row.top - center, center - row.top - row.height);
    pending.sort((a, b) => distance(a) - distance(b));
    void prepare(
      pending,
      provider,
      epoch,
      urgent.size ? (boundedFar ? nativeSpan : camera.span) : Math.min(nativeSpan, camera.minSpan),
      urgent,
    );
  }
  const api = {
    audit: () => trace.slice(),
    get frame() {
      return { surface: snapshot, camera: lastCamera };
    },
    get gesture() {
      const p = interaction.controller.press;
      return p
        ? { axis: p.axis, x: p.lastX, y: p.lastY, startY: p.y, initial: p.initial, intent: p.intent }
        : null;
    },
    inspect() {
      if (!lastCamera) return [];
      return providers
        .get(selected)!
        .range(lastCamera.from, lastCamera.to)
        .map((row) => {
          const saved = fragments.get(row.id),
            element = saved?.fragment.element;
          return {
            id: row.id,
            exact: row.exact,
            top: row.top,
            height: row.height,
            source: saved ? row.root?.getBoundingClientRect().toJSON() : undefined,
            sourceStyle: row.root?.getAttribute("style"),
            pending: row.root?.hasAttribute("data-virtual-box-pending"),
            mounted: !row.root?.matches("[data-shard]") || !!row.root.childNodes.length,
            fragmentHeight: saved?.fragment.height,
            origin: saved?.fragment.origin,
            mirror: element?.getBoundingClientRect().toJSON(),
          };
        });
    },
    invalidate: schedule,
  };
  (window as any).__airiMinimapHost = api;
  signal.addEventListener(
    "abort",
    () => {
      cancelAnimationFrame(frame);
      hostResize.disconnect();
      clearTimeout(prefetchTimer);
      preparation.abort();
      sourceReads.clear();
      overview.dispose();
      waiting.dispose();
      fineBand.clear();
      activePreparation = undefined;
      delete element.dataset.minimapLayout;
      decoration?.dispose();
      savePresentation();
      for (const [id, value] of presentations) retirePresentation(id, value);
      surface.remove();
      handle.remove();
      canvas.style.display = "";
      canvas.style.height = originalCanvasHeight;
      canvas.style.transform = originalCanvasTransform;
      element.style.clipPath = originalClip;
      element.style.background = originalBackground;
      if ((window as any).__airiMinimapHost === api) delete (window as any).__airiMinimapHost;
    },
    { once: true },
  );
  schedule();
  dispatchEvent(new CustomEvent("airi:minimap-host", { detail: api }));
}
