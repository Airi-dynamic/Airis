import { presentExplorerRow } from "./outline/reader-explorer-row";
import { bindEdgeImpact } from "./navigation/edge-impact";
import { initSymbolFrames } from "./outline/reader-symbol-layout";
import {
  adoptTocRecords,
  stageTocMarkup,
  syncOutlineFold,
  takeTocRecords,
  TocRecord,
} from "./outline/toc-records";
import { tocPayloadSource, tocPayloadText } from "./outline/toc-payload";
import { loadPayload } from "../resources/payloads";
import { readInlineContent } from "../reading/windows/inline-content";
import { OutlineNavigationModule, OutlineViewport } from "./outline/reader-outline-navigation";
import {
  SourceNavigationModule,
  repositoryNavigationFiles,
  sourceRowExpandable,
  type File,
  type Row,
} from "./navigation/reader-source-navigation";
import {
  setSectionFolded,
  preserveReadingPosition,
  setReadingDisclosure,
  setReadingSectionFolds,
} from "../reading/windows/section-folds";
import { notifyReaderLayout } from "../reading/layout/reader-geometry";
import { activeReadingSurface, initReaderSurfaces, notifySidebarLayout } from "./reader-surface";
import { snapRangeValue, syncRangeControl } from "../code/range-controls";
import { cloneOutlinePreview } from "./reader-preview";
import { $, LS, hasSelectionRange, lsGet, lsSet } from "../util";
import { DEFAULTS } from "./preferences/defaults";
import { onReaderPreferencesResume } from "./preferences/reader-preferences-resume";
import { TocWindow } from "./outline/toc-window";
import { yieldReaderTask } from "../virtual/cooperative-yield";
import {
  logicalOutlineFromPage,
  type LogicalOutlineRecord,
  type LogicalOutlineDepth,
} from "../logical/body/logical-outline";
import type { SearchOptions } from "../search/engine/types";
import { matchesTocFields, tocFieldsFromMarkup, type TocSearchScope } from "../search/results/toc";
import {
  omitOutlineSources,
  outlineSourceLevels,
  presentOutlineSourceSummary,
  summarizeOutlineSources,
} from "./outline/reader-outline-sources";
import { syncOutlineDetails } from "./outline/reader-outline-details";
import { registerReadingProjectionParticipant } from "../reading/windows/reading-projection";
import { presentation } from "../../shared/reader/reader-presentation";
import { logicalSectionState } from "../logical/state/logical-reading-state";
import type { LogicalSectionFold } from "../logical/state/logical-section-state";
import { preparedSidebar } from "../minimap/minimap-prepared-sidebar";
import { readerTouchMedia } from "./reader-layout-media";

let sectionPreview: (id: string, signal: AbortSignal) => Promise<HTMLElement | null> = async () => null;
export const readerSectionPreview = (id: string, signal: AbortSignal) => sectionPreview(id, signal);

export { readerNavigation, type NavigationManifest } from "./outline/reader-navigation-data";
import { readerNavigation } from "./outline/reader-navigation-data";
import { playEnter, setPresent } from "./presence";
const currentPage = () => decodeURIComponent(location.pathname.split("/").at(-1) ?? "");
const followIdleMs = 1000;
const followScrollIdleMs = 300;
const directoryRail = '[data-scroll-region="left"],[data-scroll-region="explorer"]';
const directoryMap = '[data-reader-minimap][data-minimap-provider="outline"]';
const directorySurface = `#pane-left,.pane-search-field-menu,${directoryRail},${directoryMap}`;
const mainSurface = '#content-wrap,#reading-map,[data-scroll-region="document"]';
const readingArea = (target: EventTarget | null) => {
  if (!(target instanceof Element)) return;
  if (target.closest(directorySurface)) return "directory";
  const map = target.closest<HTMLElement>("[data-reader-minimap]");
  if (map && map.dataset.minimapProvider !== "document") return;
  if (target.closest(mainSurface)) return "main";
};

async function readTocMarkup(nav: HTMLElement, signal: AbortSignal) {
  const inline = nav.nextElementSibling;
  if (inline?.hasAttribute("data-toc-content")) return readInlineContent(inline, signal);
  const { url, digest, physical } = tocPayloadSource(nav);
  return tocPayloadText(await loadPayload(url, digest, signal, physical ? null : undefined, "parallel"));
}

export function startTocPayload() {
  const nav = document.querySelector<HTMLElement>('nav[data-toc-payload="1"]');
  if (!nav) return;
  if (document.getElementById("airi-logical-outline")) {
    delete nav.dataset.tocPayload;
    return;
  }
  const controller = new AbortController(),
    { signal } = controller,
    digest = nav.dataset.shardDigest;
  const ready = (async () => {
    const staged = nav.cloneNode(false) as HTMLElement;
    await stageTocMarkup(staged, await readTocMarkup(nav, signal), { signal });
    signal.throwIfAborted();
    // A development patch can admit new rows while the first root is in flight.
    if (!nav.isConnected || nav.dataset.shardDigest !== digest) return;
    adoptTocRecords(staged, nav);
    delete nav.dataset.tocPayload;
  })();
  // The request can settle before the sidebar attaches its status handler.
  void ready.catch(() => {});
  return { ready, digest, abort: () => controller.abort() };
}

