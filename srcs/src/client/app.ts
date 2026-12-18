import { ownPointer } from "./overlay/pointer-ownership";
import { decodeInlinePayload } from "../shared/wire/inline-payload.mjs";
import { installArticleShell, readArticleShell } from "./reading/article-shell";
import { rememberShardContent } from "./reading/windows/shard-content";
import { playEnter } from "./reader/presence";
import {
  initDocumentVisualLayouts,
  prepareDocumentVisualLayouts,
  disposeDocumentVisualLayouts,
} from "./reading/layout/document-visual-layout";
import { initTypographyControls } from "./reader/preferences/reader-typography-controls";
import {
  headingAtReadingNode,
  createReadingPointLookup,
  exposedReadingHeading,
  readingHeadingBand,
} from "./reading/reading-location";
import { initDslMotion } from "./dsl/dsl-motion";
import { initReaderMedia } from "./reading/reader-media";
import { initSourceTabs } from "./source/source-tabs";
import { bindPointerGesture } from "./overlay/pointer-gesture";
import { initReaderWorkspace, initialWorkspace, documentHash } from "./reader/reader-workspace";
import { initReaderSidebar, readerNavigation, startTocPayload } from "./reader/reader-sidebar";
import { initChapterOutline } from "./reader/outline/chapter-outline";
import { activeReadingSurface, installDocumentSkip } from "./reader/reader-surface";
import { initReaderLayout, type ReaderLayout } from "./reader/reader-layout-media";
import {
  canDockOutline,
  readerPaneWidths,
  type PaneSide,
  type ReaderPanes,
} from "./reader/reader-pane-widths";
import { bindSearchMorph } from "./search/engine/morph";
import { initReviewDiff } from "./review/review-diff";
import { mirrorSwimlaneReadingFocus } from "./figures/swimlane-reading-focus";
import { clonePinnedHeader } from "./reading/layout/pinned-header-clone";
import { composedReader } from "./logical/composed-reader";
import { initBytelayoutInteractions } from "./figures/bytelayout-reading";
import { documentScrollPosition, documentScrollMaximum } from "./reading/document-scroll";
/**
 * app.ts —— 窗口外壳与阅读交互的装配入口（vanilla TS，esbuild 打包后内联进每页）。
 *
 * 单一 bundle 入口：把共享小工具（util.ts）、页内/全局搜索（search.ts）、
 * Ownership 附属连线（ownership-links.ts）、CV 识别框（reticle.ts）汇在一起。各模块只
 * 关心自己的 DOM 区域，通过 util.ts 的 $/lsGet/lsSet/LS/快捷键判断共享。
 *
 * 与 AppShell.tsx 的 DOM 契约（id）：
 *   #app #pane-left #pane-right #div-left #div-right #content-wrap
 *   #topbar #tb-restore #btn-left #btn-right #btn-theme #btn-mascot
 *   #btn-display #btn-toc-summary #btn-primary-symbols #btn-secondary-symbols #btn-toc-files #btn-hide
 *   #crumb-trail #progress #logo #reticle #rt-label
 *
 * 性能：拖动 = pointermove 记目标值 + rAF 每帧一次写 CSS 变量；
 * 拖动期间 .dragging-layout 关闭全部 transition；scrollspy 同样 rAF 合并。
 */

import { DEFAULTS } from "./reader/preferences/defaults";
import { initReadingTheme } from "./reading/reading-theme";
import { onReaderPreferencesResume } from "./reader/preferences/reader-preferences-resume";
import {
  initSectionFolds,
  revealAncestors,
  configureReaderNavigation,
  navigateToReadingTarget,
} from "./reading/windows/section-folds";
import {
  initReaderGeometry,
  notifyReaderLayout,
  readerGeometry,
  readerContentViewport,
  readerLayoutChangesGeometry,
} from "./reading/layout/reader-geometry";
import { initRightOverlay } from "./reader/right-overlay";
import { initReadingMap } from "./reading/reading-map";
import { initReaderPresentation } from "./reader/reader-presentation";
import { initCodeViews } from "./code/code-view-state";
import { initContextNavigation } from "./reader/navigation/context-navigation";
import { initReadingState } from "./reading/reading-state";
import { initReaderTypography } from "./reader/preferences/reader-typography";
import { initHeadingContainment } from "./reading/layout/heading-containment";
import { initMascotOpacity } from "./reader/preferences/mascot-opacity";
import { initSectionIndentControls } from "./reading/layout/section-indent-controls";
import { initRangeControls } from "./code/range-controls";
import {
  captureReadingAnchor,
  changeReadingPresentation,
  retainedReadingAnchor,
  trackViewportReadingAnchor,
  type ReadingAnchor,
} from "./reading/reading-anchor";
import { yieldReaderTask } from "./virtual/cooperative-yield";
import { SHORTCUTS, matches } from "./reader/shortcuts";
import {
  $,
  LS,
  lsGet,
  lsSet,
  isShortcutEditingTarget,
  consumePageShortcut,
  viewportTextNodeAt,
} from "./util";
import { initSearch, initGlobalSearch } from "./search/search";
import { defaultOptions, searchOptions } from "./search/ui/options";
import { bootCopy } from "../shared/reader/boot-copy";
import { presentation } from "../shared/reader/reader-presentation";
import type { SearchOptions } from "./search/engine/types";
import { tocMatches, tocSearchLabels, type TocSearchScope } from "./search/results/toc";
import { bindTocSearchScope } from "./search/results/toc-field";
import { normalizeText } from "../shared/search/search-core.mjs";
import { symbolVisibility, toggleSymbolGroup } from "../shared/navigation/symbol-visibility.mjs";
import { flushPendingOwnershipLayouts } from "./reader/navigation/ownership-links";
import { collectDslLayoutIssues, waitForDslLayout } from "./dsl/dsl-lifecycle";
import { initReticle } from "./reticle/reticle";
import { initBookmarks } from "./reader/navigation/bookmarks";
import { initRegionScrollbars } from "./reading/layout/region-scrollbars";
import { initReleaseWatch } from "./release/release-watch";
import { showReleaseVersion } from "./release/release-version";
import { initDslDetails } from "./dsl/dsl-details";
import { initSelectableBlockTitles } from "./reading/windows/selectable-block-titles";
import { initDslTreeSourceToggles } from "./dsl/dsl-tree-sources";
import { initContentShards } from "./reading/windows/content-shards";
import { initShardSelection } from "./reading/windows/shard-selection";
import {
  observeReadingExperience,
  readingExperienceAction,
  readingExperienceMilestone,
} from "./reading/reading-experience";
import { initRichHeadings } from "./reading/windows/rich-headings";
import {
  appendBootLine,
  bootStamp,
  failedBootStep,
  measureBootStep,
  measureBootStepAsync,
  reportBootInventory,
  setBootStage,
  stopBootHeartbeat,
  updateBootProgress,
} from "./reading/boot-telemetry";

/** 顶栏当前位置只做静态截断；可用宽度不足时才开放鼠标悬浮和
 * 键盘聚焦入口，由提示层展示完整标题。 */
