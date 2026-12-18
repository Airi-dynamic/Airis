import { searchNavigationPending, setSearchNavigationPending } from "../ui/navigation-state";
import { createPageResults } from "../results/page-results";
import { registerPageSearch } from "../ui/shortcut-router";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { activeReadingSurface } from "../../reader/reader-surface";
import { revealSearchRange, clearSearchReveals } from "../results/reveal";
import { setTreeSourceVisibility } from "../../dsl/dsl-tree-sources";
import type { Segment, SearchOptions, SearchHit, SearchResult, PageMatchRoot } from "../engine/types";
import { $ } from "../../util";
import { INPUT_KEYS, matches } from "../../reader/shortcuts";
import { contentShardsPinnable, pinAllContentShards } from "../../reading/windows/content-shards";
import { DomCorpus, SearchHighlights } from "../ui/dom";
import { SearchService } from "./service";
import { PageMatchReader } from "../results/page-result-store";
import {
  MatchProjectionWriter,
  MatchProjectionCache,
  filterMatchProjection,
  type MatchProjection,
} from "../engine/match-projection";
import { searchOptions, optionsFromUrl } from "../ui/options";
import { presentation } from "../../../shared/reader/reader-presentation";
import { cancelSearchFocus, focusSearchRange } from "../ui/focus";
import {
  SearchMatches,
  pageMatchBlock,
  searchLocator,
  type SearchMatch,
  type SearchMatchBlock,
  type SearchLocator,
} from "../engine/matches";
import { hitRanges } from "../engine/ranges";
import {
  captureReaderLocation,
  restoreReaderLocation,
  type ReaderLocation,
} from "../../reader/reader-workspace";
import { reserveReadingAnchor } from "../../reading/reading-anchor";
import { readerGeometry } from "../../reading/layout/reader-geometry";
import { obscuredViewportBottom } from "../../reading/layout/visible-viewport";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { searchControlIcon } from "../ui/control-icon";
import type { ReadingTargetOptions } from "../../reading/windows/section-folds";
import { readingExperienceAction, readingExperienceMilestone } from "../../reading/reading-experience";
import type { SourcePosition } from "../../source/source-tabs";

type SearchOrigin = ReaderLocation & { source?: SourcePosition };

type SearchWorkspace = {
  query: string;
  options: SearchOptions;
  pinned: boolean;
  resultsSuppressed: boolean;
  toolbarCollapsed: boolean;
  selection?: SearchLocator;
  origin: SearchOrigin | null;
};
declare global {
  interface Window {
    __airiPageSearchWorkspace?: { snapshot(): SearchWorkspace; restore(value: unknown): void };
  }
}