/** One host, with independently scrollable outline and virtual source-tree projections. */
export function initReaderSidebar(pane: HTMLElement, initialTocLoad?: ReturnType<typeof startTocPayload>) {
  initReaderSurfaces();
  const nav = pane.querySelector<HTMLElement>("[data-reader-outline]")!;
  const inlineToc = nav.nextElementSibling;
  nav.classList.add("reader-outline-surface");
  nav.tabIndex = -1;
  const lifetime = new AbortController(),
    paged = !!document.getElementById("airi-logical-outline");
  let tocLoad: ReturnType<typeof startTocPayload>;
  let tocSettled: Promise<void> | undefined;
  let pendingOutlineScroll: number | undefined;
  initSymbolFrames(pane, lifetime.signal);
  const navigationManifest = () => {
    const value = readerNavigation();
    // The old wire remains readable while its producer migrates. This sidebar
    // retains only the paged directory, never a second complete section table.
    return paged ? { ...value, sections: [] } : value;
  };
  let manifest = navigationManifest();
  let sourceModule = new SourceNavigationModule(manifest.files ?? [], currentPage());
  let repositoryModule = new SourceNavigationModule(
    repositoryNavigationFiles(manifest.repositories ?? [], manifest.files ?? []),
    currentPage(),
  );
  let outlineModule = new OutlineNavigationModule(manifest.sections);
  let byId = outlineModule.byId;
  let items = takeTocRecords(nav);
  const outlineViewport = new OutlineViewport(nav, items);
  const logicalOutline = logicalOutlineFromPage(nav, outlineViewport);
  const readAutoFollow = (value: string | null) =>
    value === null ? DEFAULTS.outline.autoFollow : value === "1";
  const readSourceCutoff = (value: string | null) => {
    const level = Number(value);
    return snapRangeValue(
      value !== null && Number.isFinite(level) ? level : DEFAULTS.outline.sourceCutoff,
      outlineSourceLevels,
    );
  };
  let autoFollow = readAutoFollow(lsGet(LS.tocFollow));
  let sourceCutoff = readSourceCutoff(lsGet(LS.tocSourceCutoff));
  const sections = new Map(items.map((item) => [item.id, item]));
  sectionPreview = async (id, signal) => {
    if (logicalOutline) {
      const record = await logicalOutline.get(id, signal);
      if (!record) return null;
      const [item, sources] = await Promise.all([
        logicalOutline.item(record, signal),
        logicalOutline.sourceSummary(record, signal),
      ]);
      omitOutlineSources(item, record.depth <= sourceCutoff);
      presentOutlineSourceSummary(item, sources);
      return cloneOutlinePreview(item);
    }
    const record = sections.get(id);
    if (!record) return null;
    const markup = await record.prepare(signal);
    signal.throwIfAborted();
    return cloneOutlinePreview(record.render(markup));
  };
  const navFolds = new Map<string, boolean>();
  const { outlineControlsBody, outlineDepth } = presentation;
  const outlineSectionState = () => (outlineControlsBody ? logicalSectionState() : undefined);
  let nativeSections = outlineSectionState();
  if (logicalOutline && outlineControlsBody)
    registerReadingProjectionParticipant(
      (next, signal, context) => logicalOutline!.prepareVisibility(next, signal, context?.sections),
      lifetime.signal,
    );
  let activeSectionFolds = new Map<string, LogicalSectionFold>();
  let navDepth = outlineDepth;
  let activePath = new Map<string, LogicalOutlineRecord>(),
    activePreparation: AbortController | undefined;
  const sectionRow = (id: string, item?: HTMLElement) =>
    logicalOutline
      ? ((item && logicalOutline.recordFor(item)) ?? activePath.get(id) ?? logicalOutline.renderedRecord(id))
      : byId.get(id);
  const sectionFolded = (id: string, item?: HTMLElement, previous?: LogicalOutlineRecord) => {
    const row = sectionRow(id, item) ?? previous,
      parent = logicalOutline
        ? !!row && "ordinal" in row && row.end > row.ordinal + 1
        : outlineModule.parents.has(id);
    return (
      (nativeSections
        ? (logicalOutline?.foldFor(id, item)?.folded ?? activeSectionFolds.get(id)?.folded)
        : undefined) ??
      navFolds.get(id) ??
      (parent && navDepth !== undefined && (row?.depth ?? 0) >= navDepth)
    );
  };
  const sectionAncestor = (parent: string, child: string) =>
    logicalOutline
      ? child === active && parent !== child && activePath.has(parent)
      : outlineModule.isAncestor(parent, child);
  const navManual = new Set<string>();
  const treeState = new Map<string, boolean>();
  const temporarySections = new Set<string>();
  // A directory-only toggle acts on the children currently shown. Following
  // a descendant can reveal that branch without editing the saved depth.
  // Body controls still describe the disclosure in the document itself.
  const outlineFolded = (id: string, item?: HTMLElement) =>
    (outlineControlsBody || !temporarySections.has(id)) && sectionFolded(id, item);
  const temporaryFiles = new Set<string>();
  const activeFiles = new Set<string>();
  let bookmarksPanel: HTMLElement | null = null,
    bookmarksOpen = false,
    explorerOpen = false,
    searchExplorer: boolean | undefined,
    searchPending = false,
    searchFailed = false;
  let active = "",
    browsingDirectory = false,
    query = "";
  let searchVisible: Set<TocRecord> | null = null;
  let visibleOutlineCount = 0;
  let searchFiles: File[] = [];
  let sourceMatches: (text: string) => boolean = () => true;
  let filterApproximate = false;
  let searchField: TocSearchScope = "all";
  const searchTreeState = new Map<string, boolean>();
  let savedSearchScroll: { outline: number; explorer: number } | null = null;
  let treeFocusKey: string | null = null;
  const focusLifetime = new AbortController();
  let treeRows: Row[] = [],
    followTimer = 0,
    lastDirectoryScroll = 0,
    readingReturn: { at: number; idle: number } | undefined,
    pointerInDirectory: number | undefined,
    workspaceRestoring = false,
    restoredPosition = false;
  // The browser may flush document style when a selection getter is read.
  // Directory following runs during scrolling, so consume the selection event instead.
  let textSelected = hasSelectionRange();
  const panel = document.createElement("div");
  let residentOutline: { nav: HTMLElement; viewport: OutlineViewport; items: TocRecord[] } | undefined;
  panel.className = "reader-sidebar-body";
  panel.dataset.readerSidebar = "";
  nav.before(panel);
  const explorer = document.createElement("div");
  explorer.className = "reader-explorer";
  explorer.id = "reader-explorer";
  explorer.inert = true;
  explorer.dataset.readerSurface = "explorer";
  explorer.setAttribute("role", "tree");
  explorer.setAttribute("aria-label", "源码与讲解");
  explorer.tabIndex = 0;
  const directoryInput = (event: Event) => {
    if (event instanceof PointerEvent && event.type === "pointerdown" && event.button === 0)
      pointerInDirectory = event.pointerId;
    pauseFollowing();
  };
  const directoryListener = { capture: true, passive: true, signal: lifetime.signal };
  for (const type of ["wheel", "pointerdown", "keydown", "focusin", "touchstart"]) {
    document.addEventListener(
      type,
      (event) => {
        if (readingArea(event.target) === "directory") directoryInput(event);
      },
      directoryListener,
    );
  }
  for (const type of ["pointerup", "pointercancel"] as const)
    addEventListener(
      type,
      (event) => {
        if (pointerInDirectory !== event.pointerId) return;
        pointerInDirectory = undefined;
        pauseFollowing();
        if (
          event.type === "pointerup" &&
          readingArea(document.elementFromPoint(event.clientX, event.clientY)) === "main"
        )
          resumeFollowing();
      },
      { capture: true, passive: true, signal: lifetime.signal },
    );
  nav.addEventListener(
    "scroll",
    () => {
      if (browsingDirectory) {
        lastDirectoryScroll = performance.now();
        scheduleFollowing();
      }
    },
    { passive: true, signal: lifetime.signal },
  );
  document.addEventListener(
    "selectionchange",
    () => {
      const selection = getSelection();
      textSelected = hasSelectionRange(selection);
      if (textSelected && nav.contains(selection?.anchorNode ?? null)) pauseFollowing();
      else scheduleFollowing();
    },
    { signal: lifetime.signal },
  );
  const empty = document.createElement("p");
  empty.className = "reader-tree-empty";
  empty.textContent = "源码范围未交付";
  const spacer = document.createElement("div");
  spacer.className = "reader-tree-spacer";
  explorer.append(empty, spacer);
  const edge = document.createElement("button");
  edge.className = "reader-explorer-edge";
  edge.type = "button";
  const bottomPanel = document.querySelector<HTMLDetailsElement>("details[data-reader-bottom-panel][id]");
  const syncBottomPanel = () => edge.setAttribute("aria-expanded", String(bottomPanel?.open));
  edge.setAttribute("aria-controls", bottomPanel?.id ?? explorer.id);
  edge.setAttribute("aria-label", bottomPanel?.getAttribute("aria-label") ?? "切换源码文件树");
  if (bottomPanel) {
    edge.dataset.readerPanelTrigger = "";
    edge.title = edge.getAttribute("aria-label")!;
    bottomPanel.addEventListener("toggle", syncBottomPanel, { signal: lifetime.signal });
    syncBottomPanel();
  }
  const searchEmpty = document.createElement("p");
  searchEmpty.className = "reader-sidebar-empty";
  searchEmpty.setAttribute("role", "status");
  searchEmpty.setAttribute("aria-live", "polite");
  searchEmpty.setAttribute("aria-atomic", "true");
  searchEmpty.textContent = "目录和源码中没有匹配项。请更换关键词。";
  searchEmpty.hidden = true;
  const outlineStatus = document.createElement("p");
  outlineStatus.className = "reader-sidebar-empty";
  outlineStatus.hidden = true;
  const outlineMessage = document.createElement("span");
  outlineMessage.setAttribute("role", "status");
  const outlineRetry = document.createElement("button");
  outlineRetry.type = "button";
  outlineRetry.className = "reader-notice-action";
  outlineRetry.textContent = "重试目录";
  outlineRetry.hidden = true;
  outlineRetry.addEventListener(
    "click",
    () => {
      if (!tocSettled) observeTocLoad(startTocPayload());
    },
    { signal: lifetime.signal },
  );
  outlineStatus.append(outlineMessage, " ", outlineRetry);
  panel.append(explorer, nav, outlineStatus, searchEmpty);
  if (inlineToc?.hasAttribute("data-toc-content")) nav.after(inlineToc);
  (bottomPanel ? (pane.closest("#app") ?? panel) : panel).append(edge);
  const depth = document.getElementById("toc-depth") as HTMLInputElement | null;
  const depthControl = depth?.closest<HTMLElement>("label");
  const depthValue = document.getElementById("toc-depth-value") as HTMLOutputElement | null;
  let depthRevision = 0,
    depthIntent: { level: number; edit: number } | undefined;
  function updateDepth(reset = false) {
    if (!depth) return;
    const revision = ++depthRevision;
    const apply = (range?: LogicalOutlineDepth) => {
      if (revision !== depthRevision) return;
      if (!range) {
        depth.closest<HTMLElement>("label")!.hidden = true;
        return;
      }
      depth.min = String(range.min);
      depth.max = String(range.max);
      if (depthIntent) depth.value = String(depthIntent.level);
      else if (navDepth !== undefined) depth.value = String(navDepth);
      else if (reset) depth.value = depth.max;
      syncRangeControl(depth);
      depth.closest<HTMLElement>("label")!.hidden = depth.min === depth.max;
      if (depthValue) depthValue.value = `H${depth.value}`;
    };
    if (residentOutline) {
      apply();
      return;
    }
    if (logicalOutline) {
      void logicalOutline
        .depths(lifetime.signal)
        .then(apply)
        .catch((error) => {
          if (error?.name !== "AbortError") console.error("目录深度摘要读取失败", error);
        });
      return;
    }
    const levels = outlineModule.depths();
    if (levels.length) apply({ min: Math.min(...levels), max: Math.max(...levels) });
  }
  function refreshDirectory() {
    syncOutline();
    updateDepth(true);
    buildTree();
    notifySidebarLayout("explorer");
  }
  let sourceSummaryRecords: TocRecord[] | undefined;
  let sourceSummaryCutoff: number | undefined;
  let sourceSummaryRequest: AbortController | undefined;
  function prepareOutlineSources() {
    if (sourceSummaryRecords === items && sourceSummaryCutoff === sourceCutoff) return;
    sourceSummaryRequest?.abort();
    const records = items,
      cutoff = sourceCutoff;
    sourceSummaryRecords = records;
    sourceSummaryCutoff = cutoff;
    if (!records.some((item) => !item.leaf && item.depth > cutoff)) return;
    const controller = new AbortController();
    sourceSummaryRequest = controller;
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    const prepare = async () => {
      const summaries = await summarizeOutlineSources(
        records,
        (row) => row.sourceLocations(signal),
        signal,
        cutoff,
      );
      signal.throwIfAborted();
      if (records !== items || !summaries.size) return;
      for (const [owner, sources] of summaries) owner.inheritedSources = sources;
      outlineViewport.invalidateLayout();
      outlineViewport.refresh(items);
      notifySidebarLayout("outline", { geometry: true });
    };
    void prepare().catch((error) => {
      if (!signal.aborted) {
        sourceSummaryRecords = undefined;
        console.error("目录源码范围准备失败", error);
      }
    });
  }
  function syncOutline(placementOnly = false) {
    if (logicalOutline) {
      nativeSections = outlineSectionState();
      logicalOutline.configure({
        folds: navFolds,
        depth: navDepth,
        temporary: temporarySections,
        query,
        field: searchField,
        matches: sourceMatches,
        approximate: filterApproximate,
        state: nativeSections,
      });
      return;
    }
    const collapsed: number[] = [];
    visibleOutlineCount = 0;
    for (const item of items) {
      const id = item.id,
        level = item.depth;
      while (collapsed.length && collapsed.at(-1)! >= level) collapsed.pop();
      const folded = outlineControlsBody ? (navFolds.get(id) ?? false) : outlineFolded(id);
      item.leaf = !outlineModule.parents.has(id);
      item.omitSources = level <= sourceCutoff;
      if (item.omitSources) item.inheritedSources = undefined;
      item.hidden = query ? !searchVisible?.has(item) : collapsed.length > 0;
      if (!item.hidden) visibleOutlineCount++;
      item.ancestorFolded = collapsed.length > 0;
      item.folded = folded;
      if (folded && !temporarySections.has(id)) collapsed.push(level);
      item.ancestor = !!active && sectionAncestor(id, active);
    }
    prepareOutlineSources();
    outlineViewport.setActive(active);
    outlineViewport.refresh(items);
    notifySidebarLayout("outline", { geometry: placementOnly });
  }
  function canCenterActive() {
    return !browsingDirectory && !workspaceRestoring && !restoredPosition && !textSelected;
  }
  function canFollowOutline() {
    return autoFollow && !query && !nav.inert && canCenterActive();
  }
  function scheduleFollowing() {
    clearTimeout(followTimer);
    if (
      !autoFollow ||
      nav.inert ||
      query ||
      workspaceRestoring ||
      activeReadingSurface() !== "document" ||
      pointerInDirectory !== undefined ||
      (!browsingDirectory && !restoredPosition) ||
      !readingReturn ||
      textSelected
    )
      return;
    followTimer = window.setTimeout(
      () => {
        if (document.hidden || hasSelectionRange()) return;
        readingReturn = undefined;
        browsingDirectory = restoredPosition = false;
        if (!activePreparation) centerActive();
      },
      Math.max(
        0,
        Math.ceil(Math.max(readingReturn.at, lastDirectoryScroll) + readingReturn.idle - performance.now()),
      ),
    );
  }
  function pauseFollowing() {
    browsingDirectory = true;
    readingReturn = undefined;
    logicalOutline?.cancelFollowing();
    outlineViewport.cancelFollowing();
    clearTimeout(followTimer);
  }
  function centerActive() {
    if (!canCenterActive()) {
      logicalOutline?.cancelFollowing();
      outlineViewport.cancelFollowing();
      return;
    }
    if (logicalOutline && canFollowOutline())
      void logicalOutline.reveal(active, true, undefined, canFollowOutline).catch((error) => {
        if (error?.name !== "AbortError") console.error(error);
      });
    else if (!active && canFollowOutline()) {
      outlineViewport.cancelFollowing();
      outlineViewport.scrollFollowing(0);
    }
    let item = sections.get(active);
    while (item?.hidden) item = sections.get(byId.get(item.id)?.parent ?? "");
    if (!logicalOutline && item && canFollowOutline() && nav.clientHeight > 0)
      outlineViewport.reveal(item, true);
    const index = treeRows.findIndex((row) => row.section === active && !row.foreign);
    const fallback = treeRows.findIndex((row) => row.kind === "file" && activeFiles.has(row.file!.key));
    const at = activeReadingSurface() !== "document" ? fallback : index >= 0 ? index : fallback;
    if (at >= 0 && !explorer.inert && explorer.clientHeight > 0) {
      explorer.scrollTop = treeOffsets[at] - explorer.clientHeight / 2 + rowHeight() / 2;
      renderTree();
    }
  }
  let treeOffsets = [0],
    treeWidth = 0,
    treeFrame = 0;
  let renderedTree: { rows: Row[]; offsets: number[]; start: number; end: number; width: number } | null =
    null;
  // Files retain Explorer density; explanation rows own measured multiline heights.
  const treeHeights = new Map<string, number>();
  let treeContentRevision = 0,
    treeVersion = 0;
  let treePositions = new Map<string, number>();
  const touchLayout = readerTouchMedia();
  function rowHeight(): number {
    return touchLayout.matches ? 44 : 22;
  }
  function indexTree() {
    // The native inventory contains the complete scoped file/explanation
    // hierarchy. Filtering can reparent its rows; repository rows are a
    // separate projection. Neither borrows heights from the scoped inventory.
    const prepared = query ? null : preparedSidebar("explorer", explorer),
      saved = new Map<string, number>(
        (prepared?.rows ?? []).map((row: { id: string; height: number }) => [row.id, row.height]),
      );
    treeOffsets = [0];
    treePositions = new Map();
    for (let index = 0; index < treeRows.length; index++) {
      treePositions.set(treeRows[index].key, index);
      treeOffsets.push(
        treeOffsets.at(-1)! +
          (treeRows[index].kind === "section"
            ? (treeHeights.get(treeRows[index].key) ??
              (treeRows[index].repository ? undefined : saved.get(treeRows[index].key)) ??
              rowHeight())
            : rowHeight()),
      );
    }
    spacer.style.height = treeOffsets.at(-1)! + "px";
  }
  function treeIndexAt(y: number) {
    let lo = 0,
      hi = treeRows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (treeOffsets[mid + 1] <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function scheduleTree() {
    if (!treeFrame)
      treeFrame = requestAnimationFrame(() => {
        treeFrame = 0;
        renderTree();
      });
  }
  const treeResize = new ResizeObserver(() => {
    const width = explorer.clientWidth,
      resized = width > 0 && width !== treeWidth;
    if (resized) {
      treeWidth = width;
      treeVersion++;
      const anchor = treeIndexAt(explorer.scrollTop),
        offset = explorer.scrollTop - (treeOffsets[anchor] ?? 0);
      indexTree();
      explorer.scrollTop = (treeOffsets[anchor] ?? 0) + offset;
    }
    // ResizeObserver commits only the live window before paint. Offscreen
    // rows keep their previous estimates until actually requested.
    const published = renderTree();
    if (resized && !published) notifySidebarLayout("explorer", { geometry: true });
  });
  treeResize.observe(explorer);
  treeResize.observe(spacer);
  const invalidateTree = () => {
    const at = treeIndexAt(explorer.scrollTop),
      anchor = treeRows[at]?.key;
    const offset = explorer.scrollTop - (treeOffsets[at] ?? 0);
    treeVersion++;
    renderedTree = null;
    indexTree();
    const next = treeRows.findIndex((row) => row.key === anchor);
    if (next >= 0) explorer.scrollTop = treeOffsets[next] + offset;
    renderTree();
    scheduleTree();
  };
  const invalidateSidebarRows = () => {
    outlineViewport.invalidateLayout();
    syncOutline();
    invalidateTree();
    notifySidebarLayout("explorer");
  };
  touchLayout.addEventListener("change", invalidateSidebarRows, { signal: lifetime.signal });
  pane.addEventListener("airi:toc-fields", () => {
    treeContentRevision++;
    invalidateSidebarRows();
  });
  document.fonts.addEventListener("loadingdone", invalidateSidebarRows);
  addEventListener(
    "airi:native-minimap-ready",
    () => {
      if (!logicalOutline) syncOutline();
      invalidateTree();
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "pagehide",
    (event) => {
      if (!event.persisted) {
        tocLoad?.abort();
        focusLifetime.abort();
        treePreparation = null;
        treeContent.clear();
        lifetime.abort();
        activePreparation?.abort();
        treeResize.disconnect();
        cancelAnimationFrame(treeFrame);
        document.fonts.removeEventListener("loadingdone", invalidateSidebarRows);
      }
    },
    { signal: lifetime.signal },
  );
  const isOpen = (key: string) =>
    treeState.get(key) ?? (temporaryFiles.has(key) || (key.startsWith("dir:") && !key.includes("/")));
  function buildTree() {
    treeVersion++;
    const rows = query ? sourceModule.rows(treeOpen, searchFiles) : sourceModule.rows(isOpen);
    const repositoryOpen = (key: string) => key.startsWith("dir:") && treeOpen(`repo:${key}`);
    const repositoryRows = query ? [] : repositoryModule.rows(repositoryOpen);
    rows.push(
      ...repositoryRows.map((row) => ({
        ...row,
        key: `repo:${row.key}`,
        repository: true,
        title: row.kind === "folder" && row.depth === 0 ? `${row.title}（完整仓库）` : row.title,
      })),
    );
    empty.hidden = rows.length > 0;
    empty.textContent = query ? "无匹配项" : "源码范围未交付";
    treeRows = rows;
    // Keep the directory's layout surface available while its private query
    // projection is preparing. Hiding it on the previous result count gives
    // the incoming rows zero height and prevents their first commit entirely.
    syncSurfaces();
    indexTree();
    renderTree();
    scheduleTree();
  }
  function openSource(file: File) {
    if (!file.binding) return;
    dispatchEvent(
      new CustomEvent("airi:open-source", { detail: { binding: file.binding, fileKey: file.key } }),
    );
  }
  const treeOpen = (key: string) => (query ? (searchTreeState.get(key) ?? true) : isOpen(key));
  function toggleTree(row: Row) {
    if (!sourceRowExpandable(row)) return;
    const open = !treeOpen(row.key);
    (query ? searchTreeState : treeState).set(row.key, open);
    if (!query) temporaryFiles.delete(row.key);
    buildTree();
    notifySidebarLayout("explorer");
    dispatchEvent(new Event("airi:workspace-changed"));
  }
  const isActiveTreeAncestor = (row: Row) =>
    row.kind === "folder" &&
    [...activeFiles].some((key) => {
      const file = (row.repository ? repositoryModule : sourceModule).byKey.get(key);
      return (
        file &&
        ("dir:" + file.source + "/" + file.path).startsWith(
          (row.repository ? row.key.slice(5) : row.key) + "/",
        )
      );
    });
  function treeTabStop() {
    return Math.max(0, treeIndexAt(explorer.scrollTop) - 8);
  }
  function presentTreeRow(
    row: Row,
    index: number,
    previous?: HTMLElement,
    interactive = true,
    sourceMarkup?: string,
    // A window pass writes row heights between rows; reading scrollTop per
    // row would force one explorer layout for every mounted row.
    tabStop = treeTabStop(),
  ) {
    const selected =
      row.kind === "file" ? activeFiles.has(row.file!.key) : !row.foreign && row.section === active;
    const ancestor = !!isActiveTreeAncestor(row);
    return presentExplorerRow(
      row,
      index,
      {
        top: treeOffsets[index] ?? 0,
        height: treeOffsets[index + 1] - treeOffsets[index] || rowHeight(),
        previous: treeRows[index - 1],
        next: treeRows[index + 1],
        selected,
        ancestor,
        ancestorCollapsed: ancestor && !isOpen(row.key),
        expanded: !!treeOpen(row.key),
        tabIndex: index === tabStop ? 0 : -1,
        sourceRecord: !row.foreign && row.section ? sections.get(row.section) : undefined,
        sourceMarkup:
          sourceMarkup ?? (!row.foreign && row.section ? treeContent.get(row.section!) : undefined),
        contentRevision: treeContentRevision,
        sourceCutoff,
      },
      previous,
      interactive ? { toggle: toggleTree, open: openSource } : undefined,
    );
  }
  const prepareTreeHeading = async (section: string, signal: AbortSignal) => {
    if (logicalOutline) {
      const record = await logicalOutline.record(section, signal);
      return (await logicalOutline.item(record!, signal)).outerHTML;
    }
    return sections.get(section)!.prepare(signal);
  };
  const treeContent = new TocWindow<string>(prepareTreeHeading);
  let treePreparation: Promise<void> | null = null;
  function treeRecords(start: number, end: number) {
    return treeRows
      .slice(start, end)
      .filter((row) => !row.foreign && row.section && (logicalOutline || sections.has(row.section)))
      .map((row) => row.section!);
  }
  function focusTree(key = treeFocusKey) {
    if (!key) return;
    const label = [...spacer.children]
      .find((element) => (element as HTMLElement).dataset.rowKey === key)
      ?.querySelector<HTMLElement>(".reader-tree-label");
    if (label) {
      treeFocusKey = null;
      label.focus({ preventScroll: true });
    }
  }
  function renderTree() {
    if (explorer.inert || explorer.clientHeight < 1 || pane.inert) {
      treePreparation = null;
      treeContent.clear();
      explorer.removeAttribute("aria-busy");
      return false;
    }
    const atEnd =
      explorer.scrollTop > 0 && explorer.scrollTop + explorer.clientHeight >= explorer.scrollHeight - 8;
    const windowAtScroll = () => ({
      start: Math.max(0, treeIndexAt(explorer.scrollTop) - 8),
      end: Math.min(treeRows.length, treeIndexAt(explorer.scrollTop + explorer.clientHeight) + 9),
    });
    let { start, end } = windowAtScroll();
    let width = explorer.clientWidth;
    const records = treeRecords(start, end),
      job = treeContent.request(records);
    if (!treeContent.available(records)) {
      explorer.setAttribute("aria-busy", "true");
      if (treePreparation !== job) {
        treePreparation = job;
        job.then(
          () => {
            if (treePreparation !== job) return;
            treePreparation = null;
            renderedTree = null;
            explorer.removeAttribute("aria-busy");
            empty.hidden = treeRows.length > 0;
            renderTree();
          },
          (error) => {
            if (treePreparation !== job || error?.name === "AbortError") return;
            explorer.removeAttribute("aria-busy");
            empty.hidden = false;
            empty.replaceChildren("源码目录载入失败。 ");
            const retry = document.createElement("button");
            retry.type = "button";
            retry.className = "reader-notice-action";
            retry.textContent = "重试目录";
            retry.addEventListener("click", () => {
              treeContent.clear();
              treePreparation = null;
              renderTree();
            });
            empty.append(retry);
          },
        );
      }
      return false;
    }
    explorer.removeAttribute("aria-busy");
    if (
      renderedTree?.rows === treeRows &&
      renderedTree.offsets === treeOffsets &&
      renderedTree.start === start &&
      renderedTree.end === end &&
      renderedTree.width === width
    )
      return false;
    const focusedKey =
      treeFocusKey ??
      (explorer.contains(document.activeElement)
        ? (document.activeElement as HTMLElement)?.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey
        : undefined);
    let changedWindow = false,
      geometryChanged = false;
    // Keep previous heights as offscreen estimates, then measure the mounted
    // window before exposing new offsets. This handles either width direction;
    // a stale estimate is never painted around a multiline chapter label.
    for (;;) {
      const existing = new Map(
        [...spacer.children].map((element) => [
          (element as HTMLElement).dataset.rowKey,
          element as HTMLElement,
        ]),
      );
      changedWindow ||=
        existing.size !== end - start || treeRows.slice(start, end).some((row) => !existing.has(row.key));
      const wanted: HTMLElement[] = [],
        intrinsic = new Set<HTMLElement>(),
        tabStop = treeTabStop();
      for (let index = start; index < end; index++) {
        const row = treeRows[index],
          element = presentTreeRow(row, index, existing.get(row.key), true, undefined, tabStop);
        if (
          row.kind === "section" &&
          (!existing.has(row.key) || renderedTree?.rows !== treeRows || renderedTree.width !== width)
        ) {
          element.style.height = "auto";
          element.style.minHeight = rowHeight() + "px";
          intrinsic.add(element);
        }
        wanted.push(element);
      }
      const keep = new Set(wanted);
      for (const child of [...spacer.children]) if (!keep.has(child as HTMLElement)) child.remove();
      wanted.forEach((element, index) => {
        if (spacer.children[index] !== element) spacer.insertBefore(element, spacer.children[index] ?? null);
      });
      // Read the native row border box, including its padding. The viewport
      // and mirror use the same intrinsic height for multiline explanations.
      const heights = wanted.map((element, index) =>
        treeRows[start + index].kind === "section"
          ? intrinsic.has(element)
            ? Math.max(rowHeight(), element.getBoundingClientRect().height)
            : (treeHeights.get(treeRows[start + index].key) ?? rowHeight())
          : rowHeight(),
      );
      if (
        heights.some(
          (height, index) =>
            treeRows[start + index].kind === "section" &&
            treeHeights.get(treeRows[start + index].key) !== height,
        )
      ) {
        geometryChanged = true;
        const at = treeIndexAt(explorer.scrollTop),
          anchor = treeRows[at]?.key;
        const offset = explorer.scrollTop - (treeOffsets[at] ?? 0);
        heights.forEach((height, index) => {
          if (treeRows[start + index].kind === "section")
            treeHeights.set(treeRows[start + index].key, height);
        });
        indexTree();
        const next = treeRows.findIndex((row) => row.key === anchor);
        if (atEnd) explorer.scrollTop = Math.max(0, treeOffsets.at(-1)! - explorer.clientHeight);
        else if (next >= 0)
          explorer.scrollTop =
            treeOffsets[next] + Math.min(offset, Math.max(0, treeOffsets[next + 1] - treeOffsets[next] - 1));
        const settledStop = treeTabStop();
        wanted.forEach((element, index) =>
          presentTreeRow(treeRows[start + index], start + index, element, true, undefined, settledStop),
        );
      }
      renderedTree = { rows: treeRows, offsets: treeOffsets, start, end, width };
      const next = windowAtScroll(),
        nextWidth = explorer.clientWidth;
      if (next.start === start && next.end === end && nextWidth === width) break;
      // Shrinking rows can expose more of the viewport; a newly needed native
      // scrollbar can also narrow labels. Settle both in this same task.
      ({ start, end } = next);
      width = nextWidth;
      if (!treeContent.available(treeRecords(start, end))) {
        renderedTree = null;
        scheduleTree();
        break;
      }
    }
    if (changedWindow) {
      scheduleTree();
      dispatchEvent(new CustomEvent("airi:outline-window", { detail: { root: spacer } }));
    }
    if (focusedKey) focusTree(focusedKey);
    if (geometryChanged) notifySidebarLayout("explorer", { geometry: true });
    return geometryChanged;
  }
  function setActive(id: string) {
    if (residentOutline) {
      residentOutline.viewport.setActive(id);
      return;
    }
    if (!id) {
      activePreparation?.abort();
      activePreparation = undefined;
      active = "";
      activePath.clear();
      activeSectionFolds.clear();
      activeFiles.clear();
      temporarySections.clear();
      temporaryFiles.clear();
      outlineViewport.setActive("");
      syncOutline();
      buildTree();
      centerActive();
      return;
    }
    if (!logicalOutline) {
      commitActive(id, new Map());
      return;
    }
    activePreparation?.abort();
    const controller = new AbortController();
    activePreparation = controller;
    void logicalOutline
      .path(id, controller.signal)
      .then(async (path) => {
        controller.signal.throwIfAborted();
        if (!path.length) return;
        const states = await nativeSections?.read(
          path.map((row) => row.id),
          controller.signal,
        );
        controller.signal.throwIfAborted();
        activeSectionFolds = states ?? new Map();
        const previousPath = activePath;
        activePath = new Map(path.map((row) => [row.id, row]));
        commitActive(id, previousPath);
      })
      .catch((error) => {
        if (error?.name !== "AbortError") console.error("阅读目录路径读取失败", error);
      })
      .finally(() => {
        if (activePreparation === controller) activePreparation = undefined;
      });
  }
  function commitActive(id: string, previousPath: Map<string, LogicalOutlineRecord>) {
    const row = sectionRow(id);
    if (!row) return;
    const previous = active,
      previousTemporary = new Set(temporarySections);
    active = id;
    logicalOutline?.setActive(id);
    temporarySections.clear();
    temporaryFiles.clear();
    activeFiles.clear();
    for (const file of sourceModule.filesForSection(id)) {
      activeFiles.add(file.key);
      if (treeState.get(file.key) !== false) temporaryFiles.add(file.key);
      const segments = [file.source, ...file.path.split("/")];
      for (let at = 1; at < segments.length; at++) {
        const key = `dir:${segments.slice(0, at).join("/")}`;
        if (treeState.get(key) !== false) temporaryFiles.add(key);
      }
    }
    for (let row = sectionRow(id); row?.parent; row = sectionRow(row.parent))
      if (nativeSections ? !activeSectionFolds.get(row.parent)?.manual : !navManual.has(row.parent))
        temporarySections.add(row.parent);
    // Moving the reading point usually changes only two ancestor chains.
    // Rebuilding and measuring every directory row here made normal scrolling
    // queue full-outline layout jobs on giant pages.
    const visibilityChanged = [...new Set([...previousTemporary, ...temporarySections])].some(
      (key) =>
        sectionFolded(key, undefined, previousPath.get(key)) &&
        previousTemporary.has(key) !== temporarySections.has(key),
    );
    if (visibilityChanged) syncOutline(true);
    else {
      const affected = new Set<string>(previousPath.keys());
      if (logicalOutline) for (const key of activePath.keys()) affected.add(key);
      else
        for (const key of [previous, id])
          for (let row = byId.get(key); row?.parent; row = byId.get(row.parent)) affected.add(row.parent);
      for (const key of affected) {
        const item = sections.get(key);
        if (item) item.ancestor = sectionAncestor(key, id);
      }
      outlineViewport.setActive(active);
      logicalOutline?.items().forEach(decorateOutlineItem);
    }
    buildTree();
    notifySidebarLayout("outline", { geometry: true, appearance: true });
    notifySidebarLayout("explorer", { geometry: true, appearance: true });
    centerActive();
  }
  function syncSurfaces() {
    const outlineMatches = logicalOutline?.preparing || visibleOutlineCount > 0;
    const hasSourceTree = sourceModule.files.length > 0 || repositoryModule.files.length > 0;
    const showExplorer =
      !bookmarksOpen &&
      !residentOutline &&
      (query
        ? treeRows.length > 0 && (!outlineMatches || (searchExplorer ?? explorerOpen))
        : explorerOpen && hasSourceTree);
    const showOutline = !bookmarksOpen && !showExplorer && (!query || outlineMatches);
    explorer.inert = !showExplorer;
    nav.inert = Boolean(residentOutline) || !showOutline;
    if (residentOutline) residentOutline.nav.inert = bookmarksOpen;
    outlineStatus.hidden = !tocLoad || !!residentOutline || bookmarksOpen || showExplorer;
    searchEmpty.hidden =
      !!residentOutline ||
      bookmarksOpen ||
      !!tocLoad ||
      (!searchFailed && (searchPending || !query || showOutline || showExplorer));
    if (depthControl) depthControl.inert = !showOutline || !!residentOutline;
    if (bottomPanel) return;
    edge.hidden = bookmarksOpen || !(query ? treeRows.length > 0 && outlineMatches : hasSourceTree);
    edge.title = showExplorer ? "返回章节目录" : "打开源码文件树";
    edge.setAttribute("aria-expanded", String(showExplorer));
    edge.dataset.readerSurface = showExplorer ? "explorer" : "outline";
  }
  const toggleExplorer = () => {
    if (edge.hidden || pane.classList.contains("collapsed")) return;
    const previous = explorer.inert ? nav : explorer;
    const focused = previous.contains(document.activeElement);
    if (query) searchExplorer = explorer.inert;
    else explorerOpen = !explorerOpen;
    syncSurfaces();
    pauseFollowing();
    const current = explorer.inert ? nav : explorer;
    if (focused) current.focus({ preventScroll: true });
    renderTree();
    playEnter(current, { from: "none" });
    notifySidebarLayout("outline", { geometry: true });
    notifySidebarLayout("explorer", { geometry: true });
    dispatchEvent(new Event("airi:workspace-changed"));
  };
  const toggleBottomEdge = () => {
    if (bottomPanel) {
      bottomPanel.open = !bottomPanel.open;
      syncBottomPanel();
    } else toggleExplorer();
  };
  bindEdgeImpact(edge, "bottom", toggleBottomEdge, {
    signal: lifetime.signal,
    enabled: () => !!bottomPanel || (!bookmarksOpen && !pane.classList.contains("collapsed")),
  });
  addEventListener("pagehide", () => {
    clearTimeout(followTimer);
  });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (!document.hidden) scheduleFollowing();
    },
    { signal: lifetime.signal },
  );
  addEventListener("airi:bookmarks-visibility", (event) => {
    const detail = (event as CustomEvent<{ open: boolean; panel: HTMLElement }>).detail;
    bookmarksPanel = detail.panel;
    bookmarksOpen = detail.open;
    if (bookmarksPanel.parentElement !== panel) panel.prepend(bookmarksPanel);
    pane.toggleAttribute("data-bookmarks-open", bookmarksOpen);
    setPresent(bookmarksPanel, bookmarksOpen, { from: "left" });
    syncSurfaces();
    scheduleFollowing();
    renderTree();
    notifySidebarLayout("outline", { geometry: true });
    notifySidebarLayout("explorer", { geometry: true });
    if (bookmarksOpen) notifySidebarLayout("bookmarks", { geometry: true });
  });
  explorer.addEventListener("scroll", scheduleTree, { passive: true });
  for (const type of ["focusin", "pointerdown"])
    document.addEventListener(
      type,
      (event) => {
        if (!(event.target instanceof Node) || !explorer.contains(event.target)) treeFocusKey = null;
      },
      { signal: focusLifetime.signal, capture: true },
    );
  explorer.addEventListener(
    "pointerdown",
    () => {
      treeFocusKey = null;
    },
    { passive: true },
  );
  explorer.addEventListener(
    "wheel",
    () => {
      treeFocusKey = null;
    },
    { passive: true },
  );
  explorer.addEventListener("keydown", (event) => {
    const current = (event.target as Element)?.closest<HTMLElement>("[data-row-index]");
    let index =
      (treeFocusKey ? treePositions.get(treeFocusKey) : undefined) ?? Number(current?.dataset.rowIndex ?? 0);
    if (event.key === "ArrowDown") index++;
    else if (event.key === "ArrowUp") index--;
    else if (event.key === "Home") index = 0;
    else if (event.key === "End") index = treeRows.length - 1;
    else if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
      const row = treeRows[index];
      if (row && sourceRowExpandable(row)) {
        const open = event.key === "ArrowRight",
          changed = treeOpen(row.key) !== open;
        (query ? searchTreeState : treeState).set(row.key, open);
        if (!query) temporaryFiles.delete(row.key);
        if (changed) {
          buildTree();
          notifySidebarLayout("explorer");
        }
      }
    } else if (
      event.key === "Enter" &&
      treeRows[index]?.kind === "file" &&
      (treeRows[index].repository || event.ctrlKey || event.metaKey)
    )
      openSource(treeRows[index].file!);
    else return;
    event.preventDefault();
    index = Math.max(0, Math.min(treeRows.length - 1, index));
    treeFocusKey = treeRows[index]?.key ?? null;
    if (
      treeOffsets[index] < explorer.scrollTop ||
      treeOffsets[index + 1] > explorer.scrollTop + explorer.clientHeight
    )
      explorer.scrollTop = treeOffsets[index] - explorer.clientHeight / 2;
    renderTree();
    focusTree();
  });
  pane.addEventListener("click", (event) => {
    // A visible row still owns its compiled address after the shared directory
    // cache evicts it. Restore that exact receipt before document navigation.
    const item = (event.target as Element)?.closest<HTMLElement>(".nav-item[data-section-id]");
    if (item) logicalOutline?.rememberNavigation(item);
    const button = (event.target as Element)?.closest<HTMLElement>(".toc-section-toggle");
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    const id = button.dataset.sectionToggle!,
      folded = !outlineFolded(id, item ?? undefined);
    pauseFollowing();
    if (logicalOutline && outlineControlsBody) {
      const preparing = setReadingDisclosure(`${id}-body`, !folded);
      if (preparing) {
        void preparing
          .then(() => {
            if (!nativeSections) {
              navFolds.set(id, folded);
              navManual.add(id);
            }
            temporarySections.delete(id);
            syncOutline();
          })
          .catch((error) => {
            if (error?.name !== "AbortError") console.error("目录折叠状态未能提交", error);
          });
        return;
      }
    }
    preserveReadingPosition(() => {
      navFolds.set(id, folded);
      navManual.add(id);
      temporarySections.delete(id);
      if (outlineControlsBody) setSectionFolded(id, folded, "manual");
      syncOutline(true);
    });
  });
  let depthQueued = false,
    depthEdit = 0;
  depth?.addEventListener("input", () => {
    pauseFollowing();
    depthIntent = { level: Number(depth.value), edit: ++depthEdit };
    depthRevision++;
    if (depthValue) depthValue.value = `H${depthIntent.level}`;
    if (depthQueued) return;
    depthQueued = true;
    queueMicrotask(() => {
      depthQueued = false;
      const { level, edit } = depthIntent!;
      if (!outlineControlsBody) {
        depthIntent = undefined;
        navDepth = level;
        navFolds.clear();
        navManual.clear();
        temporarySections.clear();
        syncOutline(true);
        depth.setAttribute("aria-valuetext", `目录展开到 H${level}`);
        return;
      }
      if (logicalOutline) {
        const reset: string[] = [];
        async function* changes(signal: AbortSignal) {
          for (const id of new Set([...navFolds.keys(), ...navManual, ...temporarySections])) {
            const row = await logicalOutline!.record(id, signal);
            if (row) reset.push(id);
          }
          const rows = logicalOutline!.rows;
          for await (const { value: row, ordinal } of rows.range(0, rows.root.count, signal)) {
            yield { id: row.id, folded: row.depth >= level && row.end > ordinal + 1 };
          }
        }
        const preparing = setReadingSectionFolds(changes);
        if (preparing) {
          void preparing
            .then(() => {
              if (edit !== depthEdit) return;
              depthIntent = undefined;
              navDepth = level;
              for (const id of reset) {
                navFolds.delete(id);
                navManual.delete(id);
                temporarySections.delete(id);
              }
              syncOutline();
              if (depthValue) depthValue.value = `H${level}`;
              depth.setAttribute("aria-valuetext", `展开到 H${level}，更深章节可单独展开`);
            })
            .catch((error) => {
              // A keydown cancels the old preparation before the range's
              // native default action emits its replacement input. Rolling
              // back in that cancellation microtask changes the starting
              // value of the new key, losing rapid Home/arrow gestures.
              requestAnimationFrame(() => {
                if (edit !== depthEdit) return;
                depthIntent = undefined;
                updateDepth(true);
              });
              if (error?.name !== "AbortError") console.error("目录深度未能提交", error);
            });
          return;
        }
      }
      preserveReadingPosition(() => {
        depthIntent = undefined;
        navDepth = level;
        const bodies = manifest.sections
          .map((row) => ({
            body: document.getElementById(`${row.id}-body`),
            folded: row.depth >= level && outlineModule.parents.has(row.id),
          }))
          .filter(({ body, folded }) => body && body.hidden !== folded)
          .map(({ body }) => body!);
        dispatchEvent(new CustomEvent("airi:section-before-visibility", { detail: { bodies } }));
        for (const row of manifest.sections) {
          const folded = row.depth >= level && outlineModule.parents.has(row.id);
          navFolds.set(row.id, folded);
          navManual.delete(row.id);
          temporarySections.delete(row.id);
          setSectionFolded(row.id, folded, "depth", false);
        }
        if (bodies.length) dispatchEvent(new CustomEvent("airi:section-visibility", { detail: { bodies } }));
        notifyReaderLayout("section");
        syncOutline(true);
        if (depthValue) depthValue.value = `H${level}`;
        depth.setAttribute("aria-valuetext", `展开到 H${level}，更深章节可单独展开`);
      }, depth!);
    });
  });
  addEventListener("airi:source-file", (event) => {
    const binding = (event as CustomEvent).detail.binding;
    activeFiles.clear();
    for (const file of [...sourceModule.files, ...repositoryModule.files])
      if ((file.binding as any)?.index?.hash === binding.index.hash && file.path === binding.location.file) {
        const prefix = sourceModule.byKey.has(file.key) ? "" : "repo:";
        activeFiles.add(file.key);
        temporaryFiles.add(prefix + file.key);
        const segments = [file.source, ...file.path.split("/")];
        for (let at = 1; at < segments.length; at++) {
          const key = `${prefix}dir:${segments.slice(0, at).join("/")}`;
          if (treeState.get(key) !== false) temporaryFiles.add(key);
        }
      }
    buildTree();
    centerActive();
  });
  addEventListener("airi:reading-location", (event) => setActive((event as CustomEvent).detail.id));
  addEventListener("airi:reader-resident-document", (event) => {
    const outline = (event as CustomEvent<{ outline?: HTMLElement }>).detail.outline;
    residentOutline?.viewport.dispose();
    residentOutline?.nav.remove();
    residentOutline = undefined;
    if (outline) {
      outline.setAttribute("data-reader-outline", "");
      const records = takeTocRecords(outline);
      const parentIds = new Set(
        [...outline.querySelectorAll<HTMLElement>("[data-section-parent]")].map(
          (item) => item.dataset.sectionParent,
        ),
      );
      for (const record of records) record.leaf = !parentIds.has(record.id);
      panel.append(outline);
      const viewport = new OutlineViewport(outline, records);
      viewport.refresh(records);
      residentOutline = { nav: outline, viewport, items: records };
    }
    syncSurfaces();
    updateDepth();
    notifySidebarLayout("outline", { geometry: true, appearance: true });
  });
  function resumeFollowing(scrolling = false) {
    if (activeReadingSurface() !== "document" || (!browsingDirectory && !restoredPosition)) return;
    if (autoFollow && !nav.inert) {
      const now = performance.now();
      const idle = scrolling ? followScrollIdleMs : followIdleMs;
      if (!readingReturn || now + idle < readingReturn.at + readingReturn.idle) {
        readingReturn = { at: now, idle };
      }
      scheduleFollowing();
    } else {
      restoredPosition = false;
      browsingDirectory = false;
      setActive(active);
    }
  }
  document.addEventListener(
    "pointerover",
    (event) => {
      if (event.pointerType === "touch") return;
      const next = readingArea(event.target),
        previous = readingArea(event.relatedTarget);
      if (next === previous) return;
      if (next === "directory") pauseFollowing();
      else if (next === "main") resumeFollowing();
      else if (previous === "main") {
        readingReturn = undefined;
        clearTimeout(followTimer);
      }
    },
    { passive: true, signal: lifetime.signal },
  );
  for (const type of ["pointerdown", "focusin", "touchstart", "touchmove", "wheel"])
    document.addEventListener(
      type,
      (event) => {
        if (readingArea(event.target) !== "main" || event.defaultPrevented) return;
        const scrolling =
          type === "touchmove" || (event instanceof WheelEvent && !event.ctrlKey && event.deltaY !== 0);
        resumeFollowing(scrolling);
      },
      { passive: true, signal: lifetime.signal },
    );
  document.addEventListener(
    "keydown",
    (event) => {
      if (!["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(event.key)) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("input,textarea,select,[contenteditable=true],button,[role=menu]")
      )
        return;
      if (target === document.body || readingArea(target) === "main") resumeFollowing(true);
    },
    { signal: lifetime.signal },
  );
  addEventListener("airi:reader-navigation", (event) => {
    const detail = (event as CustomEvent).detail;
    if (detail.active && detail.intent !== "restore") setActive(detail.id);
  });
  addEventListener(
    "airi:workspace-restoring",
    () => {
      workspaceRestoring = true;
      readingReturn = undefined;
      clearTimeout(followTimer);
      logicalOutline?.cancelFollowing();
      outlineViewport.cancelFollowing();
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "airi:workspace-restored",
    () => {
      workspaceRestoring = false;
      scheduleFollowing();
    },
    { signal: lifetime.signal },
  );
  addEventListener("airi:section-visibility", (event) => {
    const detail = (event as CustomEvent<{ body?: HTMLElement; bodies?: HTMLElement[] }>).detail;
    if (outlineControlsBody && !nativeSections)
      for (const body of detail?.bodies ?? [detail?.body])
        if (body?.dataset.sectionBody) navFolds.set(body.dataset.sectionBody, body.hidden);
    syncOutline(true);
    if (nativeSections && active) setActive(active);
  });
  new ResizeObserver(() => {
    renderTree();
    // Height changes during the sidebar's resize animation affect the view
    // window; existing directory rows keep their appearance and identity.
    notifySidebarLayout("outline", { geometry: true });
    notifySidebarLayout("explorer", { geometry: true });
  }).observe(panel);
  function refreshOutlineRows() {
    sections.clear();
    items = takeTocRecords(nav);
    treeContentRevision++;
    treeVersion++;
    outlineViewport.reset(items);
    for (const item of items) sections.set(item.id, item);
    refreshDirectory();
    if (pendingOutlineScroll !== undefined) {
      nav.scrollTop = pendingOutlineScroll;
      pendingOutlineScroll = undefined;
    }
    if (logicalOutline || byId.has(active)) setActive(active);
    // Search membership belongs to the replaced rows, not the previous DOM.
    pane.dispatchEvent(new Event("airi:toc-fields"));
  }
  function observeTocLoad(load: ReturnType<typeof startTocPayload>) {
    if (!load) return;
    tocLoad = load;
    outlineMessage.textContent = "正在加载目录…";
    outlineRetry.setAttribute("aria-disabled", "true");
    syncSurfaces();
    tocSettled = load.ready.then(
      () => {
        if (tocLoad !== load) return;
        const focused = document.activeElement === outlineRetry;
        tocLoad = undefined;
        tocSettled = undefined;
        refreshOutlineRows();
        if (focused && !nav.inert) nav.focus({ preventScroll: true });
        pane.dispatchEvent(new Event("airi:toc-ready"));
      },
      (error) => {
        if (tocLoad !== load || lifetime.signal.aborted) return;
        tocSettled = undefined;
        outlineMessage.textContent = "目录加载失败。";
        outlineRetry.hidden = false;
        outlineRetry.removeAttribute("aria-disabled");
        console.warn("[directory root]", error);
      },
    );
    void tocSettled.catch((error) => console.error("[directory rows]", error));
  }
  addEventListener("compiler:patch-committed", (event) => {
    if (!(event as CustomEvent).detail?.outline) return;
    if (tocLoad && nav.dataset.shardDigest !== tocLoad.digest) {
      tocLoad.abort();
      tocLoad = undefined;
      tocSettled = undefined;
      delete nav.dataset.tocPayload;
    }
    manifest = navigationManifest();
    sourceModule = new SourceNavigationModule(manifest.files ?? [], currentPage());
    repositoryModule = new SourceNavigationModule(
      repositoryNavigationFiles(manifest.repositories ?? [], manifest.files ?? []),
      currentPage(),
    );
    outlineModule = new OutlineNavigationModule(manifest.sections);
    byId = outlineModule.byId;
    refreshOutlineRows();
  });
  refreshDirectory();
  function decorateOutlineItem(item: HTMLElement) {
    const id = item.dataset.sectionId!;
    const folded = outlineFolded(id, item);
    if (!logicalOutline) item.toggleAttribute("data-reader-leaf", !outlineModule.parents.has(id));
    item.toggleAttribute("data-section-folded", folded);
    item.classList.toggle("reader-active-ancestor", !!active && sectionAncestor(id, active));
    item.querySelector("a")?.classList.toggle("active", id === active);
    const toggle = item.querySelector<HTMLButtonElement>(".toc-section-toggle");
    if (toggle && logicalOutline && outlineControlsBody) {
      const empty = logicalOutline.foldFor(id, item)?.filteredEmpty === true;
      if (empty || toggle.dataset.filteredEmpty !== undefined) {
        toggle.disabled = empty;
        if (empty) {
          toggle.dataset.filteredEmpty = "";
          toggle.title = "当前筛选下没有可折叠的正文";
          toggle.setAttribute("aria-description", toggle.title);
        } else {
          delete toggle.dataset.filteredEmpty;
          toggle.removeAttribute("title");
          toggle.removeAttribute("aria-description");
        }
      }
    }
    syncOutlineFold(toggle, folded);
    omitOutlineSources(item, Number(item.dataset.depth) <= sourceCutoff);
    syncOutlineDetails(item);
  }
  let outlineProjection = -1;
  logicalOutline?.bind(decorateOutlineItem, () => {
    items = logicalOutline.items().map(TocRecord.fromElement);
    sections.clear();
    for (const item of items) {
      item.omitSources = item.depth <= sourceCutoff;
      sections.set(item.id, item);
    }
    visibleOutlineCount = logicalOutline.count;
    buildTree();
    const projection = logicalOutline.map().snapshot().revision;
    notifySidebarLayout("outline", { geometry: projection === outlineProjection });
    outlineProjection = projection;
  });
  logicalOutline?.setSourceCutoff(sourceCutoff);
  const followToggle = $<HTMLButtonElement>("btn-toc-follow");
  const applyFollowSetting = () => followToggle?.setAttribute("aria-pressed", String(autoFollow));
  const setAutoFollow = (next: boolean) => {
    if (autoFollow === next) return;
    autoFollow = next;
    applyFollowSetting();
    pauseFollowing();
  };
  followToggle?.addEventListener(
    "click",
    () => {
      setAutoFollow(!autoFollow);
      lsSet(LS.tocFollow, autoFollow ? "1" : "0");
    },
    { signal: lifetime.signal },
  );
  applyFollowSetting();
  const sourceCutoffInput = $<HTMLInputElement>("toc-source-cutoff");
  const sourceCutoffValue = $<HTMLOutputElement>("toc-source-cutoff-value");
  const applySourceCutoff = () => {
    if (!sourceCutoffInput) return;
    sourceCutoffInput.value = String(sourceCutoff);
    sourceCutoffInput.setAttribute("aria-valuetext", `省略第 1 至 ${sourceCutoff} 级的源码来源`);
    if (sourceCutoffValue) sourceCutoffValue.value = `${sourceCutoff} 级`;
    syncRangeControl(sourceCutoffInput);
  };
  const setSourceCutoff = (next: number) => {
    if (sourceCutoff === next) return;
    sourceCutoff = next;
    applySourceCutoff();
    logicalOutline?.setSourceCutoff(sourceCutoff);
    pane.dispatchEvent(new Event("airi:toc-fields"));
    if (canFollowOutline()) centerActive();
  };
  sourceCutoffInput?.addEventListener(
    "input",
    () => {
      setSourceCutoff(readSourceCutoff(sourceCutoffInput.value));
      lsSet(LS.tocSourceCutoff, String(sourceCutoff));
    },
    { signal: lifetime.signal },
  );
  applySourceCutoff();
  onReaderPreferencesResume([LS.tocFollow, LS.tocSourceCutoff], (values) => {
    setAutoFollow(readAutoFollow(values.get(LS.tocFollow) ?? null));
    setSourceCutoff(readSourceCutoff(values.get(LS.tocSourceCutoff) ?? null));
  });
  const api = {
    get pagedOutline() {
      return !!logicalOutline && !residentOutline;
    },
    sectionTitle: async (id: string) =>
      logicalOutline ? ((await logicalOutline.get(id))?.title ?? "") : (byId.get(id)?.title ?? ""),
    outlineRecords: () => residentOutline?.items ?? items,
    async search(field: TocSearchScope, matches: (text: string) => boolean, signal: AbortSignal) {
      if (logicalOutline) {
        // Native outline search owns its paged text/filter directory. Source
        // explanations already carry the canonical title/presentation fields;
        // they do not need a detached copy of the complete rich outline.
        const [files] = await Promise.all([
          sourceModule.prepareFilter(field, matches, () => false, signal).then((source) => source.finish()),
          logicalOutline.prepare(),
        ]);
        signal.throwIfAborted();
        return { visible: new Set<TocRecord>(), files };
      }
      await tocSettled;
      signal.throwIfAborted();
      const source = await sourceModule.prepareFilter(field, matches, (id) => sections.has(id), signal);
      const visible = new Set<TocRecord>(),
        parents: TocRecord[] = [];
      let started = performance.now();
      for await (const { record: item, sourceText, searchText } of TocRecord.scan(items, signal)) {
        signal.throwIfAborted();
        while (parents.length && parents.at(-1)!.depth >= item.depth) parents.pop();
        const matched =
          field === "all"
            ? matches(searchText)
            : matchesTocFields(tocFieldsFromMarkup(await item.prepare(signal)), field, matches);
        if (matched) {
          visible.add(item);
          for (const parent of parents) visible.add(parent);
        }
        source.accept(item.id, sourceText, matched);
        parents.push(item);
        if (performance.now() - started >= 4) {
          await yieldReaderTask();
          signal.throwIfAborted();
          started = performance.now();
        }
      }
      return { visible, files: await source.finish() };
    },
    filterError(retry: () => void) {
      searchPending = false;
      searchFailed = true;
      searchEmpty.replaceChildren("目录搜索未完成。 ");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "reader-notice-action";
      button.textContent = "重试";
      button.addEventListener("click", retry);
      searchEmpty.append(button);
      syncSurfaces();
    },
    ready: async () => {
      await tocSettled;
      await logicalOutline?.prepare();
      for (;;) {
        await outlineViewport.ready();
        const job = explorer.inert ? null : treePreparation;
        if (!job) return;
        try {
          await job;
        } catch (error) {
          if (job === treePreparation) throw error;
        }
        if (job === treePreparation) return;
      }
    },
    revealSection(id: string, signal = lifetime.signal) {
      if (logicalOutline)
        return logicalOutline.path(id, signal).then((path) => {
          signal.throwIfAborted();
          const row = path[0];
          if (!row) return null;
          for (const ancestor of path.slice(1)) {
            if (!nativeSections) {
              navFolds.set(ancestor.id, false);
              navManual.delete(ancestor.id);
            }
          }
          pauseFollowing();
          refreshDirectory();
          return logicalOutline.reveal(id, false, signal);
        });
      const row = byId.get(id),
        item = sections.get(id);
      if (!row || (!item && !logicalOutline)) return null;
      for (let ancestor = row.parent; ancestor; ancestor = byId.get(ancestor)?.parent ?? null) {
        navFolds.set(ancestor, false);
        navManual.delete(ancestor);
      }
      pauseFollowing();
      refreshDirectory();
      outlineViewport.reveal(item!);
      return item;
    },
    applyFilter(
      q: string,
      result: { visible: Set<TocRecord>; files: File[] } | null,
      matches?: (text: string) => boolean,
      options?: SearchOptions,
      field: TocSearchScope = "all",
    ) {
      if (q && !query) savedSearchScroll = { outline: nav.scrollTop, explorer: explorer.scrollTop };
      const changed = q !== query || field !== searchField,
        searchModeChanged = !!q !== !!query;
      treeFocusKey = null;
      query = q;
      if (q) {
        logicalOutline?.cancelFollowing();
        outlineViewport.cancelFollowing();
      }
      searchField = field;
      searchPending = !!q && !result;
      if (searchFailed) {
        searchFailed = false;
        searchEmpty.textContent = "目录和源码中没有匹配项。请更换关键词。";
      }
      searchVisible = result?.visible ?? null;
      searchFiles = result?.files ?? [];
      sourceMatches = matches ?? ((text) => text.toLocaleLowerCase().includes(q.toLocaleLowerCase()));
      filterApproximate = !!options?.approximate;
      pane.toggleAttribute("data-reader-search", !!q);
      if (searchModeChanged) {
        searchExplorer = undefined;
        outlineViewport.invalidateLayout();
        treeVersion++;
        renderedTree = null;
      }
      if (changed) searchTreeState.clear();
      refreshDirectory();
      if (!q && savedSearchScroll) {
        nav.scrollTop = savedSearchScroll.outline;
        explorer.scrollTop = savedSearchScroll.explorer;
        savedSearchScroll = null;
        renderTree();
        scheduleTree();
      } else if (changed) {
        nav.scrollTop = 0;
        explorer.scrollTop = 0;
        renderTree();
        scheduleTree();
      }
      scheduleFollowing();
    },
    outlineLayout: () => outlineViewport.snapshot(),
    snapshot() {
      return {
        navFolds: nativeSections ? undefined : [...navFolds],
        navDepth: navDepth === undefined ? [] : [["all", navDepth]],
        navManual: nativeSections ? undefined : [...navManual],
        treeState: [...treeState],
        explorerOpen,
        outlineScroll: pendingOutlineScroll ?? nav.scrollTop,
        outlinePosition: logicalOutline?.snapshot(),
        explorerScroll: explorer.scrollTop,
      };
    },
    async restore(value: any, keepFolds = true, signal = lifetime.signal) {
      signal.throwIfAborted();
      // The sidebar has its own reading position. Restoring the article's
      // active heading must not immediately center over that saved position.
      restoredPosition = !!value;
      const restoredManual = new Set<string>(),
        restoredFolds = new Map<string, boolean>();
      for (const id of (keepFolds && !nativeSections ? value?.navManual : []) ?? [])
        if (logicalOutline ? await logicalOutline.record(id, signal) : byId.has(id)) restoredManual.add(id);
      for (const [id, folded] of (keepFolds && !nativeSections ? value?.navFolds : []) ?? [])
        if (logicalOutline ? await logicalOutline.record(id, signal) : byId.has(id))
          restoredFolds.set(id, folded);
      signal.throwIfAborted();
      navFolds.clear();
      navDepth =
        (keepFolds ? value?.navDepth?.find(([key]: [string, number]) => key === "all")?.[1] : undefined) ??
        outlineDepth;
      navManual.clear();
      for (const id of restoredManual) navManual.add(id);
      for (const [id, folded] of restoredFolds) {
        navFolds.set(id, folded);
        if (!logicalOutline && outlineControlsBody) setSectionFolded(id, folded, "restore", false);
      }
      treeState.clear();
      for (const entry of value?.treeState ?? []) treeState.set(entry[0], entry[1]);
      explorerOpen = value?.explorerOpen === true;
      refreshDirectory();
      if (!keepFolds) updateDepth(true);
      const outlineScroll = Number(value?.outlineScroll) || 0;
      if (tocLoad) pendingOutlineScroll = outlineScroll;
      else nav.scrollTop = outlineScroll;
      explorer.scrollTop = Number(value?.explorerScroll) || 0;
      renderTree();
      await logicalOutline?.restore(value?.outlinePosition, signal);
    },
    surface(name: string) {
      if (name === "bookmarks") {
        const list = bookmarksPanel?.querySelector<HTMLElement>("#bookmark-list");
        if (!list || !bookmarksOpen) return null;
        const rows = [
          ...list.querySelectorAll<HTMLElement>(":scope > .bookmark-item,:scope > .bookmark-placeholder"),
        ].map((item) => {
          // Preparation may run after the lifted card has returned to
          // the list. Keep its identity, not a later drag-layer lookup.
          const source = item.classList.contains("bookmark-placeholder")
            ? [...document.querySelectorAll<HTMLElement>(".bookmark-drag-layer .bookmark-item")].find(
                (card) => card.dataset.bookmarkId === item.dataset.bookmarkId,
              )
            : item;
          return {
            key: item.dataset.bookmarkId!,
            appearance: source?.dataset.bookmarkPresentation,
            ink: source?.style.getPropertyValue("--bookmark-slot-ink") ?? "",
            // This positioned list owns each direct slot's layout box.
            // FLIP animates its visual transform, not its flow position;
            // the inert clone does not carry that WAAPI animation.
            top: item.offsetTop,
            height: item.offsetHeight,
            render: () => {
              const copy = (source ?? item).cloneNode(true) as HTMLElement;
              copy.classList.remove("is-new", "is-dragging", "is-exiting", "will-remove");
              for (const property of ["position", "left", "top", "width", "margin", "transform"])
                copy.style.removeProperty(property);
              return copy;
            },
          };
        });
        const positions = new Map(rows.map((row) => [row.key, row]));
        return {
          element: list,
          position: (key: string) => positions.get(key),
          refresh(key: string, element: HTMLElement) {
            const ink = positions.get(key)?.ink;
            if (ink !== undefined && element.style.getPropertyValue("--bookmark-slot-ink") !== ink)
              element.style.setProperty("--bookmark-slot-ink", ink);
          },
          range(from: number, to: number) {
            return rows.filter((row) => row.top < to && row.top + row.height > from);
          },
        };
      }
      if (name === "explorer") {
        if (explorer.inert) return null;
        const version = treeVersion;
        return {
          element: explorer,
          count: () => treeRows.length,
          position(key: string | number) {
            const index = treePositions.get(String(key));
            return index === undefined
              ? undefined
              : { top: treeOffsets[index], height: treeOffsets[index + 1] - treeOffsets[index] };
          },
          measure(rows: { key: string | number; height: number }[]) {
            if (version !== treeVersion) return false;
            const updates = rows.flatMap(({ key, height }) => {
              const index = treePositions.get(String(key)),
                row = index === undefined ? undefined : treeRows[index],
                size = Math.max(rowHeight(), height);
              return row?.kind === "section" && height > 0 && treeHeights.get(row.key) !== size
                ? [{ key: row.key, height: size }]
                : [];
            });
            if (!updates.length) return false;
            const scroll = explorer.scrollTop,
              at = treeIndexAt(scroll),
              anchor = treeRows[at]?.key,
              offset = scroll - (treeOffsets[at] ?? 0),
              atEnd = scroll > 0 && scroll + explorer.clientHeight >= explorer.scrollHeight - 8;
            for (const { key, height } of updates) treeHeights.set(key, height);
            indexTree();
            const next = anchor === undefined ? undefined : treePositions.get(anchor);
            if (atEnd) explorer.scrollTop = Math.max(0, treeOffsets.at(-1)! - explorer.clientHeight);
            else if (next !== undefined)
              explorer.scrollTop =
                treeOffsets[next] +
                Math.min(offset, Math.max(0, treeOffsets[next + 1] - treeOffsets[next] - 1));
            renderedTree = null;
            if (!renderTree()) notifySidebarLayout("explorer", { geometry: true });
            return true;
          },
          dynamic: () =>
            treeRows
              .filter(
                (row) =>
                  activeFiles.has(row.key) ||
                  isActiveTreeAncestor(row) ||
                  row.section === active ||
                  (row.kind !== "section" && !treeOpen(row.key)),
              )
              .map((row) => row.key),
          range(from: number, to: number) {
            const start = treeIndexAt(Math.max(0, from)),
              end = Math.min(treeRows.length, treeIndexAt(to) + 1);
            return treeRows.slice(start, end).map((row, offset) => ({
              key: row.key,
              top: treeOffsets[start + offset],
              height: treeOffsets[start + offset + 1] - treeOffsets[start + offset],
              render: () => {
                const localHeading =
                  !row.foreign && row.section && (logicalOutline || sections.has(row.section));
                if (localHeading && treeContent.get(row.section!) === undefined) return null;
                const element = presentTreeRow(row, start + offset, undefined, false);
                if (row.kind === "section") {
                  element.style.height = "auto";
                  element.style.minHeight = rowHeight() + "px";
                }
                return element;
              },
              prepare: async (signal: AbortSignal) => {
                const localHeading =
                  !row.foreign && row.section && (logicalOutline || sections.has(row.section));
                const markup = localHeading ? await prepareTreeHeading(row.section!, signal) : undefined;
                signal.throwIfAborted();
                const element = presentTreeRow(row, start + offset, undefined, false, markup);
                if (row.kind === "section") {
                  element.style.height = "auto";
                  element.style.minHeight = rowHeight() + "px";
                }
                return element;
              },
            }));
          },
        };
      }
      if (nav.inert) return null;
      return {
        ...outlineViewport.surface(),
        logicalMap: logicalOutline?.map(),
        refresh(key: string, element: HTMLElement) {
          if (logicalOutline) decorateOutlineItem(element);
          else sections.get(key)?.apply(element, key === active);
        },
        dynamic: () => {
          const ids = [];
          if (logicalOutline) return [...activePath.keys()];
          for (let row = byId.get(active); row; row = byId.get(row.parent ?? "")) ids.push(row.id);
          return ids;
        },
        prepare: () => logicalOutline?.prepare() ?? outlineViewport.ready(),
      };
    },
  };
  if (nav.dataset.tocPayload === "1") observeTocLoad(initialTocLoad);
  (window as any).__airiSidebar = api;
  return api;
}