function initCrumbOverflow(): void {
  const viewport = $("tb-crumb");
  const track = $("tb-crumb-track");
  const tooltip = $("tb-crumb-full");
  if (!viewport || !track || !tooltip) return;
  let frame = 0;
  const sync = () => {
    frame = 0;
    const overflow = Math.max(
      0,
      Math.ceil(track.scrollWidth - viewport.clientWidth),
      ...[...track.querySelectorAll<HTMLElement>(".crumb-ch,.crumb-sec,#crumb-trail")].map((node) =>
        Math.ceil(node.scrollWidth - node.clientWidth),
      ),
    );
    const isOverflowing = overflow > 10;
    const fullTitle = (track.textContent ?? "").replace(/\s+/gu, " ").trim();
    tooltip.textContent = fullTitle;
    viewport.classList.toggle("is-overflowing", isOverflowing);
    if (isOverflowing) {
      viewport.tabIndex = 0;
      viewport.setAttribute("aria-describedby", tooltip.id);
    } else {
      viewport.removeAttribute("tabindex");
      viewport.removeAttribute("aria-describedby");
    }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(sync);
  };
  new MutationObserver(schedule).observe(track, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(schedule).observe(viewport);
  addEventListener("resize", schedule, { passive: true });
  void document.fonts.ready.then(schedule);
  schedule();
}

/** 纵向很长且具有横向语义列的 DSL 在原表头滚出页面后，建立固定的只读
 * 镜像。泳道保留参与者，矩阵保留列名，多轨时间轴保留 TIME 与轨道名。
 * viewport 只裁剪，不绘制外壳；镜像与原横向 scroller 严格同步。 */
function initPinnedDslHeaders(contentWrap: HTMLElement): {
  mount(root: HTMLElement): void;
  unmount(root: HTMLElement): void;
} {
  type PinnedConfig = {
    block: string;
    scroller: string;
    header: string;
    surface: string;
    scopeClass: string;
    cloneClass?: string;
    properties: string[];
  };
  const configs: PinnedConfig[] = [
    {
      block: ".swimlane",
      scroller: ".sw-scroll",
      header: ".sw-heads",
      surface: ".sw-grid",
      scopeClass: "dsl-pinned-swimlane",
      cloneClass: "sw-heads-clone",
      properties: ["--sw-cols", "--sw-tracks", "--sw-min-width"],
    },
    {
      block: ".timeline-multi",
      scroller: ".tl-scroll",
      header: ".tl-lane-heads",
      surface: ".tl-multi-shell",
      scopeClass: "dsl-pinned-timeline",
      properties: ["--tl-lanes", "--tl-label-width", "--tl-multi-width"],
    },
    {
      block: ".matrix",
      scroller: ".mx-scroll",
      header: ".mx-headrow",
      surface: ".mx-grid",
      scopeClass: "dsl-pinned-matrix",
      properties: ["--mx-cols"],
    },
  ];
  type PinnedEntry = {
    block: HTMLElement;
    properties: string[];
    frame: HTMLElement;
    title: HTMLElement | null;
    titleClone: HTMLElement | null;
    scroller: HTMLElement;
    heads: HTMLElement;
    surface: HTMLElement;
    viewport: HTMLElement;
    columns: HTMLElement;
    clone: HTMLElement;
    readingFocus: MutationObserver | null;
  };
  const entries = new Map<HTMLElement, PinnedEntry>();
  const bySurface = new Map<HTMLElement, PinnedEntry>();
  const topbar = $("topbar");
  /* 镜像压在正文之上，因此必须从框架已占用的区域之下开始：顶栏、标签栏，
     以及已吸顶的上下文工具栏（同样是“持续显示”的上层内容）。 */
  const pinnedTop = (block: HTMLElement, frameTop: number): number => {
    let top = frameTop;
    for (let context = block.closest(".ctx-context"); context;) {
      const toolbar = context.querySelector<HTMLElement>(
        ":scope > .ctx-toolbar, :scope > .ctx-body > .ctx-toolbar",
      );
      const rect = toolbar?.getBoundingClientRect();
      if (rect?.height && rect.top <= top + 1) top = Math.max(top, Math.ceil(rect.bottom));
      context = context.parentElement?.closest(".ctx-context") ?? null;
    }
    return top;
  };
  /* 文档 12/17 可能含上百个矩阵。窗口滚动时若逐个读取全部图块矩形，会
     重新制造正文卡顿；IntersectionObserver 只把接近视口的图加入每帧
     几何检查，离开候选区时同步隐藏其镜像。 */
  const active = new Set<PinnedEntry>();
  let frame = 0;
  const update = () => {
    frame = 0;
    // These mirrors belong to the document, not the body-level source surface.
    // Do not keep measuring the hidden document while source navigation is active.
    if (activeReadingSurface() !== "document") {
      for (const entry of active) entry.viewport.classList.remove("is-visible");
      return;
    }
    const geometry = readerGeometry();
    for (const entry of active) {
      const frameRect = entry.frame.getBoundingClientRect();
      const scrollRect = entry.scroller.getBoundingClientRect();
      const headsRect = entry.heads.getBoundingClientRect();
      const surfaceRect = entry.surface.getBoundingClientRect();
      const titleRect = entry.title?.getBoundingClientRect();
      const titleHeight = titleRect?.height ?? 0;
      const stickyTop = pinnedTop(entry.block, geometry.top);
      const bandBottom = stickyTop + titleHeight + headsRect.height;
      // 水平裁剪以读者实际可见的正文区为准：右栏、阅读地图和展开的侧浮层
      // 都已从 geometry.content 扣除，镜像不得再探入这些区域。
      const clipLeft = Math.max(frameRect.left, geometry.content.left);
      const clipRight = Math.min(frameRect.right, geometry.content.right);
      const columnsLeft = Math.max(scrollRect.left, clipLeft);
      const columnsRight = Math.min(scrollRect.right, clipRight);
      const show =
        headsRect.height > 0 &&
        headsRect.top < stickyTop + titleHeight &&
        surfaceRect.bottom > bandBottom + 6 &&
        columnsRight > columnsLeft &&
        !geometry.occlusions.some(
          (box) =>
            box.left < clipRight && box.right > clipLeft && box.top < bandBottom && box.bottom > stickyTop,
        );
      entry.viewport.classList.toggle("is-visible", show);
      if (!show) continue;
      const matrixTracks = entry.block.classList.contains("matrix")
        ? Array.from(entry.heads.children, (cell) => `${cell.getBoundingClientRect().width}px`).join(" ")
        : null;
      const blockStyle = getComputedStyle(entry.block);
      entry.properties.forEach((property) => {
        const value = blockStyle.getPropertyValue(property);
        if (entry.viewport.style.getPropertyValue(property) !== value)
          entry.viewport.style.setProperty(property, value);
      });
      entry.viewport.style.left = `${clipLeft}px`;
      entry.viewport.style.top = `${stickyTop}px`;
      entry.viewport.style.width = `${clipRight - clipLeft}px`;
      entry.viewport.style.height = `${bandBottom - stickyTop}px`;
      if (entry.titleClone && titleRect) {
        entry.titleClone.style.width = `${titleRect.width}px`;
        entry.titleClone.style.height = `${titleHeight}px`;
        entry.titleClone.style.transform = `translateX(${titleRect.left - clipLeft}px)`;
      }
      entry.columns.style.left = `${columnsLeft - clipLeft}px`;
      entry.columns.style.top = `${titleHeight}px`;
      entry.columns.style.width = `${columnsRight - columnsLeft}px`;
      entry.columns.style.height = `${headsRect.height}px`;
      entry.clone.style.width = `${headsRect.width}px`;
      // A matrix header inherits shared subgrid tracks in the document. Its
      // detached pinned clone must use the actual track widths, not equal
      // columns or the context-free computed value "subgrid".
      if (matrixTracks) entry.clone.style.gridTemplateColumns = matrixTracks;
      entry.clone.style.transform = `translateX(${headsRect.left - columnsLeft}px)`;
      // A timeline's time column stays beside the viewport while its lanes
      // scroll. The detached header follows that native position as well.
      const timelineTime = entry.heads.querySelector<HTMLElement>(":scope > .tl-lane-time-head");
      if (timelineTime) {
        const cloneTime = entry.clone.querySelector<HTMLElement>(":scope > .tl-lane-time-head")!;
        cloneTime.style.transform = `translateX(${timelineTime.getBoundingClientRect().left - headsRect.left}px)`;
      }
    }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  const intersection =
    typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(
          (changes) => {
            changes.forEach((change) => {
              const entry = bySurface.get(change.target as HTMLElement);
              if (!entry) return;
              if (change.isIntersecting) active.add(entry);
              else {
                active.delete(entry);
                entry.viewport.classList.remove("is-visible");
              }
            });
            schedule();
          },
          { rootMargin: "160px 0px" },
        )
      : null;
  const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
  resizeObserver?.observe(contentWrap);
  const mount = (root: HTMLElement) => {
    for (const config of configs) {
      // A logical window can publish the complete DSL as its materialized root.
      const blocks = [
        ...(root.matches(config.block) ? [root] : []),
        ...root.querySelectorAll<HTMLElement>(config.block),
      ];
      for (const block of blocks) {
        if (entries.has(block)) continue;
        const scroller = block.querySelector<HTMLElement>(config.scroller);
        const heads = scroller?.querySelector<HTMLElement>(config.header);
        const surface = scroller?.querySelector<HTMLElement>(config.surface);
        if (!scroller || !heads || !surface) continue;
        const blockStyle = getComputedStyle(block);
        const viewport = document.createElement("div");
        viewport.className = `dsl-pinned-header xt ${config.scopeClass}`;
        viewport.setAttribute("aria-hidden", "true");
        config.properties.forEach((property) =>
          viewport.style.setProperty(property, blockStyle.getPropertyValue(property)),
        );
        // 顶栏告诉读者这是哪张 DSL；镜像里它只作标识，折叠入口留在原位。
        const frame = block.closest<HTMLElement>(".custom-block") ?? block;
        const title = frame.querySelector<HTMLElement>(":scope > details.reader-block > summary.cb-head");
        const titleClone = title ? clonePinnedHeader(title) : null;
        if (titleClone) {
          titleClone.classList.add("dsl-pinned-title");
          titleClone.querySelector(".cb-head-action")?.remove();
          viewport.append(titleClone);
        }
        const columns = document.createElement("div");
        columns.className = "dsl-pinned-columns";
        const clone = clonePinnedHeader(heads);
        clone.classList.add("dsl-pinned-header-clone");
        if (config.cloneClass) clone.classList.add(config.cloneClass);
        clone.style.margin = "0";
        columns.append(clone);
        viewport.append(columns);
        document.body.append(viewport);
        const readingFocus = block.classList.contains("swimlane")
          ? mirrorSwimlaneReadingFocus(heads, clone)
          : block.classList.contains("matrix")
            ? mirrorSwimlaneReadingFocus(heads, clone, "mxColumn")
            : null;
        const entry = {
          block,
          properties: config.properties,
          frame,
          title,
          titleClone,
          scroller,
          heads,
          surface,
          viewport,
          columns,
          clone,
          readingFocus,
        };
        entries.set(block, entry);
        bySurface.set(surface, entry);
        if (intersection) intersection.observe(surface);
        else active.add(entry);
        scroller.addEventListener("scroll", schedule, { passive: true });
        resizeObserver?.observe(scroller);
        resizeObserver?.observe(heads);
        resizeObserver?.observe(surface);
      }
    }
    schedule();
  };
  const unmount = (root: HTMLElement) => {
    for (const [block, entry] of entries) {
      if (!root.contains(block)) continue;
      intersection?.unobserve(entry.surface);
      resizeObserver?.unobserve(entry.scroller);
      resizeObserver?.unobserve(entry.heads);
      resizeObserver?.unobserve(entry.surface);
      entry.scroller.removeEventListener("scroll", schedule);
      entry.readingFocus?.disconnect();
      entry.viewport.remove();
      bySurface.delete(entry.surface);
      active.delete(entry);
      entries.delete(block);
    }
  };
  if (topbar)
    new MutationObserver(schedule).observe(topbar, {
      attributes: true,
      attributeFilter: ["class"],
    });
  addEventListener("scroll", schedule, { passive: true });
  addEventListener("resize", schedule, { passive: true });
  addEventListener("airi:reader-surface", schedule);
  addEventListener("airi:reader-layout", (event) => {
    if (readerLayoutChangesGeometry(event)) schedule();
  });
  void document.fonts.ready.then(schedule);
  mount(contentWrap);
  schedule();
  return { mount, unmount };
}

/**
 * 定制 DSL 的图体在空间不足时自行出现横向（少数场景也可能是纵向）滚动。
 * 这里用事件代理寻找指针下「此刻确实溢出」的最近滚动祖先，因此新增 DSL
 * 不需要再登记 class。鼠标左键超过 4px 才进入拖拽，普通点击、文字选择、
 * 按钮 / 链接 / summary 的原生交互均保持不变；触屏继续使用浏览器惯性滚动。
 */
function initCustomBlockDragScroll(contentWrap: HTMLElement): void {
  type DragState = {
    pointerId: number;
    scroller: HTMLElement;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    frame: number;
    canX: boolean;
    canY: boolean;
    dragging: boolean;
  };
  let drag: DragState | null = null;
  let suppressClickIn: HTMLElement | null = null;
  let suppressTimer = 0;
  const interactive =
    "button,a,input,textarea,select,option,summary,[contenteditable='true'],[draggable='true'],[role='button'],[role='slider'],[role='scrollbar'],[role='separator'],[role='spinbutton'],[role='combobox'],[role='switch'],[role='checkbox'],[role='radio'],[role='tab'],[role='menuitem'],.af-edge-hit";
  const overflowAllowsScroll = (value: string) => value === "auto" || value === "scroll";

  /* 横向拖动和原生文本选择共用左键。不能仅凭“命中了可滚动容器”就接管：
     DSL 的标签、代码行和说明由大量 span 组成，提前 preventDefault 会让选区
     在跨过第一个行内元素前就被清掉。只有从图形留白处开始的拖动才视为平移。 */
  const findScroller = (
    start: Element,
    block: HTMLElement,
  ): { element: HTMLElement; canX: boolean; canY: boolean } | null => {
    for (
      let current: Element | null = start;
      current && block.contains(current);
      current = current.parentElement
    ) {
      if (!(current instanceof HTMLElement)) continue;
      const style = getComputedStyle(current);
      const canX = overflowAllowsScroll(style.overflowX) && current.scrollWidth > current.clientWidth + 1;
      const canY = overflowAllowsScroll(style.overflowY) && current.scrollHeight > current.clientHeight + 1;
      if (canX || canY) return { element: current, canX, canY };
      if (current === block) {
        const outer = block.parentElement?.closest<HTMLElement>(".custom-block");
        if (!outer || !contentWrap.contains(outer)) break;
        block = outer;
      }
    }
    return null;
  };

  contentWrap.addEventListener("pointerdown", (event: PointerEvent) => {
    if (event.defaultPrevented || event.pointerType !== "mouse" || drag) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest(interactive)) return;
    const primary = event.button === 0;
    if (!primary && !(event.button === 1 && target.closest(".af-scroll"))) return;
    const block = target.closest<HTMLElement>(".custom-block");
    if (!block) return;
    const found = findScroller(target, block);
    if (!found || (primary && viewportTextNodeAt(event.clientX, event.clientY))) return;
    const state: DragState = {
      pointerId: event.pointerId,
      scroller: found.element,
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: 0,
      scrollTop: 0,
      frame: 0,
      canX: found.canX,
      canY: found.canY,
      dragging: false,
    };
    const commitScroll = () => {
      state.frame = 0;
      if (state.canX && state.scrollLeft) state.scroller.scrollLeft += state.scrollLeft;
      if (state.canY && state.scrollTop) state.scroller.scrollTop += state.scrollTop;
      state.scrollLeft = state.scrollTop = 0;
    };
    const cancel = ownPointer(event, state.scroller, {
      kind: "viewport-pan",
      consume: !primary,
      move: (next) => {
        const dx = next.clientX - state.startX,
          dy = next.clientY - state.startY;
        if (!state.dragging && Math.hypot(dx, dy) < 4) return;
        if (!state.dragging) {
          state.dragging = true;
          state.scroller.setPointerCapture(event.pointerId);
          state.scroller.classList.add("is-drag-scrolling");
          getSelection()?.removeAllRanges();
          if (primary) dispatchEvent(new CustomEvent("airi:viewport-pan-start", { detail: next }));
        }
        next.preventDefault();
        state.scrollLeft += state.startX - next.clientX;
        state.scrollTop += state.startY - next.clientY;
        state.startX = next.clientX;
        state.startY = next.clientY;
        if (!state.frame) state.frame = requestAnimationFrame(commitScroll);
      },
      end: (endEvent) => {
        cancelAnimationFrame(state.frame);
        if (endEvent?.type === "pointerup" && state.frame) commitScroll();
        drag = null;
        state.scroller.classList.remove("is-drag-scrolling");
        if (!state.dragging) return;
        suppressClickIn = state.scroller;
        clearTimeout(suppressTimer);
        suppressTimer = window.setTimeout(() => {
          suppressClickIn = null;
        }, DEFAULTS.layout.timers.suppressClickMs);
      },
    });
    if (cancel) drag = state;
  });

  contentWrap.addEventListener(
    "click",
    (event: MouseEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!suppressClickIn || !target || !suppressClickIn.contains(target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      suppressClickIn = null;
      clearTimeout(suppressTimer);
    },
    { capture: true },
  );
}

/* 让出一帧再继续下一个启动阶段。
   隐藏标签页不投递 rAF，所以不能只靠 rAF：读者在 boot 期间切走（或干脆在后台标签
   里打开文档）会让 init() 永远停在第一个 await 上 —— 遮罩不退、心跳不停，45s 后的
   兜底还会因为 runtime 标记已写而判定「只是慢」，于是既不完成也不报错，回来看到的
   就是一个假死的黑屏。定时器兜底让启动在后台照常推进：此时本来也没有帧可等，
   分帧的意义（别让长任务挡住绘制）不存在，直接走完更好。 */
const nextPaint = (): Promise<void> =>
  new Promise((resolve) => {
    if (document.visibilityState === "hidden") {
      setTimeout(resolve, 0);
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      resolve();
    };
    const fallback = setTimeout(done, 250);
    requestAnimationFrame(() => requestAnimationFrame(done));
  });

/**
 * The document is rebuilt on every navigation, even when its bytes came from
 * a 304 response. Do not expose SSR fallback geometry in or near the initial
 * viewport. Far-away blocks explicitly marked as deferred are safe because
 * their server geometry stays available until the observer promotes them.
 * Runtime errors count as a committed Diagram state because the block then
 * contains its explicit diagnostic.
 */
function commitInitialVisualLayout(contentWrap: HTMLElement): void {
  const issues = collectDslLayoutIssues(contentWrap);
  // Diagram's explicit error panel remains readable; other failed layouts
  // must not be mistaken for an atomic successful visual commit.
  const pending = [
    ...issues.pending,
    ...issues.failed.filter((node) => !node.matches("[data-diagram].has-runtime-error")),
  ];
  if (pending.length) {
    const kinds = pending
      .slice(0, 8)
      .map((element) => element.getAttribute("data-dsl") ?? element.className ?? element.tagName)
      .join(", ");
    throw new Error(`首轮图形布局尚未完成（${pending.length} 个：${kinds}）`);
  }
  document.documentElement.dataset.initialVisualReady = "true";
}

let openingExperience: ReturnType<typeof readingExperienceAction>;
function finishBoot(): void {
  const root = document.documentElement;
  if (root.dataset.initialVisualReady !== "true") {
    throw new Error("首屏布局尚未原子提交，拒绝展示正文");
  }
  performance.mark("docs-boot:ready");
  performance.measure("docs-boot:total", "docs-boot:start", "docs-boot:ready");
  updateBootProgress(bootCopy.open, true);
  appendBootLine(`[${bootStamp()}] reader             ${bootCopy.ready}`);
  stopBootHeartbeat();
  $("boot-screen")?.setAttribute("data-boot-complete", "");
  $("reticle")?.classList.remove("boot-held");
  $("reticle-links")?.classList.remove("boot-held");
  root.classList.add("boot-ready");
  root.classList.remove("is-booting");
  document.body.removeAttribute("aria-busy");
  readingExperienceMilestone("body-interactive", { surface: activeReadingSurface() });
  openingExperience?.finish("ready");
  dispatchEvent(new Event("airi:reader-ready"));
  if (new URL(location.href).searchParams.has("reader-timing"))
    console.debug(
      "[reader timing] boot",
      JSON.stringify({
        clientMs: performance.getEntriesByName("docs-boot:total").at(-1)?.duration,
        navigationMs: performance.now() - (performance.getEntriesByType("navigation")[0]?.startTime ?? 0),
        visibility: document.visibilityState,
        focused: document.hasFocus(),
      }),
    );
  window.setTimeout(() => {
    $("boot-screen")?.remove();
    dispatchEvent(new Event("airi:reader-ready"));
  }, DEFAULTS.layout.timers.bootScreenMs);
}

function failBoot(error: unknown): void {
  openingExperience?.finish("failed");
  readingExperienceMilestone("document-open-failed", { stage: failedBootStep() });
  const root = document.documentElement;
  root.classList.add("is-booting");
  root.classList.add("boot-failed");
  root.classList.remove("boot-ready");
  root.classList.remove("has-region-scrollbars");
  const step = failedBootStep();
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "未知加载错误");
  setBootStage(step, bootCopy.failed, detail);
  appendBootLine(bootCopy.retry, true);
  updateBootProgress(bootCopy.failed, true);
  stopBootHeartbeat();
  const live = $("boot-live-message");
  if (live) live.textContent = `${bootCopy.failed} · ${step}`;
  document.body.removeAttribute("aria-busy");
  console.error("[docs boot]", error);
  root.dataset.initialVisualReady = "failed";
}

async function init(): Promise<void> {
  const startup = new AbortController();
  try {
    await initReader(startup.signal);
  } catch (error) {
    failBoot(error);
  } finally {
    startup.abort();
  }
}

async function initReader(signal: AbortSignal): Promise<void> {
  if (new URL(location.href).searchParams.has("reader-timing")) {
    // The page owns the clock; the logical reader later attaches its bounded
    // body sampler. Navigation timing keeps network/HTML wait on this timeline.
    observeReadingExperience({ sample: () => null });
    const navigation = performance.getEntriesByType("navigation")[0] as
      PerformanceNavigationTiming | undefined;
    if (navigation) {
      readingExperienceMilestone("navigation-start", { type: navigation.type }, navigation.startTime);
      readingExperienceMilestone("html-response-start", {}, navigation.responseStart);
      readingExperienceMilestone("html-response-end", {}, navigation.responseEnd);
    }
    readingExperienceMilestone("client-start");
    openingExperience = readingExperienceAction("document-open", documentHash());
  }
  // Optional local attribution for the existing reader timing diagnostics.
  // Keep browser-provided frames in the console only, never in reader state.
  if (
    new URL(location.href).searchParams.get("reader-timing") === "frames" &&
    typeof PerformanceObserver !== "undefined" &&
    PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")
  ) {
    const frames = new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries())
        console.debug("[reader timing] animation-frame", JSON.stringify(entry.toJSON()));
    });
    frames.observe({ type: "long-animation-frame", buffered: true });
    addEventListener("pagehide", () => frames.disconnect(), { once: true });
  }
  performance.mark("docs-boot:start");
  // Claim the loader before any asynchronous style or presentation work.
  setBootStage("reader", bootCopy.reader);
  const stylesheet = (window as Window & { airiReaderStyleReady?: Promise<boolean> }).airiReaderStyleReady;
  if (stylesheet && !(await measureBootStepAsync("reader-style", () => stylesheet)))
    throw Error("阅读器样式未能载入");
  if (presentation.startSession) await presentation.startSession();
  const finishStartup = presentation.presentStartup?.(signal);
  const layout = DEFAULTS.layout;
  /* 把几何度量变量在首帧写入 :root：region-scrollbars 等运行中经
     getComputedStyle 读取，app-tokens.css 的 var(--topbar-h) 兜底值只在 JS
     未执行的首帧生效。CSS 与 DEFAULTS.metrics 数值必须保持一致。 */
  const ms = DEFAULTS.metrics;
  const docStyle = document.documentElement.style;
  docStyle.setProperty("--topbar-h", `${ms.topbarH}px`);
  docStyle.setProperty("--rail-w", `${ms.railW}px`);
  docStyle.setProperty("--thumb-min", `${ms.thumbMinH}px`);
  const app = $("app");
  const contentWrap = $("content-wrap");
  if (!app || !contentWrap) {
    failBoot(new Error("页面外壳或正文容器缺失"));
    return;
  }
  installDocumentSkip(contentWrap);
  // Restore the reading column before its first native window is measured.
  // Later controls reuse this same state and render function.
  /* ---------- 侧栏状态 ---------- */
  const savedLeftOpen = lsGet(LS.leftOpen);

  const rightPane = $<HTMLElement>("pane-right");
  const rightButton = $<HTMLButtonElement>("btn-right");
  const hasRightPane = !!rightPane && !!rightButton;
  const state: ReaderPanes = {
    left: {
      open: savedLeftOpen === null ? DEFAULTS.leftOpen : savedLeftOpen !== "0",
      w: Math.max(parseInt(lsGet(LS.leftW) ?? "", 10) || DEFAULTS.leftWidth, layout.paneMinW),
    },
    right: {
      /* 展开只属于当前 hover/焦点会话；旧 rightOpen 不再决定首屏。 */
      open: false,
      w: Math.max(parseInt(lsGet(LS.rightW) ?? "", 10) || DEFAULTS.rightWidth, layout.paneMinW),
    },
  };
  /* 单文件 CLI 按契约不渲染右栏。用不挂 DOM 的占位元素保持后续左右栏
   共用逻辑简单；hasRightPane 负责禁止任何会重新打开空右列的入口。 */
  const panes = {
    left: $("pane-left")!,
    right: rightPane ?? document.createElement("aside"),
  };
  const btns = {
    left: $("btn-left")!,
    right: rightButton ?? document.createElement("button"),
  };
  const drawerBackdrop = document.createElement("button");
  drawerBackdrop.className = "pane-drawer-backdrop";
  drawerBackdrop.setAttribute("aria-label", "关闭侧栏");
  drawerBackdrop.hidden = true;
  app.append(drawerBackdrop);

  /* 栏宽是 inherits:false 的注册属性（app-frame.css 的 @property），继承链是故意断的，
   所以每个栏宽消费者都要自己拿到值。.app 用栏宽设置 grid 列。
   漏光/扫描线是伪元素，不会从宿主继承非继承属性，只能通过它自己的空宿主
   .wrap-deco 上的一对继承变量传进去 —— 该元素没有元素后代，写它不会波及正文。 */
  const wrapDeco = $("wrap-deco");
  const readingArticle = contentWrap.querySelector<HTMLElement>(".content");
  // Source mode hides the document map, while its workspace column remains.
  const mapColumnWidth = () => parseFloat(getComputedStyle(app).getPropertyValue("--reading-map-w"));
  const paneStartInset = () => parseFloat(getComputedStyle(app).paddingLeft);
  const workspaceWidth = () => app.clientWidth - paneStartInset();
  const media = initReaderLayout(layout.narrowBreakpoint, presentation, () =>
    canDockOutline(state, {
      available: workspaceWidth(),
      map: mapColumnWidth(),
      textSize: parseFloat(getComputedStyle(readingArticle ?? contentWrap).fontSize),
      outlineRatio: presentation.compactOutlineRatio,
    }),
  );
  let viewport = media.initial;
  if (viewport.drawer) state.left.open = false;
  const paneBudget = (available = workspaceWidth()) => {
    const rightEdge = hasRightPane ? parseFloat(getComputedStyle(panes.right).right) : 0;
    const widths = readerPaneWidths(state, {
      available,
      map: mapColumnWidth(),
      rightEdge,
      hasRightPane,
      drawer: viewport.drawer,
      outlineRatio: viewport.compact ? presentation.compactOutlineRatio : undefined,
    });
    return { ...widths, rightEdge };
  };
  const applyPaneWidths = (leftW: number, rightW: number) => {
    app.style.setProperty("--left-w", `${leftW}px`);
    app.style.setProperty("--right-w", `${rightW}px`);
    panes.right.style.setProperty("--right-w", `${rightW}px`);
    $("reading-map")?.style.setProperty("--right-panel-w", `${rightW}px`);
    $("div-right")?.style.setProperty("--right-w", `${rightW}px`);
    wrapDeco?.style.setProperty("--deco-left-w", `${leftW}px`);
  };

  let budgetViewportWidth = 0;
  let budgetWorkspaceWidth = 0;
  const focusPaneEntry = (button: HTMLElement) => {
    const entry = button.closest("[inert]") ? $("tb-restore") : button;
    entry?.focus({ preventScroll: true });
  };
  const render = () => {
    const focused = document.activeElement;
    const closedPaneEntry =
      !state.left.open && panes.left.contains(focused)
        ? btns.left
        : !state.right.open && panes.right.contains(focused)
          ? btns.right
          : null;
    app.classList.toggle("is-narrow", viewport.drawer);
    budgetViewportWidth = document.documentElement.clientWidth;
    budgetWorkspaceWidth = workspaceWidth();
    const widths = paneBudget(budgetWorkspaceWidth);
    applyPaneWidths(widths.left, widths.right);
    drawerBackdrop.hidden = !viewport.drawer || (!state.left.open && !state.right.open);
    // 列宽是整页重排，不能逐帧过渡；换成栏内容沿左边滑入，与右栏的进场一致。
    if (panes.left.classList.contains("collapsed") && state.left.open)
      playEnter(panes.left, { from: "left" });
    panes.left.classList.toggle("collapsed", !state.left.open);
    panes.right.classList.toggle("collapsed", !state.right.open);
    panes.left.inert = !state.left.open;
    panes.right.inert = !state.right.open;
    panes.right.setAttribute("aria-hidden", String(!state.right.open));
    btns.left.setAttribute("aria-expanded", String(state.left.open));
    btns.right.setAttribute("aria-expanded", String(state.right.open));
    app.classList.toggle("right-overlay-open", state.right.open);
    if (readingArticle) {
      // The article uses the uncovered column. Source editors and workspace
      // tabs retain the stable content-wrap bounds behind this overlay.
      const reserve =
        !viewport.drawer && state.right.open
          ? `min(${widths.right}px, var(--reader-right-panel-limit)) + var(--reader-right-panel-edge)`
          : "";
      readingArticle.style.maxWidth = reserve ? `calc(100% - (${reserve}))` : "";
      readingArticle.style.marginInlineEnd = reserve ? `calc(${reserve})` : "";
    }
    dispatchEvent(
      new CustomEvent("airi:right-visibility", {
        detail: { open: state.right.open },
      }),
    );
    notifyReaderLayout("panes");
    if (closedPaneEntry) focusPaneEntry(closedPaneEntry);
  };
  render();

  const topbar = $("topbar");
  const restoreBtn = $("tb-restore");
  const setTopbar = (visible: boolean) => {
    if (topbar) {
      topbar.classList.toggle("hidden", !visible);
      topbar.inert = !visible;
    }
    restoreBtn?.classList.toggle("show", !visible);
    document.body.classList.toggle("tb-hidden", !visible);
    notifyReaderLayout("topbar");
    lsSet(LS.topbar, visible ? "1" : "0");
  };
  const savedTopbar = lsGet(LS.topbar);
  if (savedTopbar === null ? !DEFAULTS.topbar : savedTopbar === "0") setTopbar(false);

  // Resolve the drawer geometry and inherited font scales before installing
  // the article so these reads and writes only affect the reader frame.
  initReaderGeometry(contentWrap);
  initTypographyControls(contentWrap);
  const shell = document.getElementById("airi-article-shell");
  let packedArticle: HTMLElement | undefined;
  if (
    readingArticle &&
    shell instanceof HTMLScriptElement &&
    shell.type === "application/json" &&
    shell.parentElement === readingArticle
  )
    await measureBootStepAsync("article-shell", async () => {
      const record = JSON.parse(shell.textContent!);
      const markup = await readArticleShell(record, document.baseURI, signal);
      for (const [digest, data] of record.opening ?? []) {
        try {
          rememberShardContent(digest, decodeInlinePayload({ encoding: "gzip-base64", data }));
        } catch {
          // The normal addressed read can still recover a damaged optional copy.
        }
      }
      await installArticleShell(readingArticle, shell, markup, signal);
      shell.remove();
      packedArticle = readingArticle;
    });

  const inspection =
    composedReader && document.getElementById("airi-dsl-inspection") ? await composedReader.inspect() : null;
  const shards = await measureBootStepAsync("reader-content", async () => {
    if (composedReader && contentWrap.querySelector("article[data-logical-window]")) {
      const { initLogicalReader } = await composedReader.load();
      const saved = initialWorkspace();
      return initLogicalReader(
        contentWrap,
        saved?.reading?.point.owner ?? saved?.anchor ?? documentHash(),
        saved?.folds,
        { reading: saved?.reading, fallback: saved?.anchor },
      );
    }
    return initContentShards(contentWrap, packedArticle);
  });
  readingExperienceMilestone("initial-body-installed");
  initContextNavigation(contentWrap);
  initReadingState(contentWrap);
  initReaderTypography(contentWrap);
  initHeadingContainment(contentWrap);
  initReaderPresentation();
  initCodeViews();
  const viewportReadingAnchor = trackViewportReadingAnchor(contentWrap);
  initSectionIndentControls(contentWrap);
  initRangeControls();
  let initialHashTarget: HTMLElement | null = null;
  const tocLoad = startTocPayload();
  const richReady = measureBootStepAsync("rich-headings", () => initRichHeadings(contentWrap));
  const visualOwnersReady = initDocumentVisualLayouts(contentWrap);
  let pinnedDslHeaders: ReturnType<typeof initPinnedDslHeaders> | null = null;
  contentWrap.addEventListener("airi:content-materialized", (event) => {
    const root = (event as CustomEvent<{ root?: HTMLElement }>).detail?.root;
    if (!root) return;
    pinnedDslHeaders?.mount(root);
    initReviewDiff(root);
    if (root.querySelector(".gauge .gg-body")) initGaugeInteractions(root);
    if (root.querySelector(".bytelayout")) initBytelayoutInteractions(root);
    void prepareDocumentVisualLayouts(root, { activateDeferred: false }).catch((error) => {
      console.error("[content visual layout]", error);
    });
  });
  contentWrap.addEventListener("airi:content-evicting", (event) => {
    const root = (event as CustomEvent<{ root?: HTMLElement }>).detail?.root;
    if (!root) return;
    pinnedDslHeaders?.unmount(root);
    disposeDocumentVisualLayouts(root);
  });
  let richHeadings: Awaited<typeof richReady>;
  try {
    richHeadings = await richReady;
  } catch (error) {
    tocLoad?.abort();
    failBoot(error);
    return;
  }
  configureReaderNavigation({
    prepareOwner: shards.prepareOwner,
    revealOwner: shards.revealOwner,
    warmViewport: shards.warmViewport,
    warmHeadings: richHeadings.warmViewport,
  });
  measureBootStep("section-folds", initSectionFolds);
  /* 正文分片的水合必须早于一切按 id 定位的逻辑：占位符代持的 id 在物化之前
     getElementById 一律拿不到（见 content-shards.ts 的 revealOwner）。 */
  if (!shards.readingWindow) {
    const saved = initialWorkspace();
    const hashId = saved?.anchor ?? documentHash();
    if (hashId) {
      // Revisiting a paragraph need not walk the address tree to rediscover
      // its shard. Use only the current page's authenticated payload binding.
      const hint = saved?.shard;
      if (hint?.digest && !document.getElementById(hashId)) {
        const target = document.getElementById(hint.id);
        if (target?.dataset.shardDigest === hint.digest && contentWrap.contains(target))
          await shards.revealOwner(target.id);
      }
      initialHashTarget = await shards.revealOwner(hashId);
      // A post heading lives in the summary, which stays visible even when
      // closed. Open its parent on a fresh link but respect saved fold state.
      if (!saved && initialHashTarget?.classList.contains("docs-blog-post-title"))
        initialHashTarget = initialHashTarget.closest("details") ?? initialHashTarget;
    }
  }
  /* hash 滚动的浏览器时序会因 45 MB 级文档的流式解析而不同。
     在任何视口分区之前主动对齐一次，使该章节周边的 DSL/Diagram
     被纳入首轮真实布局，而不是在遮罩退场后才由观察器追赶。 */
  if (initialHashTarget?.isConnected) {
    revealAncestors(initialHashTarget);
    initialHashTarget.scrollIntoView({
      block: "start",
      inline: "nearest",
      behavior: "auto",
    });
  }
  /* 滚动定位之后再暖视口：先滚后暖，物化的才是读者真正会看到的那一屏。 */
  await measureBootStepAsync("heading-viewport", () => richHeadings.warmViewport(initialHashTarget));
  measureBootStep("inventory", () => reportBootInventory(contentWrap));
  document.body.setAttribute("aria-busy", "true");
  setBootStage("shell", bootCopy.shell);
  /* 先把服务端输出的加载框交给合成器，再开始任何正文级扫描。 */
  await nextPaint();
  try {
    /* 阅读基准线 = 屏幕中线。两处共用：拖栏/折叠改变正文宽度后的锚定回正，
     以及目录 scrollspy 判断「当前小节」的触发线。用中线而非视口顶部，
     让读者正在读的那一行在两条路径里始终是同一个位置。 */
    const centerlineY = () => innerHeight / 2;

    /* ---------- 主题 ---------- */
    const { toggleTheme } = initReadingTheme();

    /* ---------- logo ---------- */
    const logo = $("logo") as HTMLImageElement | null;
    if (logo) {
      const hide = () => {
        logo.style.display = "none";
      };
      if (logo.complete && logo.naturalWidth === 0) hide();
      logo.addEventListener("error", hide);
    }

    const paneChoice: Partial<Record<PaneSide, boolean>> = {};
    let lastOpenedPane: PaneSide | undefined;
    let pageSearchReturn: { right: boolean; left: boolean } | null = null;
    addEventListener("airi:page-search-mode", (event) => {
      const active = !!(event as CustomEvent).detail.active;
      if (active && !pageSearchReturn) {
        pageSearchReturn = { right: state.right.open, left: state.left.open };
        state.right.open = true;
        if (viewport.drawer) state.left.open = false;
      } else if (!active && pageSearchReturn) {
        const reading = !!(event as CustomEvent).detail.reading;
        state.right.open =
          panes.right.hasAttribute("data-edge-pinned") || (!reading && pageSearchReturn.right);
        if (viewport.drawer) state.left.open = !reading && pageSearchReturn.left;
        pageSearchReturn = null;
      } else return;
      renderOverlayLayout();
    });

    const persist = (side: "left" | "right") => {
      if (side === "left") lsSet(LS.leftOpen, state.left.open ? "1" : "0");
      lsSet(side === "left" ? LS.leftW : LS.rightW, String(state[side].w));
    };
    /* 宽度变更会让正文整列重排，正在读的那一行会漂移。所有经 render() 提交
     宽度的交互入口（折叠切换、拖栏松手）都走 renderAnchored：先在中线锚住
     一个真实 DOM 点，重排后再放回中线。字号控件也使用同一组阅读锚点。
     首帧 render() 直接应用初始布局。 */
    const captureCenterAnchor = () => {
      const region = readerContentViewport();
      return captureReadingAnchor(contentWrap, (region.left + region.right) / 2, centerlineY());
    };
    const renderAnchored = (beforeReflow?: ReadingAnchor | null) => {
      // At the very start, keep the title in view even if it wraps onto
      // another line. A pending navigation still owns its destination.
      const retained = retainedReadingAnchor();
      if (!retained && scrollY <= 0) return render();
      changeReadingPresentation(retained ?? beforeReflow ?? captureCenterAnchor(), render);
    };
    function renderOverlayLayout() {
      if (viewport.drawer || activeReadingSurface() !== "document") render();
      else renderAnchored();
    }
    const togglePane = (side: PaneSide, keyboard = false) => {
      if (side === "right" && !hasRightPane) return;
      if (side === "right" && pageSearchReturn) {
        dispatchEvent(new Event("airi:page-search-dismiss"));
        return;
      }
      const open = !state[side].open;
      if (viewport.drawer && side === "left" && open && pageSearchReturn)
        dispatchEvent(new Event("airi:page-search-dismiss"));
      state[side].open = open;
      paneChoice[side] = open;
      if (open) {
        lastOpenedPane = side;
        if (viewport.drawer) {
          const other = side === "left" ? "right" : "left";
          state[other].open = false;
          if (paneChoice[other]) paneChoice[other] = false;
        }
      }
      renderOverlayLayout();
      if (open && viewport.drawer && keyboard) {
        panes[side].tabIndex = -1;
        panes[side].focus({ preventScroll: true });
      } else if (side === "right" && open)
        panes.right.querySelector<HTMLElement>("button,input,a")?.focus({ preventScroll: true });
      if (!viewport.drawer) persist(side);
    };
    const reopenOutline = () => {
      if (state.left.open) return false;
      togglePane("left");
      return true;
    };
    btns.left.addEventListener("click", (event) => togglePane("left", event.detail === 0));
    if (hasRightPane)
      btns.right.addEventListener("click", (event) => togglePane("right", event.detail === 0));
    const closeDrawers = (fromBackdrop = false) => {
      if (!viewport.drawer) return;
      const entry = state.left.open ? btns.left : btns.right;
      const searchResultsOpen = Boolean(pageSearchReturn);
      if (state.left.open) paneChoice.left = false;
      if (state.right.open && !searchResultsOpen) paneChoice.right = false;
      state.left.open = false;
      if (searchResultsOpen)
        dispatchEvent(
          new CustomEvent("airi:page-search-dismiss", { detail: { restoreFocus: fromBackdrop } }),
        );
      state.right.open = false;
      render();
      if (fromBackdrop && !searchResultsOpen) focusPaneEntry(entry);
    };
    drawerBackdrop.addEventListener("click", () => closeDrawers(true));
    addEventListener("airi:reader-surface", () => {
      if (activeReadingSurface() !== "document" && (state.left.open || state.right.open)) closeDrawers();
    });
    addEventListener("keydown", (event) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        event.defaultPrevented ||
        !viewport.drawer ||
        !state.left.open ||
        document.documentElement.classList.contains("has-dsl-detail")
      )
        return;
      if (
        !(event.target instanceof Node) ||
        (!panes.left.contains(event.target) && event.target !== btns.left && event.target !== drawerBackdrop)
      )
        return;
      closeDrawers();
      btns.left.focus({ preventScroll: true });
      event.preventDefault();
    });
    for (const pane of Object.values(panes))
      pane.addEventListener("click", (event) => {
        const link = (event.target as Element).closest<HTMLAnchorElement>("a[href]");
        if (!link) return;
        const destination = new URL(link.href);
        // Native chapter links are about to leave this document. Reflowing the
        // departing article postpones the request and dirties its saved layout.
        if (
          !event.defaultPrevented &&
          !link.target &&
          !link.hasAttribute("download") &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey &&
          destination.origin === location.origin &&
          destination.pathname !== location.pathname
        )
          return;
        closeDrawers();
      });
    const cancelDividers: Array<() => void> = [];
    media.observe((next: ReaderLayout) => {
      if (
        budgetViewportWidth === document.documentElement.clientWidth &&
        budgetWorkspaceWidth === workspaceWidth() &&
        viewport.compact === next.compact &&
        viewport.touch === next.touch &&
        viewport.drawer === next.drawer
      )
        return;
      for (const cancel of cancelDividers) cancel();
      const wasDrawer = viewport.drawer;
      viewport = next;
      if (wasDrawer !== next.drawer) {
        const saved = lsGet(LS.leftOpen);
        const left =
          paneChoice.left ?? (!viewport.drawer && (saved === null ? DEFAULTS.leftOpen : saved !== "0"));
        const pinnedRight = panes.right.hasAttribute("data-edge-pinned");
        const right = pageSearchReturn?.right ?? (state.right.open && (paneChoice.right || pinnedRight));
        if (pageSearchReturn) pageSearchReturn.left = left;
        state.left.open =
          left && !(viewport.drawer && (pageSearchReturn || (right && lastOpenedPane !== "left")));
        state.right.open = Boolean(pageSearchReturn || (right && (!viewport.drawer || !state.left.open)));
      }
      // Commit the responsive shell before restoring the pre-resize line.
      // Browser and media-query notifications can describe the same resize.
      if (activeReadingSurface() === "document") renderAnchored(viewportReadingAnchor());
      else render();
    });
    if (hasRightPane)
      initRightOverlay(panes.right, btns.right, {
        open: () => state.right.open,
        set: (open) => {
          if (pageSearchReturn) {
            if (!open) dispatchEvent(new Event("airi:page-search-dismiss"));
            return;
          }
          if (state.right.open === open) return;
          state.right.open = open;
          if (!open) paneChoice.right = false;
          renderOverlayLayout();
        },
      });

    /* ---------- 左侧目录的显示字段与检索字段独立 ---------- */
    const bindTocFieldToggle = (
      buttonId: string,
      statusId: string,
      lsKey: string,
      hiddenClass: string,
      defaultVisible: boolean,
    ): (() => void) => {
      const button = $<HTMLButtonElement>(buttonId);
      const status = $<HTMLOutputElement>(statusId);
      const apply = (visible: boolean) => {
        panes.left.classList.toggle(hiddenClass, !visible);
        button?.setAttribute("aria-pressed", String(visible));
        if (status) status.textContent = visible ? "显示" : "隐藏";
        panes.left.dispatchEvent(new Event("airi:toc-fields"));
      };
      let visible = defaultVisible;
      const saved = lsGet(lsKey);
      if (saved !== null) visible = saved === "1";
      apply(visible);
      const toggle = () => {
        visible = !visible;
        apply(visible);
        lsSet(lsKey, visible ? "1" : "0");
      };
      button?.addEventListener("click", toggle);
      onReaderPreferencesResume([lsKey], (values) => {
        const saved = values.get(lsKey);
        const next = saved === null ? defaultVisible : saved === "1";
        if (next === visible) return;
        visible = next;
        apply(visible);
      });
      return toggle;
    };
    const toggleTocSummary = bindTocFieldToggle(
      "btn-toc-summary",
      "toc-summary-status",
      LS.tocSummary,
      "toc-summary-hidden",
      DEFAULTS.tocSummary,
    );
    const bindSymbolFields = (
      scope: "toc" | "excerpt",
      target: HTMLElement,
      keys: { primary: string; secondary: string },
    ) => {
      const legacyKeys = [LS.primarySymbols, LS.secondarySymbols, LS.tocSymbols];
      const read = (get: (key: string) => string | null) => {
        const legacy = symbolVisibility(
          {
            primary: get(LS.primarySymbols),
            secondary: get(LS.secondarySymbols),
            legacy: get(LS.tocSymbols),
          },
          { primary: DEFAULTS.primarySymbols, secondary: DEFAULTS.secondarySymbols },
        );
        return symbolVisibility(
          { primary: get(keys.primary), secondary: get(keys.secondary), legacy: null },
          legacy,
        );
      };
      let state = read(lsGet);
      const apply = () => {
        target.classList.toggle(`${scope}-primary-symbols-hidden`, !state.primary);
        target.classList.toggle(`${scope}-secondary-symbols-visible`, state.secondary);
        for (const role of ["primary", "secondary"] as const) {
          const visible = state[role];
          $(scope === "toc" ? `btn-${role}-symbols` : `btn-excerpt-${role}-symbols`)?.setAttribute(
            "aria-pressed",
            String(visible),
          );
          if (scope === "toc") {
            const output = $(role + "-symbols-status");
            if (output) output.textContent = visible ? "显示" : "隐藏";
          }
        }
        if (scope === "toc") panes.left.dispatchEvent(new Event("airi:toc-fields"));
        else notifyReaderLayout("excerpt-symbols");
      };
      const update = (next: typeof state) => {
        for (const role of ["primary", "secondary"] as const)
          if (next[role] !== state[role]) lsSet(keys[role], next[role] ? "1" : "0");
        state = next;
        apply();
      };
      for (const role of ["primary", "secondary"] as const) {
        $(scope === "toc" ? `btn-${role}-symbols` : `btn-excerpt-${role}-symbols`)?.addEventListener(
          "click",
          () => update({ ...state, [role]: !state[role] }),
        );
      }
      apply();
      onReaderPreferencesResume([...Object.values(keys), ...legacyKeys], (saved) => {
        const next = read((key) => saved.get(key) ?? null);
        if (next.primary === state.primary && next.secondary === state.secondary) return;
        state = next;
        apply();
      });
      return () => update(toggleSymbolGroup(state));
    };
    const toggleTocSymbols = bindSymbolFields("toc", panes.left, {
      primary: LS.tocPrimarySymbols,
      secondary: LS.tocSecondarySymbols,
    });
    bindSymbolFields("excerpt", document.documentElement, {
      primary: LS.excerptPrimarySymbols,
      secondary: LS.excerptSecondarySymbols,
    });
    bindTocFieldToggle(
      "btn-toc-files",
      "toc-files-status",
      LS.tocFiles,
      "toc-files-hidden",
      DEFAULTS.tocFiles,
    );

    /* 显示类快捷键共享按钮的状态切换函数。检索输入、下拉框和可编辑区内
     不接管按键，避免输入法或编辑器自身快捷键被页面吞掉。 */
    addEventListener(
      "keydown",
      (e) => {
        if (isShortcutEditingTarget(e.target)) return;
        if (matches(SHORTCUTS.toggleTheme, e)) {
          consumePageShortcut(e);
          toggleTheme();
        } else if (presentation.sectionControls && matches(SHORTCUTS.toggleTocSummary, e)) {
          consumePageShortcut(e);
          toggleTocSummary();
        } else if (presentation.sectionControls && matches(SHORTCUTS.toggleTocSymbols, e)) {
          consumePageShortcut(e);
          toggleTocSymbols();
        }
      },
      { capture: true },
    );

    /* 全局搜索：依赖右侧栏开关状态（快捷键先开右栏再切视图） */
    if (hasRightPane) {
      initGlobalSearch({
        rightOpen: () => state.right.open,
        ensureRightOpen: () => {
          if (!state.right.open) togglePane("right");
        },
      });
    }

    initSourceTabs();
    const sidebar = initReaderSidebar(panes.left, tocLoad);
    const filterChapters = hasRightPane ? initChapterOutline(panes.right) : undefined;
    readingExperienceMilestone("outline-requested");
    // The outline settles its own window while the document becomes readable.
    const sidebarReady = sidebar.ready().then(() => {
      readingExperienceMilestone("outline-preparation-settled", {
        visible: !panes.left.classList.contains("collapsed"),
      });
    });
    void sidebarReady.catch((error) => console.error("[reader sidebar]", error));
    /* ---------- 目录栏搜索 ---------- */
    const initPaneSearch = () => {
      type SavedSearch = { open: boolean; value: string; options: SearchOptions; field?: TocSearchScope };
      const controls = new Map<
        "left" | "right",
        {
          snapshot(): SavedSearch;
          restore(value: unknown): void;
        }
      >();
      const bind = (side: "left" | "right") => {
        const toggle = document.querySelector<HTMLButtonElement>(`.pane-search-toggle[data-pane="${side}"]`);
        const bar = document.querySelector<HTMLElement>(`.pane-search[data-pane="${side}"]`);
        const input = document.querySelector<HTMLInputElement>(`input[data-pane-input="${side}"]`);
        if (!toggle || !bar || !input) return;
        const searchOpts = defaultOptions();
        const scope =
          side === "left" && presentation.searchOptions
            ? bindTocSearchScope(bar, () => {
                syncScope();
                apply();
              })
            : null;
        const field = () => scope?.value ?? "all";
        const syncScope = () => {
          if (!scope) return;
          const selected = scope.value;
          input.placeholder =
            selected !== "all" && selected.length === 1
              ? `搜索${tocSearchLabels[selected[0]]}…`
              : "搜索本章目录…";
        };
        if (scope) {
          syncScope();
          toggle.title = toggle.title.replace("搜索标题", "搜索章节与源码标记");
          toggle.setAttribute("aria-label", toggle.title);
          input.setAttribute("aria-label", "搜索本章目录");
        }
        let paneSearchActive = false;
        let searchController: AbortController | null = null;
        const apply = () => {
          const q = paneSearchActive ? input.value.trim() : "";
          if (side === "left") {
            searchController?.abort();
            if (!q) {
              input.removeAttribute("aria-busy");
              sidebar.applyFilter("", null);
            } else {
              const controller = new AbortController();
              searchController = controller;
              input.setAttribute("aria-busy", "true");
              const selected = field();
              const options = { ...searchOpts };
              const matches = (text: string) =>
                tocMatches(selected === "all" ? text : normalizeText(text), q, options);
              if (sidebar.pagedOutline) sidebar.applyFilter(q, null, matches, options, selected);
              void sidebar.search(selected, matches, controller.signal).then(
                (result) => {
                  if (searchController !== controller || controller.signal.aborted) return;
                  input.removeAttribute("aria-busy");
                  sidebar.applyFilter(q, result, matches, options, selected);
                },
                (error) => {
                  if (controller.signal.aborted || searchController !== controller) return;
                  input.removeAttribute("aria-busy");
                  console.error("[directory search]", error);
                  sidebar.filterError(apply);
                },
              );
            }
          } else {
            filterChapters?.((title) => !q || tocMatches(title, q, searchOpts));
          }
          dispatchEvent(new Event("airi:workspace-changed"));
        };
        addEventListener("pagehide", () => searchController?.abort());
        const syncOptions = presentation.searchOptions
          ? searchOptions(bar, searchOpts, apply, false)
          : undefined;
        panes[side].addEventListener("airi:toc-fields", apply);
        const morph = bindSearchMorph(input.closest<HTMLElement>("[data-pane-search-shell]")!, {
          open: () => {
            paneSearchActive = true;
            bar.hidden = !presentation.searchOptions;
            apply();
          },
          close: () => {
            paneSearchActive = false;
            scope?.close();
            bar.hidden = true;
            apply();
          },
          input: apply,
        });
        controls.set(side, {
          snapshot: () => ({
            open: morph.isOpen(),
            value: input.value,
            options: { ...searchOpts },
            field: scope ? field() : undefined,
          }),
          restore(value) {
            const saved = value as Partial<SavedSearch> | undefined;
            if (presentation.searchOptions)
              for (const key of Object.keys(searchOpts) as Array<keyof SearchOptions>)
                searchOpts[key] = typeof saved?.options?.[key] === "boolean" ? saved.options[key] : false;
            if (scope) {
              scope.set(saved?.field);
              syncScope();
            }
            syncOptions?.();
            morph.restore({
              open: saved?.open === true,
              value: typeof saved?.value === "string" ? saved.value : "",
            });
          },
        });
      };
      bind("left");
      bind("right");
      return {
        snapshot: () =>
          Object.fromEntries([...controls].map(([side, control]) => [side, control.snapshot()])),
        restore(value: unknown) {
          const saved = value as Partial<Record<"left" | "right", unknown>> | undefined;
          for (const [side, control] of controls) control.restore(saved?.[side]);
        },
      };
    };
    const paneSearch = initPaneSearch();
    const workspace = initReaderWorkspace(
      {
        snapshot: () => ({ ...sidebar.snapshot(), paneSearch: paneSearch.snapshot() }),
        async restore(value, keepFolds, signal) {
          paneSearch.restore((value as { paneSearch?: unknown } | undefined)?.paneSearch);
          await sidebar.restore(value, keepFolds, signal);
        },
      },
      shards.foldWorkspace,
    );

    /* ---------- 拖动分割线：幽灵线预览，松手提交一次 ----------
     仍然不逐帧改栏宽,但原因与早先记录的不同,这里更正:

     旧结论说「贵的是全树 style+layout」。对照实验其实已经推翻了它 —— 在 #app 上
     写一个谁都不消费的自定义属性,和写真正解 grid 列的 --left-w 一样贵(实测
     389ms vs 428ms),而纯滚动是 0ms。一个没人读的属性不可能引起任何重排,所以
     那笔钱花在别处:自定义属性默认是继承属性,在 61 万节点的祖先上写一次,整棵
     子树的继承值缓存全部作废。是继承失效,不是布局。
     据此把栏宽注册成 @property inherits:false(见 app-frame.css),同一次提交实测
     428ms → 73ms。剩下的 73ms 才是那根 157 万 px 高的 grid 列真实重排,其中
     大头是 .content 的 width:95% —— 正文宽度是栏宽的函数,每次都要把所有文字
     重新排一遍;把正文列钉成固定 px 后是 20ms,但那会改变阅读列随栏宽缩放的
     既有观感,属于设计取舍,未擅自改。

     73ms/帧 ≈ 14fps,逐帧写仍然不够顺,所以幽灵线保留:拖动期间只挪一条 fixed
     幽灵线(transform,纯合成,与正文规模无关),松手时才提交给 grid 重排一次。
     变化在于那一次提交从近半秒降到 73ms,不再是可感的「一次性长卡顿」。 */
    const ghost = document.createElement("div");
    ghost.className = "drag-ghost";
    const ghostTip = document.createElement("span");
    ghostTip.className = "dg-tip";
    ghost.appendChild(ghostTip);
    document.body.appendChild(ghost);

    const bindDivider = (divider: HTMLElement) => {
      const side = divider.dataset.side as "left" | "right";
      const handle = divider.querySelector<HTMLElement>(".handle");
      if (!handle) return;
      const cancel = bindPointerGesture(handle, (e) => {
        e.preventDefault();
        divider.classList.add("active");
        app.classList.add("dragging-layout");

        const rect = app.getBoundingClientRect();
        const left = rect.left + paneStartInset();
        const startX = e.clientX;
        let targetW = state[side].open ? state[side].w : 0;
        let open = state[side].open;
        let moved = false;
        let raf = 0;
        let pendingX = 0;
        const widths = paneBudget();
        const flush = () => {
          raf = 0;
          ghost.style.transform = `translateX(${pendingX}px)`;
          ghost.classList.toggle("is-collapse", !open);
          ghostTip.textContent = open ? `${targetW}px` : "收起";
        };
        const onMove = (ev: PointerEvent) => {
          if (Math.abs(ev.clientX - startX) > 3) moved = true;
          if (!moved) return;
          ghost.classList.add("show");
          const raw = widths[side] + (ev.clientX - startX) * (side === "left" ? 1 : -1);
          if (raw < layout.paneSnapW) {
            open = false;
          } else {
            open = true;
            targetW = widths.resize(side, raw);
          }
          // 幽灵线落在「松手后分割线会在的位置」,而不是指针处:贴到侧栏最小宽 /
          // 收起 / 中间栏下限这三个夹取边界时,线会停住,预览与实际结果始终一致。
          const w = open ? targetW : 0;
          pendingX = Math.round(side === "left" ? left + w : rect.right - widths.rightEdge - w);
          if (!raf) raf = requestAnimationFrame(flush);
        };
        const clearPreview = () => {
          divider.classList.remove("active");
          app.classList.remove("dragging-layout");
          ghost.classList.remove("show");
          if (raf) cancelAnimationFrame(raf);
        };
        return {
          move: onMove,
          cancel: clearPreview,
          commit: () => {
            clearPreview();
            if (!moved) {
              togglePane(side);
              return;
            } // 纯点击手柄 = 折叠切换
            paneChoice[side] = state[side].open = open;
            if (open) {
              lastOpenedPane = side;
              state[side].w = targetW;
            }
            renderOverlayLayout();
            persist(side);
          },
        };
      });
      cancelDividers.push(cancel);
    };
    const divLeft = $("div-left");
    const divRight = $("div-right");
    if (divLeft) bindDivider(divLeft);
    if (divRight) bindDivider(divRight);

    /* ---------- 快捷键：统一使用 Control+Shift，避开 macOS Option 字符层 ---------- */
    document.addEventListener("keydown", (e: KeyboardEvent) => {
      if (isShortcutEditingTarget(e.target)) return;
      if (matches(SHORTCUTS.toggleLeftPane, e)) {
        consumePageShortcut(e);
        togglePane("left");
      } else if (matches(SHORTCUTS.toggleRightPane, e) && hasRightPane) {
        consumePageShortcut(e);
        togglePane("right");
      } else if (matches(SHORTCUTS.tocTitleSearch, e)) {
        if (panes.left.hasAttribute("data-bookmarks-open")) return;
        consumePageShortcut(e);
        const toggle = document.querySelector<HTMLButtonElement>(`.pane-search-toggle[data-pane="left"]`);
        toggle?.click();
      }
    });

    /* ---------- 顶栏收起 ---------- */
    const hideBtn = $("btn-hide");
    hideBtn?.addEventListener("click", () => {
      const focused = document.activeElement === hideBtn;
      setTopbar(false);
      if (focused) restoreBtn?.focus({ preventScroll: true });
    });
    restoreBtn?.addEventListener("click", () => {
      const focused = document.activeElement === restoreBtn;
      setTopbar(true);
      if (focused) hideBtn?.focus({ preventScroll: true });
    });
    onReaderPreferencesResume([LS.topbar], (values) => {
      const saved = values.get(LS.topbar);
      const visible = saved === null ? DEFAULTS.topbar : saved !== "0";
      if (topbar?.classList.contains("hidden") === !visible) return;
      setTopbar(visible);
    });

    /* ---------- Scrollspy + 面包屑 + 进度 ---------- */
    const crumbTrail = $("crumb-trail");
    const progress = $("progress");
    const links = new Map<string, import("./reader/outline/toc-records").TocRecord>();
    const homeArticle = contentWrap.querySelector(".content")!;
    let readingArticle = homeArticle;
    let readingPoint = createReadingPointLookup(readingArticle);
    for (const event of [
      "airi:content-materialized",
      "airi:content-evicting",
      "airi:review-window-materialized",
      "airi:review-window-evicted",
    ])
      contentWrap.addEventListener(event, (event) => {
        const root =
          (event as CustomEvent<{ root?: Element }>).detail?.root ??
          (event.target instanceof Element ? event.target : null);
        if (root) readingPoint.clear(root);
      });
    let headings: HTMLElement[] = [];
    let visibleHeadings: HTMLElement[] = [];
    let readingHeadingIndex = -1;
    const refreshHeadingVisibility = () => {
      readingPoint.clear();
      visibleHeadings = headings.filter(exposedReadingHeading);
      readingHeadingIndex = -1;
    };
    const mountedHeadings = () =>
      [...readingArticle.querySelectorAll<HTMLElement>(":is(h1,h2,h3,h4,h5,h6)[id]")].filter((heading) =>
        sidebar.pagedOutline ? !!heading.closest(".section-head") : links.has(heading.id),
      );
    // A development patch may replace the TOC and the heading set together.
    const bindHeadings = () => {
      links.clear();
      for (const record of sidebar.outlineRecords()) links.set(record.id, record);
      // Map insertion order follows the document, including nested section bodies.
      headings =
        readingArticle !== homeArticle || readingArticle.hasAttribute("data-logical-window")
          ? mountedHeadings()
          : (readerNavigation().sections?.map((row) => row.id) ?? [...links.keys()])
              .map((id) => document.getElementById(id))
              .filter((el): el is HTMLElement => !!el);
      refreshHeadingVisibility();
    };
    bindHeadings();

    let current: string | null = null;
    let crumbController: AbortController | null = null;
    addEventListener("pagehide", () => crumbController?.abort());
    const setActive = (id: string) => {
      if (current === id) return;
      crumbController?.abort();
      const controller = new AbortController();
      crumbController = controller;
      current = id;
      dispatchEvent(new CustomEvent("airi:reading-location", { detail: { id } }));
      if (!id) {
        if (crumbTrail) crumbTrail.replaceChildren();
        return;
      }
      const link = links.get(id);
      if (sidebar.pagedOutline || !link) {
        void sidebar.sectionTitle(id).then((title) => {
          if (controller.signal.aborted || current !== id || !crumbTrail) return;
          if (!title) {
            crumbTrail.replaceChildren();
            return;
          }
          const sep = document.createElement("span");
          sep.className = "crumb-sep";
          sep.textContent = "›";
          const section = document.createElement("span");
          section.className = "crumb-sec";
          section.textContent = title;
          crumbTrail.replaceChildren(sep, section);
        });
        return;
      }
      if (crumbTrail) {
        crumbTrail.innerHTML = "";
        const sep = document.createElement("span");
        sep.className = "crumb-sep";
        sep.textContent = "›";
        const sec = document.createElement("span");
        sec.className = "crumb-sec";
        sec.textContent = link.identity.title ?? id;
        crumbTrail.append(sep, sec);
        void link.text("crumbText", controller.signal).then(
          (text) => {
            if (!controller.signal.aborted && current === id) sec.textContent = text;
          },
          (error) => {
            if (!controller.signal.aborted) console.warn("[directory label]", error);
          },
        );
      }
    };
    let refreshScrollspy: (() => void) | undefined;
    addEventListener("airi:reader-resident-document", (event) => {
      readingArticle = (event as CustomEvent<{ content?: HTMLElement }>).detail.content ?? homeArticle;
      readingPoint = createReadingPointLookup(readingArticle);
      bindHeadings();
      current = null;
      if (readingArticle !== homeArticle) setActive(visibleHeadings[0]?.id ?? "");
      refreshScrollspy?.();
    });

    // A logical first window may contain only the middle of a long section.
    // Register following/membership now; absent heading DOM is temporary.
    if (headings.length || tocLoad || homeArticle.hasAttribute("data-logical-window")) {
      let raf = 0;
      let navigating: number | null = null;
      // 重算当前高亮（同步执行，主滚动在 window，读即时几何）：
      // 以「屏幕中线」为基准线找当前小节（与拖栏锚定共用 centerlineY，保证
      // 两边认定的「正在读」是同一行）；深度过滤后 best 对应的 TOC 链接可能
      // 被 hidden 屏蔽，向上找最近一个可见的祖先标题来高亮
      // （如只显示 H2 时，当前 H4 段高亮的是所在 H2）。
      const recompute = () => {
        if (activeReadingSurface() !== "document" || navigating !== null) return;
        // Even a binary search of distant rectangles expands skipped native
        // layout. Hit-test the visible reading point, then compare DOM order.
        const geometry = readerGeometry();
        // Near either end of a document a heading can be fully visible yet
        // unable to reach the reading line. Keep the explicit destination until
        // the reader moves or the heading is folded away.
        const headingId = retainedReadingAnchor()?.headingId;
        const heading = headingId && document.getElementById(headingId);
        if (heading) {
          const index = visibleHeadings.indexOf(heading);
          const band = readingHeadingBand(heading).getBoundingClientRect();
          if (index >= 0 && band.bottom > geometry.top && band.top < geometry.content.bottom) {
            readingHeadingIndex = index;
            setActive(heading.id);
            return;
          }
        }
        const x = (geometry.content.left + geometry.content.right) / 2,
          y = centerlineY();
        const occluded = geometry.occlusions.some(
          (rect) => x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom,
        );
        const previous = visibleHeadings[readingHeadingIndex];
        if (!occluded && previous) {
          const rect = readingHeadingBand(previous).getBoundingClientRect();
          const next = visibleHeadings[readingHeadingIndex + 1];
          const boundary = next && readingHeadingBand(next).getBoundingClientRect();
          const closedSection = previous.closest("[data-section-explicit-end]");
          // Most scroll frames stay between the same two resident headings.
          // Their current boxes prove the reading interval without asking the
          // browser to prepare the whole article's hit-test paint tree.
          if (
            rect.height > 0 &&
            rect.top <= y &&
            (!boundary || (boundary.height > 0 && boundary.top > y)) &&
            (!closedSection || closedSection.getBoundingClientRect().bottom > y)
          ) {
            setActive(previous.id);
            return;
          }
        }
        const node = readingPoint.at(x, y, occluded);
        if (!node) {
          // A jump straight to the wallpaper can skip the last card entirely.
          // Only the space past the article has an unambiguous preceding title.
          if (!occluded && visibleHeadings.length && y >= readingArticle.getBoundingClientRect().bottom) {
            readingHeadingIndex = visibleHeadings.length - 1;
            setActive(visibleHeadings[readingHeadingIndex].id);
          }
          return;
        }
        const best = headingAtReadingNode(visibleHeadings, node);
        if (!best) {
          // The introduction has no section. A virtual window inside a long
          // section can also lack its heading, but retains that section shell.
          if (!node.closest("[data-reader-section]")) {
            readingHeadingIndex = -1;
            setActive("");
          }
          return;
        }
        readingHeadingIndex = visibleHeadings.indexOf(best);
        setActive(best.id);
      };
      const onScroll = () => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          recompute();
          const max = documentScrollMaximum();
          if (progress) {
            progress.style.transform = `scaleX(${max > 0 ? Math.min(1, documentScrollPosition() / max) : 0})`;
          }
        });
      };
      refreshScrollspy = onScroll;
      addEventListener("scroll", onScroll, { passive: true });
      if (homeArticle.hasAttribute("data-logical-window")) {
        let membership = 0;
        const refresh = () => {
          if (membership) return;
          membership = requestAnimationFrame(() => {
            membership = 0;
            if (readingArticle !== homeArticle) return;
            headings = mountedHeadings();
            refreshHeadingVisibility();
            onScroll();
          });
        };
        for (const type of ["airi:content-materialized", "airi:content-evicted"])
          contentWrap.addEventListener(type, refresh);
      }
      const onFold = () => {
        refreshHeadingVisibility();
        onScroll();
      };
      addEventListener("airi:section-visibility", onFold);
      contentWrap.addEventListener(
        "toggle",
        (event) => {
          const owner = event.target;
          if (
            owner instanceof HTMLDetailsElement &&
            readingArticle.contains(owner) &&
            owner.querySelector(":is(h1,h2,h3,h4,h5,h6)[id]")
          )
            onFold();
        },
        true,
      );
      const refreshOutline = () => {
        bindHeadings();
        current = null;
        recompute();
      };
      panes.left.addEventListener("airi:toc-ready", refreshOutline);
      addEventListener("compiler:patch-committed", (event) => {
        const detail = (event as CustomEvent<{ outline?: boolean; roots?: Element[] }>).detail;
        for (const root of detail?.roots ?? []) readingPoint.clear(root);
        if (detail?.outline) refreshOutline();
      });
      /* 初次高亮和后续滚动都只命中正在阅读的区域。 */
      const initScrollspy = () => {
        addEventListener("airi:reader-layout", (event) => {
          if (readerLayoutChangesGeometry(event)) {
            // The cached block reads its current rectangle. A width/height or
            // distant shard change cannot introduce a heading inside it; only
            // mutations touching that block invalidate its document identity.
            onScroll();
          }
        });
        addEventListener("airi:reader-navigation", (event) => {
          const { active, revision } = (event as CustomEvent).detail;
          if (active) {
            navigating = revision;
            return;
          }
          if (navigating !== null && navigating !== revision) return;
          navigating = null;
          onScroll();
        });
        addEventListener("airi:reader-ready", onScroll, { once: true });
        onScroll();
      };
      // 深度滑条变化时立即重评当前高亮（见 applyDepth）。
      // 不能用 onScroll()：它被 rAF 节流守卫 if (raf) return 吞掉 ——
      // 深度变化往往紧跟一次滚动，上一次 rAF 还没落，重评请求就丢了。
      // 直接同步调 recompute，保证滑条每次改动都刷新高亮。
      (window as any).__airiRespy = recompute;
      initScrollspy();
    }
    initMascotOpacity();
    /* ---------- 立绘显示独立于可调浓度 ---------- */
    const applyMascot = (on: boolean) => {
      document.body.classList.toggle("mascot-off", !on);
      $("btn-mascot")?.setAttribute("aria-pressed", String(on));
    };
    const savedMascot = lsGet(LS.mascot);
    applyMascot(savedMascot === null ? DEFAULTS.mascot : savedMascot !== "0");
    onReaderPreferencesResume([LS.mascot], (values) => {
      const saved = values.get(LS.mascot);
      applyMascot(saved === null ? DEFAULTS.mascot : saved !== "0");
    });
    $("btn-mascot")?.addEventListener("click", () => {
      const on = document.body.classList.contains("mascot-off");
      applyMascot(on);
      lsSet(LS.mascot, on ? "1" : "0");
    });

    performance.mark("docs-boot:shell-ready");
    performance.measure("docs-boot:shell", "docs-boot:start", "docs-boot:shell-ready");
    setBootStage("search", bootCopy.search);
    await yieldReaderTask();
    /* 这些入口只绑定少量委托监听器；图形几何会在后面的独立加载阶段分帧
     完成，不能把整章压进同一个 DOMContentLoaded 长任务。 */
    initReviewDiff();
    measureBootStep("search", () =>
      initSearch(contentWrap, () => {
        if (topbar?.inert) setTopbar(true);
      }),
    );
    const article = contentWrap.querySelector<HTMLElement>("article.content");
    if (article) {
      composedReader?.initLogicalSelection(article);
      initShardSelection(article, workspace.projectFolds);
    }
    measureBootStep("region-scrollbars", initRegionScrollbars);
    measureBootStep("crumb", initCrumbOverflow);
    /* 只发起取清单，不等它回来：顶栏填版本号与「发布变了没有」都不该拖住首屏。 */
    void showReleaseVersion();
    measureBootStep("release-watch", initReleaseWatch);

    setBootStage("context-map", bootCopy.contextMap);
    await yieldReaderTask();
    measureBootStep("gauge", () => initGaugeInteractions(contentWrap));
    measureBootStep("bytelayout", () => initBytelayoutInteractions(contentWrap));
    measureBootStep("reticle", initReticle);
    initDslMotion(contentWrap);
    measureBootStep("dsl-details", () => initDslDetails(contentWrap));
    measureBootStep("selectable-block-titles", () => initSelectableBlockTitles(contentWrap));
    measureBootStep("dsl-tree-sources", () => initDslTreeSourceToggles(contentWrap));
    measureBootStep("drag-scroll", () => initCustomBlockDragScroll(contentWrap));

    setBootStage("dsl-layout", bootCopy.layout);
    await yieldReaderTask();
    await measureBootStepAsync("dsl-text-layout", () => visualOwnersReady);
    pinnedDslHeaders = measureBootStep("pinned-dsl-headers", () => initPinnedDslHeaders(contentWrap));
    await measureBootStepAsync("visual-owners", () =>
      prepareDocumentVisualLayouts(contentWrap, { activateDeferred: false }),
    );
    // Finish the visible screen before opening the reader. The viewport
    // observer fills its surrounding band once the document is interactive.
    if (!shards.readingWindow)
      await measureBootStepAsync("shard-viewport", () =>
        shards.warmViewport(initialHashTarget, undefined, "visible"),
      );
    /* 浏览器在脚本接管前已经按 SSR/固有高度完成一次 hash 定位。
     视口周边的 Chain/Diagram 提交真实高度后，再用同一锚点校正一次；
     之后的跨页书签恢复仍可以覆盖它，因此两种入口不会争抢滚动位置。 */
    if (initialHashTarget?.isConnected && !new URLSearchParams(location.search).has("find")) {
      initialHashTarget.scrollIntoView({
        block: "start",
        inline: "nearest",
        behavior: "auto",
      });
    }
    setBootStage("bookmark", bootCopy.bookmarks);
    await measureBootStepAsync("bookmarks", () =>
      initBookmarks(reopenOutline, () => {
        if (!viewport.drawer || !state.left.open) return;
        paneChoice.left = false;
        state.left.open = false;
        render();
      }),
    );
    if (workspace.initial) {
      setBootStage("workspace", bootCopy.workspace);
      await measureBootStepAsync("workspace", () => workspace.restore());
    }
    if ((shards.readingWindow || workspace.initial) && activeReadingSurface() === "document")
      await shards.warmViewport();
    if (finishStartup) {
      const boot = $("boot-screen");
      boot?.setAttribute("data-boot-presenting", "");
      try {
        await finishStartup();
      } finally {
        boot?.removeAttribute("data-boot-presenting");
      }
    }
    /* 给初始视口内 Ownership 的滚动定位和 ResizeObserver 基线两帧落盘；
     随后核对「已接近视口」的客户端几何 ready 标记。显式延迟块保留
     SSR 回退几何，不再无限期占用加载屏障。 */
    await nextPaint();
    // ResizeObserver may invalidate a canvas on this very frame. Commit that
    // queued resize before auditing ready flags; do not reroute every object.
    // Anchor restoration may promote deferred geometry after the first paint.
    await waitForDslLayout(contentWrap, 10000, {
      allowDiagramErrors: true,
      onFrame: flushPendingOwnershipLayouts,
    });
    if (inspection) await measureBootStepAsync("dsl-inspection", () => inspection.start());
    commitInitialVisualLayout(contentWrap);
    finishBoot();
    initReaderMedia(contentWrap);
    if (!workspace.initial) {
      void workspace.restore(null);
      if (initialHashTarget?.isConnected) {
        void navigateToReadingTarget(initialHashTarget);
      } else if (location.hash) {
        try {
          void navigateToReadingTarget(documentHash());
        } catch {
          /* malformed foreign hash */
        }
      }
    }
    // Commit the reader's first visible frame before the optional map controller
    // builds its mirrors.
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        setTimeout(() => {
          readingExperienceMilestone("map-requested");
          void initReadingMap(contentWrap, shards.readingPending);
        }, 0),
      ),
    );
  } catch (error) {
    failBoot(error);
  }
}
/* gauge 的卡片、真实刻度、引导线和所处区间是一组信息。悬浮/键盘聚焦
   任一端时突出整组，其余内容降噪；不做几何读取，不增加滚动/缩放负担。 */