export function initSearch(contentWrap: HTMLElement, showToolbar: () => void): void {
  const input = $<HTMLInputElement>("search-input"),
    count = $("search-count");
  const prev = $("search-prev"),
    next = $("search-next"),
    back = $("search-return"),
    folded = $("search-folded"),
    box = $("search-box");
  const article = contentWrap.querySelector<HTMLElement>(".content");
  if (!input || !count || !prev || !next || !back || !article || !box) return;
  const clear = document.createElement("button");
  clear.type = "button";
  clear.id = "search-clear";
  clear.className = "search-clear";
  clear.setAttribute("aria-label", "清空本章搜索");
  clear.title = "清空搜索";
  clear.hidden = true;
  clear.append(searchControlIcon("close"));
  input.after(clear);
  const retry = document.createElement("button");
  retry.type = "button";
  retry.id = "search-retry";
  retry.className = "reader-notice-action reader-notice-action--toolbar";
  retry.textContent = "重试";
  retry.setAttribute("aria-label", "重试当前搜索");
  retry.setAttribute("data-search-ignore", "");
  retry.hidden = true;
  count.after(retry);
  const params = new URLSearchParams(location.search),
    options = optionsFromUrl(presentation.searchOptions ? params : new URLSearchParams());
  if (presentation.searchFoldedByDefault) options.includeFolded = true;
  const linkOptions = { ...options };
  let linked = params.has("find"),
    revision = 0,
    current = -1,
    origin: SearchOrigin | null = null;
  let hits = new SearchMatches(),
    pending = false,
    searchComplete = true,
    queuedStep = 0;
  let seedLoad: "loading" | "failed" | undefined;
  let queuedEndOffset: number | undefined;
  let schedule = 0,
    inputQueued = false,
    needsPayload = true,
    composing = false;
  let repairOwner: string | null = null,
    navigationRevision = 0;
  let ownerPreparation: AbortController | undefined;
  const advanceNavigation = () => {
    ownerPreparation?.abort();
    ownerPreparation = undefined;
    navigationLoad?.abort();
    return ++navigationRevision;
  };
  let retained: (SearchLocator & { navigate: boolean }) | null = null;
  let linkedPrepared = false;
  let linkedTarget: Segment | undefined;
  let resultsSuppressed = false;
  let selectedKinds: string[] = [];
  let pageCandidates: SearchHit[] = [];
  let pageMatchRoot: PageMatchRoot | undefined;
  let pageBlocks: MatchProjection | undefined;
  let preparingProjection = false;
  let filterRevision = 0;
  let filterLoad: AbortController | undefined;
  let queryLifetime = new AbortController();
  let navigationLoad: AbortController | undefined;
  let returningOrigin: { location: SearchOrigin; task: AbortController } | undefined;
  let currentMatch: {
    model: SearchMatches;
    index: number;
    read: Promise<SearchMatch>;
    value?: SearchMatch;
    navigating: boolean;
  } | null = null;
  const selectedNow = () =>
    currentMatch?.model === hits && currentMatch.index === current ? currentMatch.value : null;
  const retainCurrentSelection = async () => {
    const selected = currentMatch;
    if (!selected || selected.model !== hits || selected.index !== current) return null;
    let value: SearchMatch;
    try {
      value = selected.value ?? (await selected.read);
    } catch (error) {
      if ((error as Error)?.name === "AbortError") return null;
      throw error;
    }
    if (currentMatch !== selected || selected.model !== hits || selected.index !== current) return null;
    return { ...searchLocator(value), navigate: selected.navigating };
  };
  const updateCount = () => {
    count.textContent = hits.length
      ? current >= 0
        ? `${current + 1}/${hits.length}${searchComplete ? "" : "+"}`
        : `${hits.length} 处${searchComplete ? "" : "，继续检索…"}`
      : searchComplete
        ? "0 结果"
        : "继续检索全文…";
    if (searchComplete) count.removeAttribute("title");
    else count.title = "仍在检索全文；当前计数只包含已确认的命中";
  };
  const service = new SearchService();
  const projectionCache = new MatchProjectionCache();
  let refreshAfterNavigation = false;
  const resultView = createPageResults(input, count, {
    select: (index) => setCurrent(index),
    end: (offset) => {
      if (!input.value.trim()) return;
      if (searchComplete) {
        void setCurrent(Math.max(0, hits.length - 1 + offset));
        return;
      }
      // Reuse the query's existing deferred wrap queue. Enter on an End target
      // must wait for the complete result set, rather than activating the tail
      // of its first small delivery. Real input still relinquishes navigation.
      advanceNavigation();
      cancelSearchFocus();
      const task = (navigationLoad = new AbortController());
      queuedStep = offset - 1;
      queuedEndOffset = offset;
      retained = null;
      setSearchNavigationPending(true);
      count.textContent = "正在检索末尾匹配…";
      queryLifetime.signal.addEventListener("abort", () => task.abort(), { once: true, signal: task.signal });
      task.signal.addEventListener(
        "abort",
        () => {
          if (navigationLoad !== task) return;
          navigationLoad = undefined;
          queuedStep = 0;
          queuedEndOffset = undefined;
          setSearchNavigationPending(false);
          updateCount();
        },
        { once: true },
      );
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"])
        addEventListener(type, () => advanceNavigation(), {
          capture: true,
          passive: true,
          signal: task.signal,
        });
    },
    close: () => close(),
    clear: () => clearQuery(),
    step: (delta) => go(delta),
    retry: () => {
      void search();
    },
    leave: () => {
      pinned = false;
      syncState(true);
    },
    filter: (kinds) => {
      selectedKinds = kinds;
      applyKindFilter();
    },
  });
  const resultsToggle = document.createElement("button");
  resultsToggle.type = "button";
  resultsToggle.id = "search-results-toggle";
  resultsToggle.className = "ts-btn";
  resultsToggle.textContent = "结果";
  resultsToggle.title = "展开或收起页内搜索结果";
  resultsToggle.setAttribute("aria-controls", "page-search-panel");
  if (resultView) count.before(resultsToggle);
  const dismissResults = (reading = false, restoreFocus = true) => {
    document.getElementById("app")?.classList.remove("search-match-peek");
    resultsSuppressed = true;
    resultView?.open(false, reading);
    resultsToggle.setAttribute("aria-expanded", "false");
    if (restoreFocus) {
      const entry = resultsToggle.closest("[inert]")
        ? $("tb-restore")
        : toolbarCollapsed
          ? searchLauncher()
          : resultsToggle;
      entry?.focus({ preventScroll: true });
    }
  };
  resultsToggle.addEventListener("click", () => {
    if (resultView?.isOpen()) dismissResults();
    else {
      resultsSuppressed = false;
      pinned = true;
      syncState();
      resultView?.focus();
    }
  });
  let collapseGesture: { x: number; y: number; time: number; pointer: string; tail: boolean } | null = null;
  const consumeCollapseTail = (event: MouseEvent) => {
    const gesture = collapseGesture;
    if (!gesture || event.button !== 0) return;
    const nearby =
      event.timeStamp - gesture.time <= 600 &&
      Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) <= 8;
    if (event.type === "pointerdown") {
      if (!nearby || (event as PointerEvent).pointerType !== gesture.pointer) {
        collapseGesture = null;
        return;
      }
      gesture.tail = true;
    } else if (!gesture.tail || !nearby) return;
    // Folding can move the launcher before a double-click's second press.
    // That press still belongs to the fold gesture, even over another control.
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === "dblclick") collapseGesture = null;
  };
  for (const type of ["pointerdown", "click", "dblclick"] as const)
    document.addEventListener(type, consumeCollapseTail, { capture: true });
  document.addEventListener("click", (event) => {
    if (!resultView?.isOpen() || composing || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("#content-wrap")) dismissResults(true, false);
  });
  const statusObserver = new MutationObserver(() => resultView?.sync());
  statusObserver.observe(count, { childList: true, characterData: true, subtree: true });
  const refreshResults = (state = "") => {
    pageCandidates = [];
    pageMatchRoot = undefined;
    pageBlocks = undefined;
    resultView?.update(null, (id) => corpus.byId.get(id), state);
    resultView?.sync();
  };
  addEventListener("airi:search-index-ready", () => {
    count.dataset.indexReady = "true";
  });
  const corpusChanged = () => {
    if (searchNavigationPending() || returningOrigin) {
      refreshAfterNavigation = true;
      return;
    }
    refreshAfterNavigation = false;
    if (input.value && !schedule && !inputQueued)
      schedule = requestAnimationFrame(() => {
        schedule = 0;
        // A user may have started navigation after this refresh was scheduled.
        if (searchNavigationPending() || returningOrigin) {
          refreshAfterNavigation = true;
          return;
        }
        void search(true);
      });
  };
  let corpus = new DomCorpus(article, corpusChanged);
  addEventListener("airi:reader-navigation", (event) => {
    const detail = (event as CustomEvent).detail;
    if (detail?.active) {
      const returning = returningOrigin;
      // Returning uses the reader's own navigation, including its existing
      // ancestor recovery. Other destinations still cancel this search task.
      if (
        returning &&
        returning.task === navigationLoad &&
        !returning.task.signal.aborted &&
        detail.id &&
        [
          returning.location.anchor,
          returning.location.reading?.point.owner,
          ...(returning.location.ancestors ?? []),
        ].includes(detail.id)
      )
        return;
      advanceNavigation();
      navigationLoad?.abort();
      cancelSearchFocus();
    }
  });
  let highlights = new SearchHighlights(corpus);
  addEventListener("compiler:patch-committed", () => {
    projectionCache.clear();
    revision++;
    advanceNavigation();
    queryLifetime.abort();
    navigationLoad?.abort();
    service.cancel();
    corpus.cancelHitPreparation();
    highlights.dispose();
    corpus.dispose();
    if (schedule) cancelAnimationFrame(schedule);
    schedule = 0;
    corpus = new DomCorpus(article, corpusChanged);
    highlights = new SearchHighlights(corpus);
    hits = new SearchMatches();
    current = -1;
    currentMatch = null;
    retained = null;
    needsPayload = true;
    pending = false;
    count.textContent = "";
    cancelSearchFocus();
    if (input.value.trim()) void search();
  });
  const fail = (error: unknown) => {
    advanceNavigation();
    pending = false;
    if (!searchComplete) {
      hits = new SearchMatches();
      pageCandidates = [];
      current = -1;
      currentMatch = null;
      highlights.clear();
    }
    searchComplete = true;
    count.removeAttribute("title");
    setSearchNavigationPending(false);
    cancelSearchFocus();
    count.textContent = `搜索失败：${error instanceof Error ? error.message : String(error)}`;
    retry.hidden = false;
    resultView?.error(count.textContent ?? "搜索失败，可重试");
  };
  document.addEventListener("airi:search-paint-error", (event) => {
    if (input.value.trim()) fail((event as CustomEvent<{ error: unknown }>).detail.error);
  });
  const resetOrigin = () => {
    origin = null;
    back.classList.remove("show");
  };
  // Resolving an unmounted result precedes focusSearchRange. It needs its own
  // input lifetime so a superseded hit cannot keep fetching and mounting while
  // the reader has already moved on to another query, target, or gesture.
  const prepareHitOwner = (id: string, placement?: ReadingTargetOptions): Promise<void> | null => {
    const preparing = new AbortController();
    ownerPreparation = preparing;
    const geometry = readerGeometry(),
      reservation = reserveReadingAnchor(
        contentWrap,
        (geometry.content.left + geometry.content.right) / 2,
        innerHeight / 2,
        preparing.signal,
      );
    const finish = () => {
      if (ownerPreparation === preparing) ownerPreparation = undefined;
      reservation.release();
      preparing.abort();
    };
    const interrupt = () => {
      if (ownerPreparation !== preparing) return;
      advanceNavigation();
      cancelSearchFocus();
      updateCount();
    };
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"])
      addEventListener(type, interrupt, { capture: true, passive: true, signal: preparing.signal });
    try {
      const job = corpus.prepareOwner(id, preparing.signal, reservation.release, placement);
      if (job) return job.finally(finish);
      finish();
      return null;
    } catch (error) {
      finish();
      throw error;
    }
  };
  const setCurrent = async (index: number, navigate = true) => {
    if (!hits.length) return;
    const navigation = navigate ? advanceNavigation() : navigationRevision;
    const task = navigate ? (navigationLoad = new AbortController()) : null;
    const signal = task ? AbortSignal.any([task.signal, queryLifetime.signal]) : queryLifetime.signal;
    const model = hits;
    const originAtRequest: SearchOrigin | null =
      navigate && origin === null
        ? {
            ...captureReaderLocation(),
            source:
              (
                window as Window & {
                  __airiSourceWorkspace?: { capturePosition(): SourcePosition | null };
                }
              ).__airiSourceWorkspace?.capturePosition() ?? undefined,
          }
        : null;
    const nextIndex = ((index % model.length) + model.length) % model.length;
    let selected: NonNullable<typeof currentMatch> | undefined;
    const valid = () =>
      !signal.aborted &&
      navigation === navigationRevision &&
      currentMatch === selected &&
      selected?.model === hits;
    const observation = navigate
      ? readingExperienceAction("search-navigation", String(nextIndex + 1))
      : undefined;
    let outcome = "cancelled";
    try {
      if (navigate) cancelSearchFocus();
      if (navigate) setSearchNavigationPending(true);
      // Reserve before asynchronous lookup, including rapid Next/Previous.
      current = nextIndex;
      resultView?.select(current);
      selected = {
        model,
        index: nextIndex,
        read: model.read(nextIndex, signal),
        value: undefined as SearchMatch | undefined,
        navigating: navigate,
      };
      currentMatch = selected;
      const match = await selected.read;
      selected.value = match;
      if (!valid()) return;
      const { hit, offsets } = match;
      let positioned = false;
      let range = corpus.range(hit.id, offsets);
      if (!range && !navigate) {
        // Refreshing the selected result keeps its logical locator. Loading an
        // evicted owner would start a new reader destination and pull the user
        // back after they have followed a different document link.
        highlights.select(null);
        updateCount();
        return;
      }
      if (!range) {
        const loading =
          hit.segment?.o &&
          prepareHitOwner(
            hit.segment.o,
            navigate
              ? {
                  block: "center",
                  range: (owner) => {
                    const prepared = corpus.rangeInOwner(hit, offsets, owner);
                    if (prepared) positioned = true;
                    return prepared;
                  },
                }
              : undefined,
          );
        if (loading) {
          count.textContent = "正在载入目标正文…";
          await loading;
          if (!valid()) return;
        }
        if (hit.segment) corpus.accept(hit, { ...options, includeFolded: true });
        range = corpus.range(hit.id, offsets);
        if (!range) {
          if (repairOwner !== null) {
            count.textContent = "原目标已删除或存在歧义，请选择其他结果";
            return;
          }
          repairOwner = hit.segment?.o ?? "";
          count.textContent = "目标正文已更新，正在重新核对…";
          needsPayload = true;
          void search();
          return;
        }
      }
      if (navigate && origin === null) {
        origin = originAtRequest;
        back.classList.add("show");
      }
      const visibleRange = navigate ? revealSearchRange(range) : range;
      highlights.select(visibleRange);
      updateCount();
      if (navigate) await focusSearchRange(visibleRange, positioned);
      if (valid() && currentMatch === selected) {
        selected.navigating = false;
        outcome = "ready";
      }
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "AbortError") outcome = "failed";
      if (valid()) {
        if (error instanceof Error && error.name === "AbortError") {
          cancelSearchFocus();
          updateCount();
          count.textContent = "定位已取消，可再次选择结果";
        } else fail(error);
      }
    } finally {
      observation?.finish(outcome);
      if (navigate && navigation === navigationRevision) {
        setSearchNavigationPending(false);
        if (refreshAfterNavigation) corpusChanged();
      }
    }
  };
  function filteredCandidates() {
    return selectedKinds.length
      ? pageCandidates.filter((hit) =>
          selectedKinds.includes(hit.segment?.kind ?? corpus.byId.get(hit.id)?.kind ?? "prose"),
        )
      : pageCandidates;
  }
  async function filteredProjection(root: MatchProjection, signal: AbortSignal): Promise<MatchProjection> {
    for (;;) {
      const kinds = [...selectedKinds],
        stamp = JSON.stringify(kinds);
      const result = await filterMatchProjection(root, kinds, signal);
      if (stamp === JSON.stringify(selectedKinds)) return result;
    }
  }
  async function applyKindFilter() {
    if (!input || !count) return;
    advanceNavigation();
    const ticket = ++filterRevision;
    filterLoad?.abort();
    if (preparingProjection) return;
    const task = (filterLoad = new AbortController());
    const signal = AbortSignal.any([task.signal, queryLifetime.signal]);
    const began = performance.now(),
      own = revision,
      complete = searchComplete;
    const selected = selectedNow(),
      visible = filteredCandidates();
    navigationLoad?.abort();
    if (complete) pending = true;
    const valid = () => !signal.aborted && own === revision && ticket === filterRevision;
    try {
      const blocks = pageMatchRoot && pageBlocks ? await filteredProjection(pageBlocks, signal) : undefined;
      if (!valid()) return;
      const unchanged = !!pageMatchRoot && !!blocks && hits.sameProjection(pageMatchRoot, blocks);
      const model = unchanged
        ? hits
        : (hits =
            pageMatchRoot && blocks
              ? new SearchMatches([], { root: pageMatchRoot, blocks })
              : new SearchMatches(visible));
      if (!unchanged) {
        current = -1;
        currentMatch = null;
        resultView?.update(model, (id) => corpus.byId.get(id), "没有匹配结果，可调整内容类型筛选");
      }
      highlights.set(
        visible,
        { revision, text: input.value },
        pageMatchRoot ? { root: pageMatchRoot, options, kinds: selectedKinds } : undefined,
      );
      updateCount();
      if (!valid() || hits !== model) return;
      const index = unchanged
        ? current
        : selected
          ? await model.restore(searchLocator(selected), signal)
          : -1;
      if (!valid() || hits !== model) return;
      if (complete) pending = false;
      current = index;
      if (complete && queuedStep) {
        const step = queuedStep;
        queuedStep = 0;
        void setCurrent(index >= 0 ? index + step : step < 0 ? step : step - 1);
      } else if (index >= 0) {
        if (!unchanged || !selected) void setCurrent(index, false);
      } else cancelSearchFocus();
      performance.clearMeasures("airi-search:kind-filter");
      performance.measure("airi-search:kind-filter", { start: began });
    } catch (error) {
      if (valid()) fail(error);
    }
  }
  const search = async (preserveSelection = false) => {
    if (composing) return;
    // Visibility changes are applied by corpus.refresh() after the seed arrives.
    // Repainting an error can itself change layout, so it must not retry the download.
    if (preserveSelection && seedLoad && corpus.pendingSource()) return;
    if (preserveSelection && current >= 0 && current < hits.length) {
      const request = { revision, navigation: navigationRevision, query: input.value },
        selected = await retainCurrentSelection();
      if (
        revision !== request.revision ||
        navigationRevision !== request.navigation ||
        input.value !== request.query
      )
        return;
      if (selected) retained = selected;
    }
    resultView?.prepareQuery(preserveSelection);
    queryLifetime.abort();
    queryLifetime = new AbortController();
    preparingProjection = false;
    refreshAfterNavigation = false;
    navigationLoad?.abort();
    const own = ++revision,
      query = input.value,
      searchSignal = queryLifetime.signal;
    seedLoad = undefined;
    const observation = query.trim() ? readingExperienceAction("search-results", query) : undefined;
    if (observation)
      searchSignal.addEventListener("abort", () => observation.finish("cancelled"), { once: true });
    advanceNavigation();
    try {
      const preparationStarted = performance.now();
      service.cancel();
      corpus.cancelHitPreparation();
      pending = true;
      searchComplete = false;
      count.removeAttribute("title");
      retry.hidden = true;
      hits = new SearchMatches();
      current = -1;
      currentMatch = null;
      highlights.clear();
      // Revalidating a reading-state change does not move the accepted word.
      // Keep its focus/temporary reveal until the same locator is restored or
      // rejected; new user queries still release it immediately.
      if (!preserveSelection) cancelSearchFocus();
      count.textContent = query.trim() ? "准备正文…" : "";
      refreshResults(query.trim() ? "正在搜索…" : undefined);
      if (!query.trim()) {
        pending = false;
        searchComplete = true;
        return;
      }
      /* 种子已被丢弃时，语料改由 DomCorpus.collect() 从现场 DOM 投影。此时未物化的
         分片根本不在 DOM 里，整篇会静默缩成「已物化的那几屏」——读者搜不到明明存在
         的词且没有任何提示。所以先把正文补齐再投影；补齐后水位回到分片之前，
         但这条回退路径在分片之前本来就是那个水位。 */
      /* 巨页的种子被搬出了 HTML，首次搜索时才取回（dom.ts 的 prepareSource）。
         必须在读 source() 之前 await。取不回来时 prepareSource 保留种子并抛出，
         于是下面按 pendingSource() 判「这次没到手」，而不是判「这份语料作废」——
         后者会让巨页去补齐整篇正文，那是不可逆的。 */
      if (corpus.pendingSource()) {
        seedLoad = "loading";
        count.textContent = "正在载入索引…";
        try {
          await corpus.prepareSource();
        } catch {
          /* 交给下面的分支报错：重搜一次即可重试，种子还在。 */
        }
        if (own !== revision) return;
        seedLoad = undefined;
      }
      if (!corpus.source()) {
        /* 种子外置的页面不能靠补齐正文
           建语料。实测一篇长文（文本 10.6MB）补齐要把 1.2 万节点推到 54.3 万、抓 431
           个分片、首次搜索 20.5s，之后 degraded 闸永不卸载，读者每一次滚动都在为这
           几十万节点付费。另两篇长文分别达到 55.9 万和 79.5 万个节点。
           「索引暂时取不回来」是可恢复的（重搜/刷新），全量物化不可逆 —— 巨页上只能
           选前者，并且要如实说出来，不能悄悄缩成「已物化的那几屏」。 */
        if (!contentShardsPinnable()) {
          pending = false;
          if (corpus.pendingSource()) seedLoad = "failed";
          count.textContent = seedLoad === "failed" ? "索引载入失败，可重试" : "索引已失效，请刷新页面";
          retry.hidden = false;
          resultView?.error(count.textContent);
          observation?.finish("failed");
          return;
        }
        count.textContent = "正在补齐正文…";
        await pinAllContentShards();
        if (own !== revision) return;
      }
      const changed = await corpus.refresh();
      needsPayload ||= changed;
      if (own !== revision) return;
      count.textContent = "检索…";
      performance.clearMeasures("airi-search:prepare");
      performance.measure("airi-search:prepare", { start: preparationStarted });
      const queryStarted = performance.now();
      let delivery = 0;
      let firstPresented = false;
      let rendering: Promise<boolean | void> = Promise.resolve();
      let hitPreparation: ReturnType<DomCorpus["openHitPreparation"]> | undefined;
      const prepareHitPage = () => (hitPreparation ??= corpus.openHitPreparation(options, searchSignal));
      // Commit the small verified prefix before preparing all remaining
      // locators. Replacing the query cancels this reading lifetime immediately.
      const inOrder =
        (deliver: (result: SearchResult) => Promise<boolean | void>) => (result: SearchResult) => {
          rendering = rendering.then(
            () => deliver(result),
            () => deliver(result),
          );
          rendering = rendering.catch((error) => {
            observation?.finish((error as Error)?.name === "AbortError" ? "cancelled" : "failed");
            if (own === revision) fail(error);
          });
          return rendering;
        };
      service.query(
        {
          op: "page",
          query,
          earlyPageResults: !linked && repairOwner === null && !retained,
          options: corpus.engineOptions(options),
          ownerStates: corpus.ownerStates(),
          ...(linked && !linkedPrepared && params.get("segment")
            ? {
                linkedTarget: {
                  id: params.get("segment")!,
                  at: Number(params.get("at")),
                  until: Number(params.get("until")),
                  match: params.get("match") ?? "",
                },
              }
            : {}),

          ...(needsPayload
            ? corpus.source()
              ? { source: corpus.source(), updates: corpus.updates() }
              : { segments: corpus.payload() }
            : {}),
        },
        inOrder(async (result) => {
          const received = ++delivery;
          try {
            if (own !== revision || received !== delivery) return;
            if (result.error) {
              // A failed query says nothing about the immutable corpus. Retain it
              // so large, sharded documents can recover without reloading the page.
              observation?.finish("failed");
              fail(new Error(result.error));
              return;
            }
            performance.clearMeasures("airi-search:engine-transport");
            performance.measure("airi-search:engine-transport", { start: queryStarted });
            const candidatesStarted = performance.now();
            if (result.complete) needsPayload = false;
            if (linked && !linkedPrepared) {
              linkedPrepared = true;
              linkedTarget = result.linkedTarget;
              const sameProjection = (hit: SearchHit) => {
                if (
                  hit.segment?.o !== linkedTarget!.o ||
                  hit.segment?.txt !== linkedTarget!.txt ||
                  JSON.stringify(hit.segment?.a) !== JSON.stringify(linkedTarget!.a)
                )
                  return false;
                for (const [at, until] of hitRanges(hit))
                  if (at === Number(params.get("at")) && until === Number(params.get("until"))) return true;
                return false;
              };
              let matchingProjection = !!linkedTarget && result.hits.some(sameProjection);
              if (linkedTarget?.o && result.pageMatches) {
                for await (const hit of new PageMatchReader(result.pageMatches).forOwners(
                  [linkedTarget.o],
                  searchSignal,
                )) {
                  if (sameProjection(hit)) {
                    matchingProjection = true;
                    break;
                  }
                }
                if (own !== revision || received !== delivery) return;
              }
              const needsOriginalProjection = linkedTarget && !matchingProjection;
              if (linkedTarget?.o && needsOriginalProjection) {
                await corpus.prepareOwner(linkedTarget.o);
                if (own !== revision || received !== delivery) return;
                const owner = corpus.owner(linkedTarget.o);
                let block = owner?.closest<HTMLElement>(
                  ".custom-block:is(.has-tree-sources,.timeline,.matrix)",
                );
                let revealed = false;
                while (block) {
                  if (!block.classList.contains("is-tree-source-visible")) {
                    setTreeSourceVisibility(block, true);
                    block.dispatchEvent(
                      new CustomEvent("airi:dsl-source-visibility-changed", { bubbles: true }),
                    );
                    revealed = true;
                  }
                  block = block.parentElement?.closest<HTMLElement>(
                    ".custom-block:is(.has-tree-sources,.timeline,.matrix)",
                  );
                }
                if (revealed) {
                  // Refresh only affected owners. Keep the immutable seed and all
                  // unrelated shards unloaded, including for old URLs without owner.
                  needsPayload = true;
                  void search();
                  return;
                }
              }
            }
            let visible: SearchHit[] = [];
            const projected = new MatchProjectionWriter(searchSignal);
            const corpusRevision = corpus.semanticVersion;
            const projectionKey =
              result.pageMatches && article.hasAttribute("data-logical-window")
                ? projectionCache.key(result.pageMatches.root.digest, corpusRevision, options.includeFolded)
                : undefined;
            let acceptedProjection = projectionKey ? projectionCache.get(projectionKey) : undefined;
            const filtering = performance.now();
            const cooperate = createReaderTaskBudget(searchSignal);
            if (result.pageMatches && !acceptedProjection) {
              const reader = new PageMatchReader(result.pageMatches),
                preparePage = await prepareHitPage();
              corpus.pruneHitLocators();
              for await (const page of reader.metadataPages(searchSignal)) {
                const accept = await preparePage(page.map((row) => row.hit));
                if (own !== revision || received !== delivery) return;
                for (const row of page) {
                  const visible =
                    accept.unloaded(row.hit) ?? accept.full(await reader.readHit(row.address, searchSignal));
                  if (visible) {
                    const flush = projected.append(pageMatchBlock(row.hit, row.start, row.count));
                    if (flush) await flush;
                  }
                  const pending = cooperate();
                  if (pending) await pending;
                }
              }
            } else if (!result.pageMatches) {
              await corpus.prepareHits(result.hits, options, await prepareHitPage());
              if (own !== revision || received !== delivery) return;
              for (const hit of result.hits) {
                if (corpus.accept(hit, options)) visible.push(hit);
                const pending = cooperate();
                if (pending) await pending;
              }
            }
            if (result.pageMatches) corpus.pruneHitLocators();
            performance.clearMeasures("airi-search:candidates");
            performance.measure("airi-search:candidates", { start: candidatesStarted });
            if (own !== revision || received !== delivery) return;
            performance.clearMeasures("airi-search:filter");
            performance.measure("airi-search:filter", { start: filtering });
            if (corpus.dirty) {
              needsPayload = true;
              void search(true);
              return;
            }
            preparingProjection = true;
            filterLoad?.abort();
            pageCandidates = visible;
            pageMatchRoot = result.pageMatches;
            if (result.pageMatches && !acceptedProjection) {
              acceptedProjection = await projected.finish();
              if (projectionKey && !corpus.dirty && corpusRevision === corpus.semanticVersion)
                projectionCache.put(projectionKey, acceptedProjection);
            }
            pageBlocks = acceptedProjection;
            const filteredBlocks = pageBlocks
              ? await filteredProjection(pageBlocks, searchSignal)
              : undefined;
            if (own !== revision || received !== delivery) return;
            preparingProjection = false;
            filterRevision++;
            visible = filteredCandidates();
            // A hidden or excluded prefix proves nothing about the remaining document.
            if (!result.complete && !visible.length) return false;
            const nextHits =
              pageMatchRoot && filteredBlocks
                ? new SearchMatches([], { root: pageMatchRoot, blocks: filteredBlocks })
                : new SearchMatches(visible);
            // A later batch changes the result model, not the destination
            // already being prepared. Verify its exact occurrence before
            // moving that same navigation object into the replacement model.
            let carried: typeof currentMatch, carriedIndex: number;
            for (;;) {
              carried = currentMatch;
              const locator = await retainCurrentSelection();
              carriedIndex = locator ? await nextHits.restore(locator, searchSignal) : -1;
              if (own !== revision || received !== delivery) return;
              if (carried === currentMatch) break;
            }
            pending = false;
            searchComplete = result.complete;
            hits = nextHits;
            if (carried && carriedIndex >= 0) {
              carried.model = hits;
              carried.index = carriedIndex;
              current = carriedIndex;
              retained = null;
            } else {
              if (carried) advanceNavigation();
              current = -1;
              currentMatch = null;
            }
            const accepted = hits;
            if (result.complete)
              readingExperienceMilestone("search-candidates-complete", { query, matches: hits.length });
            const seek = async (
              predicate: (match: SearchMatch) => boolean,
              mayContain?: (block: SearchMatchBlock) => boolean,
            ) => {
              const index = await accepted.findIndex(predicate, searchSignal, mayContain);
              if (own !== revision || received !== delivery || hits !== accepted)
                throw new DOMException("搜索结果已替换", "AbortError");
              return index;
            };
            const restore = async (locator: SearchLocator) => {
              const index = await accepted.restore(locator, searchSignal);
              if (own !== revision || received !== delivery || hits !== accepted)
                throw new DOMException("搜索结果已替换", "AbortError");
              return index;
            };
            const uniqueIndices = async (
              predicate: (match: SearchMatch) => boolean,
              mayContain?: (block: SearchMatchBlock) => boolean,
            ) => {
              const indices = await accepted.indices(predicate, searchSignal, 2, mayContain);
              if (own !== revision || received !== delivery || hits !== accepted)
                throw new DOMException("搜索结果已替换", "AbortError");
              return indices;
            };
            const changedPage =
              params.has("revision") &&
              !!document.documentElement.dataset.pageVersion &&
              params.get("revision") !== document.documentElement.dataset.pageVersion;
            // Workspace restoration and late layout refreshes repeat the query
            // after link navigation is consumed. Offer recovery without trying
            // to navigate again or overriding the reader's own filters.
            const missingLink =
              changedPage &&
              result.complete &&
              !hits.length &&
              params.has("segment") &&
              !selectedKinds.length &&
              params.get("find")?.slice(0, 256) === query &&
              (Object.keys(linkOptions) as (keyof SearchOptions)[]).every(
                (key) => linkOptions[key] === options[key],
              );
            const collection = window.__airiGlobalSearchWorkspace;
            resultView?.update(
              hits,
              (id) => corpus.byId.get(id),
              missingLink
                ? "此页已更新，当前正文中未找到原链接的文字。"
                : "没有匹配结果，可调整关键词或开启“含折叠”",
              missingLink && collection ? () => collection.findInCollection(query, options) : undefined,
            );
            if (carried && carriedIndex >= 0) resultView?.select(carriedIndex);
            const painting = performance.now();
            highlights.set(
              visible,
              { revision: own, text: query },
              pageMatchRoot ? { root: pageMatchRoot, options, kinds: selectedKinds } : undefined,
            );
            // A retained destination can still be preparing when this batch
            // replaces its highlight set. Carry its current Range as well.
            if (carried && carriedIndex >= 0 && carried.value)
              highlights.select(corpus.range(carried.value.hit.id, carried.value.offsets));
            performance.clearMeasures("airi-search:highlight-setup");
            performance.measure("airi-search:highlight-setup", { start: painting });
            updateCount();
            if (repairOwner !== null) {
              const candidates = await uniqueIndices(
                ({ hit }) => {
                  const segment = corpus.byId.get(hit.id);
                  return (
                    (segment ?? hit.segment)?.o === repairOwner ||
                    !!segment?.refs.some(
                      (node) => node?.parentElement?.closest("[data-search-owner]")?.id === repairOwner,
                    )
                  );
                },
                (block) => block.hit.segment?.o === repairOwner,
              );
              if (candidates.length === 1) {
                setCurrent(candidates[0]);
                repairOwner = null;
              } else {
                count.textContent = `原目标已删除或存在歧义；当前 ${hits.length} 处命中`;
                repairOwner = null;
              }
            } else if (missingLink && linked) {
              linked = false;
              count.textContent = "此页已更新，未找到原文";
            } else if (linked) {
              linked = false;
              let index: number;
              const id = params.get("segment");
              if (id) {
                const at = Number(params.get("at")),
                  until = Number(params.get("until"));
                index = await seek(
                  ({ hit, offsets }) =>
                    (hit.id === id ||
                      (!!linkedTarget &&
                        hit.segment?.o === linkedTarget.o &&
                        hit.segment?.txt === linkedTarget.txt &&
                        JSON.stringify(hit.segment?.a) === JSON.stringify(linkedTarget.a))) &&
                    offsets[0] === at &&
                    offsets[1] === until &&
                    (corpus.byId.get(hit.id) ?? hit.segment)?.txt.slice(at, until) === params.get("match"),
                  (block) =>
                    block.hit.id === id || (!!linkedTarget && block.hit.segment?.o === linkedTarget.o),
                );
                if (index < 0 && !linkedTarget) {
                  let slug = location.hash.slice(1);
                  try {
                    slug = decodeURIComponent(slug);
                  } catch {
                    /* raw */
                  }
                  const alternatives = await uniqueIndices(
                    ({ hit, offsets }) => {
                      const segment = corpus.byId.get(hit.id) ?? hit.segment;
                      return segment?.slug === slug && segment.txt.slice(...offsets) === params.get("match");
                    },
                    (block) => block.hit.segment?.slug === slug,
                  );
                  if (alternatives.length === 1) index = alternatives[0];
                }
                if (index < 0) {
                  count.textContent = "原命中已变化；请从当前结果重新选择";
                  return;
                }
              } else {
                let slug = location.hash.slice(1);
                try {
                  slug = decodeURIComponent(slug);
                } catch {
                  /* raw */
                }
                index = await seek(
                  ({ hit }) => (corpus.byId.get(hit.id) ?? hit.segment)?.slug === slug,
                  (block) => block.hit.segment?.slug === slug,
                );
                if (index < 0 && !slug) index = 0;
              }
              if (index >= 0 && hits.length) {
                setCurrent(index);
                if (changedPage) count.title = "文档已更新；已按当前正文复核命中位置";
              } else if (hits.length) count.textContent = "原章节没有匹配；请选择当前结果";
            } else if (queuedStep && (result.complete || (queuedStep > 0 && queuedStep <= hits.length))) {
              const step = queuedStep,
                endOffset = queuedEndOffset,
                prior = retained;
              const from = prior ? await restore(prior) : -1;
              queuedStep = 0;
              retained = null;
              if (hits.length)
                setCurrent(
                  endOffset !== undefined
                    ? Math.max(0, hits.length - 1 + endOffset)
                    : from >= 0
                      ? from + step
                      : step < 0
                        ? step
                        : step - 1,
                );
              else if (endOffset !== undefined) advanceNavigation();
            } else if (retained) {
              // A late, unrelated DSL layout update must not erase an already
              // accepted navigation. Restore only the same verified locator, never
              // another occurrence that happens to contain the same text.
              const saved = retained;
              retained = null;
              const index = await restore(saved);
              if (index >= 0) setCurrent(index, saved.navigate);
              else cancelSearchFocus();
            }
            // Observe the accepted model independently: a presentation frame
            // must never hold the engine's next candidate page or preview ACK.
            if (observation)
              void (async () => {
                const presented = await resultView?.presented(accepted, searchSignal);
                if (!presented)
                  await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
                if (own !== revision || searchSignal.aborted || (!result.complete && hits !== accepted))
                  return;
                if (!firstPresented) {
                  firstPresented = true;
                  readingExperienceMilestone("search-first-results-usable", {
                    query,
                    matches: hits.length,
                    complete: result.complete,
                    visible: presented === true,
                    surface: presented ? "results" : "toolbar",
                  });
                }
                if (result.complete) {
                  readingExperienceMilestone("search-complete-usable", {
                    query,
                    matches: hits.length,
                    visible: presented === true,
                    surface: presented ? "results" : "toolbar",
                  });
                  observation?.finish("ready");
                }
              })().catch((error) => {
                if (own === revision)
                  observation?.finish((error as Error)?.name === "AbortError" ? "cancelled" : "failed");
              });
            performance.clearMarks("airi-search-result");
            performance.mark("airi-search-result", { detail: { complete: result.complete } });
            return true;
          } catch (error) {
            observation?.finish((error as Error)?.name === "AbortError" ? "cancelled" : "failed");
            if (own === revision) preparingProjection = false;
            if (own === revision && received === delivery && (error as Error)?.name !== "AbortError")
              fail(error);
          }
        }),
      );
    } catch (error) {
      observation?.finish((error as Error)?.name === "AbortError" ? "cancelled" : "failed");
      if (own === revision) fail(error);
    }
  };
  retry.addEventListener("click", () => {
    void search();
  });
  addEventListener("online", () => {
    if (seedLoad === "failed" && corpus.pendingSource() && input.value.trim()) void search();
  });
  const changed = () => {
    resultsSuppressed = false;
    syncState();
    dispatchEvent(new Event("airi:workspace-changed"));
    inputQueued = false;
    linked = false;
    repairOwner = null;
    retained = null;
    resetOrigin();
    void search();
  };
  // Cancel obsolete work immediately and coalesce same-task input events.
  // Do not add a fixed typing delay on top of cooperative Worker processing.
  const queueInput = () => {
    const queued = performance.now();
    inputQueued = true;
    revision++;
    advanceNavigation();
    queryLifetime.abort();
    navigationLoad?.abort();
    service.cancel();
    corpus.cancelHitPreparation();
    queuedStep = 0;
    retained = null;
    pending = true;
    cancelSearchFocus();
    count.textContent = "正在搜索…";
    refreshResults("正在搜索…");
    const own = revision;
    queueMicrotask(() => {
      if (!inputQueued || composing || own !== revision) return;
      inputQueued = false;
      performance.clearMeasures("airi-search:input-wait");
      performance.measure("airi-search:input-wait", { start: queued });
      changed();
    });
  };
  const optionsSlot = $("page-search-options");
  const syncOptions = optionsSlot ? searchOptions(optionsSlot, options, changed, false) : undefined;
  folded?.setAttribute("aria-pressed", String(options.includeFolded));
  folded?.addEventListener("click", () => {
    options.includeFolded = !options.includeFolded;
    folded.setAttribute("aria-pressed", String(options.includeFolded));
    changed();
  });
  const go = (step: number) => {
    if (!input.value.trim()) return;
    const index = current < 0 ? (step < 0 ? hits.length - 1 : 0) : current + step;
    // Wrapping requires the complete document, not the end of its early prefix.
    if (pending || (!searchComplete && (index < 0 || index >= hits.length || (current < 0 && step < 0))))
      queuedStep += step;
    else setCurrent(index);
  };
  // 顶部编辑框与搜索工作区分别保留状态。收起编辑框只改变几何，不清查询、命中或右侧结果。
  const launcher = $("search-open");
  const mobileLauncher = $("btn-search-mobile");
  const compactToolbar = !presentation.searchOptions;
  const toolbar = box.closest(".topbar");
  const separateToolbar = () => toolbar?.hasAttribute("data-reader-search-drawer");
  const searchLauncher = () => (separateToolbar() ? mobileLauncher : launcher);
  // 图标是开关，不算「在用搜索栏」：按下它本身就会把焦点送进栏内，若它算展开条件，
  // 收起后 syncState 会当场把栏重新撑开（图标在展开态点着像失灵），再点也永远回不到
  // 「closed → open」那一支。
  const inUse = () =>
    (box.contains(document.activeElement) || !!document.activeElement?.closest("#page-search-panel")) &&
    document.activeElement !== launcher;
  let pinned = false,
    toolbarCollapsed = false,
    toolbarDragging = false,
    collapseTimer = 0;
  // 输入、指针和焦点活动重新计时。软键盘还在编辑时，不能把焦点从搜索框移走。
  const armCollapse = () => {
    clearTimeout(collapseTimer);
    collapseTimer = 0;
    const idle = PUBLIC_CONFIG.reader.search.collapseIdleMs;
    if (!idle || box.dataset.searchState === "closed") return;
    collapseTimer = window.setTimeout(() => {
      collapseTimer = 0;
      if (
        composing ||
        toolbarDragging ||
        pending ||
        searchNavigationPending() ||
        (inUse() && obscuredViewportBottom() > 0)
      )
        armCollapse();
      else collapseToolbar();
    }, idle);
  };
  // focusout 时 document.activeElement 尚未落定，用 blurring 显式告诉这次重算「焦点即将
  // 离开」，而不是在那边照抄一份同样的判据 —— 抄漏一项就会静默卡在错误状态。
  const syncState = (blurring = false) => {
    const editing =
      pinned || !!input.value || (!blurring && inUse()) || box.classList.contains("mobile-open");
    const hasQuery = !!input.value.trim();
    // An IME candidate is not a submitted query. Keep an existing result editor
    // mounted during composition, but do not summon it for the first candidate.
    const workspaceOpen = (composing ? resultView?.isOpen() === true : hasQuery) && !resultsSuppressed;
    const open = !toolbarCollapsed && editing;
    const nextState = open ? "open" : "closed",
      layoutChanged = box.dataset.searchState !== nextState;
    box.dataset.searchState = nextState;
    launcher?.setAttribute("aria-expanded", String(open));
    mobileLauncher?.setAttribute(
      "aria-expanded",
      String(open && separateToolbar() && (compactToolbar || box.classList.contains("mobile-open"))),
    );
    clear.hidden = !input.value;
    resultsToggle.disabled = !hasQuery;
    resultView?.open(workspaceOpen);
    resultsToggle.setAttribute("aria-expanded", String(workspaceOpen));
    resultView?.sync();
    // Native target preparation starts in the same input task. Give it the
    // committed toolbar metric, rather than the previous ResizeObserver frame.
    if (layoutChanged) toolbar?.dispatchEvent(new Event("airi:search-state"));
    armCollapse();
  };
  const collapseToolbar = () => {
    toolbarCollapsed = true;
    pinned = false;
    box.classList.remove("mobile-open");
    // Never leave keyboard focus in the now zero-width input or hidden tools.
    if (box.contains(document.activeElement) && document.activeElement !== launcher)
      searchLauncher()?.focus({ preventScroll: true });
    syncState();
  };
  const close = () => {
    linked = false;
    refreshAfterNavigation = false;
    const restoreFocus =
      box.contains(document.activeElement) ||
      !!document.activeElement?.closest("#page-search-panel") ||
      document.activeElement === mobileLauncher;
    inputQueued = false;
    revision++;
    advanceNavigation();
    queryLifetime.abort();
    navigationLoad?.abort();
    retained = null;
    service.cancel();
    corpus.cancelHitPreparation();
    pending = false;
    searchComplete = true;
    count.removeAttribute("title");
    queuedStep = 0;
    input.value = "";
    clearSearchReveals();
    retry.hidden = true;
    hits = new SearchMatches();
    current = -1;
    currentMatch = null;
    highlights.clear();
    refreshResults(composing ? "正在输入…" : undefined);
    cancelSearchFocus();
    count.textContent = "";
    resetOrigin();
    input.blur();
    if (document.activeElement instanceof HTMLElement && document.activeElement.closest("#page-search-panel"))
      document.activeElement.blur();
    box.classList.remove("mobile-open");
    pinned = false;
    toolbarCollapsed = true;
    resultsSuppressed = false;
    syncState();
    if (restoreFocus) {
      // The desktop launcher disappears with the mobile search row. Return to
      // its visible entry, without taking focus from a reader outside the UI.
      searchLauncher()?.focus({ preventScroll: true });
    }
  };
  const clearQuery = () => {
    composing = false;
    linked = false;
    close();
    // Clear the query, not the editing intent. A dismissed right editor hands
    // keyboard focus back to the empty top input instead of a hidden control.
    toolbarCollapsed = false;
    pinned = true;
    if (separateToolbar()) box.classList.add("mobile-open");
    syncState();
    input.focus({ preventScroll: true });
    dispatchEvent(new Event("airi:workspace-changed"));
  };
  clear.addEventListener("click", clearQuery);
  addEventListener("airi:page-search-close", close);
  addEventListener("airi:page-search-dismiss", (event) =>
    dismissResults(
      true,
      (event as CustomEvent<{ restoreFocus?: boolean }>).detail?.restoreFocus === true ||
        !!document.activeElement?.closest("#pane-right"),
    ),
  );
  box.addEventListener("focusin", () => syncState());
  for (const type of ["keydown", "pointerenter", "pointermove"])
    box.addEventListener(type, armCollapse, { capture: true, passive: true });
  box.addEventListener("pointerdown", () => {
    toolbarDragging = true;
    armCollapse();
  });
  const releaseToolbar = () => {
    if (!toolbarDragging) return;
    toolbarDragging = false;
    armCollapse();
  };
  addEventListener("pointerup", releaseToolbar);
  addEventListener("pointercancel", releaseToolbar);
  addEventListener("blur", releaseToolbar);
  // focusout 时 document.activeElement 尚未落定，焦点去向只能从 relatedTarget 读。
  box.addEventListener("focusout", (event) => {
    const next = (event as FocusEvent).relatedTarget;
    if (next instanceof Element && (box.contains(next) || next.closest("#page-search-panel"))) return;
    pinned = false;
    syncState(true);
  });
  launcher?.addEventListener("click", (event) => {
    // The second click of a double-click must not reopen the just-folded editor.
    if (event.detail > 1) return;
    if (box.dataset.searchState === "closed") {
      toolbarCollapsed = false;
      resultsSuppressed = false;
      pinned = true;
      syncState();
      input.focus({ preventScroll: true });
    } else {
      if (event.detail === 1)
        collapseGesture = {
          x: event.clientX,
          y: event.clientY,
          time: event.timeStamp,
          pointer: event instanceof PointerEvent ? event.pointerType : "mouse",
          tail: false,
        };
      collapseToolbar();
    }
  });
  box.addEventListener("dblclick", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    // Preserve native word selection and individual tool-button actions.
    if (target?.closest("input,textarea,select,[contenteditable],button:not(#search-open)")) return;
    event.preventDefault();
    collapseToolbar();
  });
  input.maxLength = 256;
  input.addEventListener("compositionstart", () => {
    inputQueued = false;
    composing = true;
    if (schedule) cancelAnimationFrame(schedule);
    schedule = 0;
    revision++;
    advanceNavigation();
    queryLifetime.abort();
    navigationLoad?.abort();
    retained = null;
    service.cancel();
    corpus.cancelHitPreparation();
    pending = false;
    searchComplete = true;
    count.removeAttribute("title");
    queuedStep = 0;
    hits = new SearchMatches();
    current = -1;
    currentMatch = null;
    highlights.clear();
    syncState();
    refreshResults("正在输入…");
    cancelSearchFocus();
    count.textContent = "";
  });
  // 新的顶部输入意图重新展开，包括脚本赋值后派发 input 的既有入口。
  input.addEventListener("focus", () => {
    toolbarCollapsed = false;
    resultsSuppressed = false;
    syncState();
  });
  input.addEventListener("input", (event) => {
    // The right-side editor forwards input here without asking to reopen the top row.
    const fromResults = !!document.activeElement?.closest("#page-search-panel");
    if (!fromResults) toolbarCollapsed = false;
    else if (!input.value.trim() && !composing && !(event as InputEvent).isComposing) {
      clearQuery();
      return;
    }
    resultsSuppressed = false;
    syncState();
    if (!(event as InputEvent).isComposing) queueInput();
  });
  input.addEventListener("compositionend", () => {
    composing = false;
    const own = revision;
    // Chrome sends a final input too; browsers that do not still need a query.
    setTimeout(() => {
      if (own === revision) queueInput();
    }, 0);
  });
  box.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (matches(INPUT_KEYS.close, e)) {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.target !== input) return;
    if (matches(INPUT_KEYS.next, e) || matches(INPUT_KEYS.nextLine, e)) {
      e.preventDefault();
      go(1);
    } else if (matches(INPUT_KEYS.prev, e) || matches(INPUT_KEYS.prevLine, e)) {
      e.preventDefault();
      go(-1);
    }
    e.stopPropagation();
  });
  prev.addEventListener("click", () => go(-1));
  next.addEventListener("click", () => go(1));
  back.addEventListener("click", async () => {
    if (!origin) return;
    const location = origin,
      navigation = advanceNavigation(),
      task = (navigationLoad = new AbortController()),
      focusOwner = document.activeElement,
      returning = { location, task };
    returningOrigin = returning;
    cancelSearchFocus();
    const valid = () => !task.signal.aborted && navigation === navigationRevision && origin === location;
    for (const type of [
      "wheel",
      "touchstart",
      "pointerdown",
      "keydown",
      "pagehide",
      "compiler:patch-committed",
    ])
      addEventListener(
        type,
        () => {
          if (navigationLoad === task) advanceNavigation();
        },
        { capture: true, passive: true, signal: task.signal },
      );
    try {
      const target = await restoreReaderLocation(location, task.signal);
      if (!valid()) return;
      const restoreFocus =
        document.activeElement === focusOwner ||
        (focusOwner && !focusOwner.isConnected && document.activeElement === document.body);
      resetOrigin();
      if (location.source) {
        window.dispatchEvent(
          new CustomEvent("airi:open-source", {
            detail: { binding: location.source.binding, workspaceViewState: location.source.viewState },
          }),
        );
      } else if (target && restoreFocus && document.hasFocus() && activeReadingSurface() === "document") {
        if (!target.hasAttribute("tabindex") && target.tabIndex < 0) target.tabIndex = -1;
        target.focus({ preventScroll: true });
      }
    } catch (error) {
      if (valid() && (error as Error)?.name !== "AbortError") {
        count.textContent = `返回原读点失败：${error instanceof Error ? error.message : String(error)}`;
        console.error("[page search return]", error);
      }
    } finally {
      task.abort();
      if (navigationLoad === task) navigationLoad = undefined;
      if (returningOrigin === returning) {
        returningOrigin = undefined;
        if (refreshAfterNavigation) corpusChanged();
      }
    }
  });
  // CSS keeps the focused editor present through the breakpoint. Transfer
  // its open state to the visible launcher so it can still close the row.
  toolbar?.addEventListener("airi:search-layout", () => {
    if (separateToolbar() && box.contains(document.activeElement)) box.classList.add("mobile-open");
    else if (!separateToolbar()) box.classList.remove("mobile-open");
    syncState();
  });
  mobileLauncher?.addEventListener("click", () => {
    if (mobileLauncher.getAttribute("aria-expanded") === "true") collapseToolbar();
    else {
      toolbarCollapsed = false;
      box.classList.add("mobile-open");
      syncState();
      input.focus({ preventScroll: true });
    }
  });
  const openPageSearch = () => {
    showToolbar();
    toolbarCollapsed = false;
    resultsSuppressed = false;
    pinned = true;
    syncState();
    const selection = getSelection()?.toString().trim();
    if (selection) {
      input.value = selection.slice(0, 256);
      queuedStep = 1;
      changed();
    }
    if (resultView?.isOpen()) resultView.focus();
    else {
      input.focus({ preventScroll: true });
      input.select();
    }
  };
  registerPageSearch(openPageSearch);
  window.__airiPageSearchWorkspace = {
    snapshot: () => {
      const selected = selectedNow();
      return {
        query: input.value,
        options: { ...options },
        pinned,
        resultsSuppressed,
        toolbarCollapsed,
        selection: selected ? searchLocator(selected) : undefined,
        origin,
      };
    },
    restore(value: unknown) {
      if (!value || typeof value !== "object" || !("query" in value) || typeof value.query !== "string")
        return;
      const saved = value as Partial<SearchWorkspace>;
      input.value = value.query.slice(0, 256);
      if (presentation.searchOptions)
        for (const key of ["caseSensitive", "wholeWord", "approximate", "includeFolded"] as const)
          options[key] = saved.options?.[key] === true;
      pinned = saved.pinned === true;
      resultsSuppressed = saved.resultsSuppressed === true;
      toolbarCollapsed = saved.toolbarCollapsed === true;
      syncOptions?.();
      folded?.setAttribute("aria-pressed", String(options.includeFolded));
      syncState();
      linked = false;
      repairOwner = null;
      queuedStep = 0;
      retained = saved.selection ? { ...saved.selection, navigate: false } : null;
      origin = saved.origin ?? null;
      back.classList.toggle("show", origin !== null);
      void search();
    },
  };
  refreshResults();
  syncState();
  if (linked) {
    input.value = params.get("find")!.slice(0, 256);
    syncState();
    void search();
  } else {
    const warm = async () => {
      if (input.value) return;
      const own = revision;
      // 用户开始输入前准备索引。读不到种子时保留第一次查询的重试路径。
      try {
        await corpus.prepareSource();
      } catch {
        /* 取不回来：这次预热作废，等读者真按下搜索时按 pendingSource() 重试。 */
      }
      if (own !== revision || input.value || corpus.pendingSource()) return;
      await corpus.refresh();
      if (own !== revision || input.value) return;
      service.query(
        {
          op: "page",
          query: "",
          options: corpus.engineOptions(options),
          ownerStates: corpus.ownerStates(),
          ...(corpus.source()
            ? { source: corpus.source(), updates: corpus.updates() }
            : { segments: corpus.payload() }),
        },
        (result) => {
          if (own === revision && !result.error) needsPayload = false;
        },
      );
    };
    // Opening a fresh chapter does not query its corpus. Favor the initial
    // reading window through the transfer and worker work of a cold index.
    input.addEventListener(
      "focus",
      () => {
        // Focus is explicit search intent. Prepare the Worker corpus too, so
        // thinking/typing time can cover decoding and normalization on giant
        // pages; the revision guard in warm() yields to any newer input.
        void warm().catch(() => {});
      },
      { once: true },
    );
  }
  addEventListener(
    "pagehide",
    (event) => {
      if (event.persisted) return;
      clearTimeout(collapseTimer);
      for (const type of ["pointerdown", "click", "dblclick"] as const)
        document.removeEventListener(type, consumeCollapseTail, { capture: true });
      removeEventListener("pointerup", releaseToolbar);
      removeEventListener("pointercancel", releaseToolbar);
      removeEventListener("blur", releaseToolbar);
      statusObserver.disconnect();
      resultView?.dispose();
      inputQueued = false;
      advanceNavigation();
      service.dispose();
      highlights.dispose();
      corpus.dispose();
      cancelSearchFocus();
    },
    {},
  );
}