const gaugeBound = new WeakSet<HTMLElement>();
function initGaugeInteractions(contentWrap: HTMLElement): void {
  contentWrap.querySelectorAll<HTMLElement>(".gauge .gg-body").forEach((body) => {
    if (gaugeBound.has(body)) return;
    gaugeBound.add(body);
    const keyed = (key: string) =>
      body.querySelectorAll<HTMLElement | SVGElement>(`[data-gg-key="${CSS.escape(key)}"]`);
    const spans = [...body.querySelectorAll<HTMLElement>(".gg-span")];
    const setKey = (key: string, on: boolean) => {
      const item = body.querySelector<HTMLElement>(`.gg-item[data-gg-key="${CSS.escape(key)}"]`);
      const pos = Number(item?.dataset.ggPos);
      body.classList.toggle("has-gg-focus", on);
      keyed(key).forEach((el) => el.classList.toggle("is-related", on));
      spans.forEach((span) => {
        const inside = Number(span.dataset.ggA) <= pos && pos <= Number(span.dataset.ggB);
        span.classList.toggle("is-related", on && inside);
      });
    };
    body.querySelectorAll<HTMLElement>(".gg-card[data-gg-key]").forEach((card) => {
      const key = card.dataset.ggKey!;
      card.addEventListener("mouseenter", () => setKey(key, true));
      card.addEventListener("mouseleave", () => setKey(key, false));
      card.addEventListener("focusin", () => setKey(key, true));
      card.addEventListener("focusout", () => setKey(key, false));
    });
    spans.forEach((span) => {
      const setSpan = (on: boolean) => {
        const a = Number(span.dataset.ggA),
          b = Number(span.dataset.ggB);
        body.classList.toggle("has-gg-focus", on);
        span.classList.toggle("is-related", on);
        body.querySelectorAll<HTMLElement>(".gg-item[data-gg-key]").forEach((item) => {
          const pos = Number(item.dataset.ggPos);
          const related = on && a <= pos && pos <= b;
          keyed(item.dataset.ggKey!).forEach((el) => el.classList.toggle("is-related", related));
        });
      };
      span.addEventListener("mouseenter", () => setSpan(true));
      span.addEventListener("mouseleave", () => setSpan(false));
      span.addEventListener("focusin", () => setSpan(true));
      span.addEventListener("focusout", () => setSpan(false));
    });
  });
}

// The compiled classic entry follows the complete reader shell, article and
// its inline content. Native minimap resources can follow it by many megabytes;
// the reader must not wait for that unrelated tail to finish parsing.
const stagedReaderEntry =
  document.documentElement.dataset.nativeMinimap === "4" &&
  !!document.currentScript &&
  !!document.getElementById("reader-navigation") &&
  !!document.getElementById("content-wrap");
if (document.readyState === "loading" && !stagedReaderEntry) {
  document.addEventListener("DOMContentLoaded", () => {
    void init();
  });
} else {
  void init();
}
