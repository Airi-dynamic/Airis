import {
  resultKind,
  resultNumber,
  resultTreeHeading,
  resultTreeRail,
  resultPreview,
  resultLocation,
} from "./result-presentation";
import { searchControlIcon } from "../ui/control-icon";
import type { Segment } from "../engine/types";
import type { SearchMatches, SearchMatchBlock } from "../engine/matches";
import type { PageMatchPreview } from "./page-result-store";
import type { LogicalRangeRef } from "../../logical/logical-range";
import { readerNavigation } from "../../reader/reader-sidebar";
import { setRightResultSurface } from "../../reader/right-result-surface";
import { ResultHeights } from "./result-heights";
import { logicalOutlineDirectoryFromPage } from "../../logical/body/logical-outline";
import type { Section } from "../../reader/outline/reader-outline-navigation";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

/** A bounded projection of individual occurrences, sharing the page's locators. */
export function createPageResults(
  input: HTMLInputElement,
  count: HTMLElement,
  actions: {
    select(index: number): void;
    end(offset: number): void;
    close(): void;
    clear(): void;
    step(delta: number): void;
    retry(): void;
    leave(): void;
    filter(kinds: string[]): void;
  },
) {
  const pane = document.getElementById("pane-right");
  if (!pane) return null;
  const paneLabel = pane.getAttribute("aria-label");
  const panel = document.createElement("section");
  panel.className = "page-search-panel";
  panel.id = "page-search-panel";
  panel.setAttribute("aria-label", "当前文档搜索结果");
  panel.hidden = true;
  const editor = document.createElement("input");
  editor.type = "search";
  editor.className = "page-results-query";
  editor.placeholder = "搜索当前文档…";
  editor.setAttribute("aria-label", "搜索当前文档");
  editor.maxLength = 256;
  editor.autocomplete = "off";
  editor.spellcheck = false;
  for (const name of ["compositionstart", "compositionend", "input"]) {
    editor.addEventListener(name, (event) => {
      input.value = editor.value;
      input.dispatchEvent(
        name === "input"
          ? new InputEvent(name, { bubbles: true, isComposing: (event as InputEvent).isComposing })
          : new CompositionEvent(name, { bubbles: true, data: (event as CompositionEvent).data }),
      );
    });
  }
  const editorShell = document.createElement("label");
  editorShell.className = "page-search-query-shell";
  const icon = document.querySelector(".pane-search-icon")?.cloneNode(true);
  if (icon) editorShell.append(icon);
  editorShell.append(editor);
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "search-clear";
  clear.setAttribute("aria-label", "清空本章搜索");
  clear.title = "清空搜索";
  clear.append(searchControlIcon("close"));
  clear.onclick = actions.clear;
  editorShell.append(clear);
  const options = document.createElement("div");
  options.className = "search-options page-results-options";
  options.setAttribute("role", "group");
  options.setAttribute("aria-label", "页内搜索选项");
  const optionButtons: [HTMLButtonElement, HTMLButtonElement][] = [];
  queueMicrotask(() => {
    for (const source of document.querySelectorAll<HTMLButtonElement>(
      "#page-search-options button,#search-folded",
    )) {
      const button = source.cloneNode(true) as HTMLButtonElement;
      button.removeAttribute("id");
      button.className = "";
      if (source.id === "search-folded") button.replaceChildren(searchControlIcon("includeFolded"), "含折叠");
      button.onclick = () => source.click();
      optionButtons.push([source, button]);
      options.append(button);
    }
  });
  const tools = document.createElement("div");
  tools.className = "page-results-tools";
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  const kinds = document.createElement("div");
  kinds.className = "search-options page-results-kinds";
  kinds.setAttribute("role", "group");
  kinds.setAttribute("aria-label", "筛选匹配的内容类型");
  const selectedKinds = new Set<string>();
  for (const kind of ["prose", "code", "dsl"]) {
    const button = document.createElement("button");
    button.type = "button";
    button.append(searchControlIcon(kind), resultKind(kind));
    button.title = `仅查看${kind === "dsl" ? "DSL 图表" : resultKind(kind)}，可多选；全部取消显示所有类型`;
    button.dataset.searchKind = kind;
    button.setAttribute("aria-pressed", "false");
    button.onclick = () => {
      if (selectedKinds.has(kind)) selectedKinds.delete(kind);
      else selectedKinds.add(kind);
      button.setAttribute("aria-pressed", String(selectedKinds.has(kind)));
      actions.filter([...selectedKinds]);
    };
    kinds.append(button);
  }
  tools.append(kinds, status);
  const results = document.createElement("div");
  results.className = "page-search-results";
  results.id = "page-search-results";
  results.dataset.readerSurface = "right";
  results.setAttribute("role", "tree");
  results.setAttribute("aria-label", "按正文顺序排列的匹配位置");
  results.tabIndex = 0;
  const spacer = document.createElement("div");
  spacer.className = "page-results-spacer";
  results.append(spacer);
  const message = document.createElement("p");
  message.className = "gs-empty";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "search-tool-button";
  retry.textContent = "重试搜索";
  retry.onclick = actions.retry;
  retry.hidden = true;
  panel.append(editorShell, options, tools, message, retry, results);
  pane.append(panel);
  let hits: SearchMatches | null = null,
    segmentFor: ((id: string) => Segment | undefined) | null = null,
    selected = -1,
    active = false,
    frame = 0,
    start = -1,
    end = -1,
    rowHeight = 112;
  let documentTitle = document.querySelector("#content-wrap h1")?.textContent?.trim();
  let directory = logicalOutlineDirectoryFromPage();
  let sections = directory ? new Map<string, Section>() : legacySections();
  let grouping: AbortController | undefined;
  let groupReady: Promise<void> = Promise.resolve();
  let drawing: AbortController | undefined;
  let latestDrawing: Promise<void> | undefined;
  let drawingRequest: { key: string; ready: Promise<void> } | undefined;
  let focusRevision = 0;
  let keyboardFocus:
    | {
        model: SearchMatches | null;
        revision: number;
        branch?: string;
        index?: number;
        endOffset?: number;
        followSelection?: true;
      }
    | undefined;
  const cancelKeyboardFocus = () => {
    focusRevision++;
    keyboardFocus = undefined;
  };
  const keyboardFocusValid = () =>
    active && keyboardFocus?.model === hits && keyboardFocus?.revision === focusRevision;
  const requestKeyboardFocus = (target: {
    branch?: string;
    index?: number;
    endOffset?: number;
    followSelection?: true;
  }) => {
    const request = ++focusRevision;
    keyboardFocus = { model: hits, revision: request, ...target };
    return request;
  };
  const restoreKeyboardFocus = () => {
    if (!keyboardFocusValid()) return false;
    const next = [...spacer.children].find(
      (node) =>
        node instanceof HTMLElement &&
        (keyboardFocus!.branch !== undefined
          ? node.dataset.resultBranch === keyboardFocus!.branch
          : node.dataset.pageMatch === String(keyboardFocus!.index)),
    ) as HTMLElement | undefined;
    next?.focus({ preventScroll: true });
    if (next && keyboardFocus) keyboardFocus.followSelection = undefined;
    return !!next;
  };
  // The key names a logical row before its page or directory has arrived.
  // Retain that intent across replacement draws; actual input relinquishes it.
  addEventListener("pointerdown", cancelKeyboardFocus, { capture: true });
  addEventListener("wheel", cancelKeyboardFocus, { passive: true, capture: true });
  const relinquishKeyboardFocus = (event: KeyboardEvent) => {
    if (event.key === "Tab" || !(event.target instanceof Node && panel.contains(event.target)))
      cancelKeyboardFocus();
  };
  addEventListener("keydown", relinquishKeyboardFocus, { capture: true });
  panel.addEventListener("focusin", (event) => {
    if (event.target === editor || event.target === clear) cancelKeyboardFocus();
  });
  function legacySections() {
    return new Map((readerNavigation().sections ?? []).map((section) => [section.id, section]));
  }
  const replaced = () => {
    grouping?.abort();
    documentTitle = document.querySelector("#content-wrap h1")?.textContent?.trim();
    directory = logicalOutlineDirectoryFromPage();
    sections = directory ? new Map<string, Section>() : legacySections();
  };
  addEventListener("compiler:patch-committed", replaced);
  type Branch = {
    key: string;
    title: string;
    titleSource?: LogicalRangeRef;
    depth: number;
    parent?: Branch;
    children: (Branch | Run)[];
    total: number;
    first: number;
    last: number;
  };
  type Run = { start: number; count: number; parent: Branch; top: number };
  type Entry = { top: number; height: number; branch?: Branch; run?: Run };
  type Row = { top: number; height: number; depth: number; branch?: Branch; index?: number };
  let roots: Branch[] = [],
    runs: Run[] = [],
    entries: Entry[] = [],
    totalHeight = 0;
  const collapsed = new Set<string>();
  let heights = new ResultHeights(0, rowHeight);
  const branchHeights = new Map<string, number>();
  const branchEntries = new Map<Branch, Entry>();
  let branchByKey = new Map<string, Branch>();
  const visibleRuns = new Set<Run>();
  const branchKey = (branch: Branch) => `${branch.key}:${collapsed.has(branch.key)}`;
  let groupedQuery = "";
  let sourceGeneration = 0;
  const layout = () => {
    entries = [];
    branchEntries.clear();
    visibleRuns.clear();
    totalHeight = 0;
    const visit = (branch: Branch) => {
      const height = branchHeights.get(branchKey(branch)) ?? (branch.first === branch.last ? 56 : 64);
      const entry = { top: totalHeight, height, branch };
      entries.push(entry);
      branchEntries.set(branch, entry);
      totalHeight += height;
      if (collapsed.has(branch.key)) return;
      for (const child of branch.children) {
        if ("children" in child) visit(child);
        else {
          child.top = totalHeight;
          visibleRuns.add(child);
          const height = heights.between(child.start, child.start + child.count);
          entries.push({ top: totalHeight, height, run: child });
          totalHeight += height;
        }
      }
    };
    roots.forEach(visit);
    spacer.style.height = totalHeight + "px";
    start = end = -1;
  };
  const group = async (signal: AbortSignal) => {
    if (groupedQuery !== input.value) collapsed.clear();
    groupedQuery = input.value;
    const nextRoots: Branch[] = [],
      nextRuns: Run[] = [],
      branches = new Map<string, Branch>();
    const model = hits,
      outline = directory,
      sectionSnapshot = sections,
      budget = createReaderTaskBudget(signal);
    type GroupSection = Pick<Section, "id" | "parent" | "depth"> & {
      title: string | LogicalRangeRef;
      part?: string;
    };
    let batchSections = new Map<string, GroupSection>();
    const ensure = (key: string, segment?: Pick<Segment, "title" | "d">): Branch => {
      const old = branches.get(key);
      if (old) return old;
      const section = batchSections.get(key) ?? (outline ? undefined : sectionSnapshot.get(key));
      const parent = section?.parent ? ensure(section.parent) : undefined;
      const title = section?.title ?? segment?.title ?? "文档开头",
        branch: Branch = {
          key,
          title: typeof title === "string" ? title : (segment?.title ?? ""),
          ...(typeof title === "string" ? {} : { titleSource: title }),
          depth: Math.min(5, section?.depth ?? segment?.d ?? 1),
          parent,
          children: [],
          total: 0,
          first: Infinity,
          last: 0,
        };
      branches.set(key, branch);
      if (parent) parent.children.push(branch);
      else nextRoots.push(branch);
      return branch;
    };
    let batch: SearchMatchBlock[] = [];
    const consume = async () => {
      batchSections = new Map<string, GroupSection>();
      for (const block of batch) {
        const segment = block.hit.segment ?? segmentFor?.(block.hit.id),
          path = segment?.sectionPath;
        // The page compiler already bound this complete authored hierarchy.
        // Old or live-only projections keep the native outline lookup below.
        if (path && path.at(-1)?.id === segment?.slug)
          for (const section of path) batchSections.set(section.id, section);
      }
      if (outline) {
        let pending = new Set<string>();
        for (const block of batch) {
          const segment = block.hit.segment ?? segmentFor?.(block.hit.id),
            id = segment?.slug;
          if (id && !branches.has(id) && !batchSections.has(id)) pending.add(id);
        }
        while (pending.size) {
          signal.throwIfAborted();
          const rows = await outline.recordMany(pending, signal);
          pending = new Set<string>();
          for (const [id, section] of rows) {
            pending.delete(id);
            batchSections.set(id, section);
            if (section.parent && !branches.has(section.parent) && !batchSections.has(section.parent))
              pending.add(section.parent);
          }
        }
      }
      for (const block of batch) {
        const pending = budget();
        if (pending) await pending;
        const segment = block.hit.segment ?? segmentFor?.(block.hit.id);
        const parent = ensure(segment?.slug || "opening", segment);
        const previous = parent.children.at(-1);
        if (previous && "start" in previous && previous.start + previous.count === block.start)
          previous.count += block.count;
        else {
          const run: Run = { start: block.start, count: block.count, parent, top: 0 };
          parent.children.push(run);
          nextRuns.push(run);
        }
        for (let branch: Branch | undefined = parent; branch; branch = branch.parent) {
          branch.total += block.count;
          branch.first = Math.min(branch.first, block.start + 1);
          branch.last = Math.max(branch.last, block.start + block.count);
        }
      }
      batch = [];
      batchSections.clear();
    };
    for await (const block of model?.blocks(signal) ?? []) {
      batch.push(block);
      if (batch.length >= 64) await consume();
    }
    if (batch.length) await consume();
    signal.throwIfAborted();
    roots = nextRoots;
    runs = nextRuns;
    branchByKey = branches;
    layout();
  };
  const rowAt = (entry: Entry, index = entry.run?.start): Row => {
    if (entry.branch) return { ...entry, depth: entry.branch.depth };
    const run = entry.run!;
    return {
      top: entry.top + heights.between(run.start, index!),
      height: heights.height(index!),
      depth: Math.min(6, run.parent.depth + 1),
      index,
    };
  };
  const locateRow = (top: number): { entry: number; row: Row } | undefined => {
    if (top < 0 || top >= totalHeight) return;
    let lo = 0,
      hi = entries.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (entries[mid].top <= top) lo = mid;
      else hi = mid - 1;
    }
    const entry = entries[lo];
    if (!entry) return;
    return {
      entry: lo,
      row: rowAt(
        entry,
        entry.run &&
          heights.indexAt(
            heights.prefix(entry.run.start) + top - entry.top,
            entry.run.start,
            entry.run.start + entry.run.count,
          ),
      ),
    };
  };
  const atTop = (top: number): Row | undefined => locateRow(top)?.row;
  const row = (index: number, match?: PageMatchPreview) => {
    const {
      hit,
      offsets: [at, until],
    } = match ?? hits!.at(index);
    const segment: Partial<Segment> | undefined = hit.segment ?? segmentFor?.(hit.id),
      excerpt = match?.excerpt;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "page-result";
    button.dataset.pageMatch = String(index);
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(index === selected));
    button.setAttribute("aria-posinset", String(index + 1));
    button.setAttribute("aria-setsize", String(hits!.length));
    if (index === selected) button.setAttribute("aria-current", "true");
    button.setAttribute("role", "treeitem");
    const body = document.createElement("span");
    body.className = "search-result-body";
    const snippet = document.createElement("span");
    snippet.className = "page-result-snippet";
    const text = excerpt?.text ?? segment?.txt ?? "",
      origin = excerpt?.from ?? 0,
      localAt = at - origin,
      localUntil = until - origin,
      from = Math.max(0, localAt - 80),
      to = Math.min(text.length, localUntil + 180);
    const mark = document.createElement("mark");
    mark.textContent = text.slice(localAt, localUntil);
    snippet.append(
      origin + from ? "…" : "",
      text.slice(from, localAt),
      mark,
      text.slice(localUntil, to),
      origin + to < (excerpt?.length ?? text.length) ? "…" : "",
    );
    const facts = resultLocation(
      segment?.kind,
      segment?.source,
      segment?.o ? document.getElementById(segment.o) : null,
    );
    body.append(snippet, facts);
    button.append(resultNumber(index, "page-result-number"), body);
    resultPreview(button, {
      title: branchByKey.get(segment?.slug || "opening")?.title ?? segment?.title ?? "文档开头",
      depth: segment?.d ?? 1,
      document: documentTitle,
      ancestors: segment?.crumb,
      text,
      at: localAt,
      until: localUntil,
      kind: segment?.kind,
      source: segment?.source,
      ordinal: () => index + 1,
      section: segment?.slug ?? "",
    });
    return button;
  };
  const announce = () => dispatchEvent(new Event("airi:right-results-layout"));
  const drawRow = (spec: Row, match?: PageMatchPreview) => {
    const branch = spec.branch;
    const element = branch
      ? resultTreeHeading(
          branch.title,
          branch.depth,
          collapsed.has(branch.key),
          branch.total,
          [branch.first, branch.last],
          { section: branch.key },
        )
      : row(spec.index!, match);
    if (branch) {
      element.dataset.resultBranch = branch.key;
      element.setAttribute("role", "treeitem");
    }
    element.setAttribute("aria-level", String(spec.depth));
    element.dataset.treeTop = String(spec.top);
    resultTreeRail(element, spec.depth, spec.height, atTop(spec.top - 1), atTop(spec.top + spec.height));
    return element;
  };
  const range = (from: number, to: number) => {
    const source = hits,
      outline = directory,
      generation = sourceGeneration;
    const rows = [];
    const first = locateRow(Math.max(0, from));
    let ordinal = first?.entry ?? entries.length,
      spec = first?.row;
    while (spec && spec.top < to) {
      const saved = spec;
      rows.push({
        key: spec.branch ? `section:${spec.branch.key}` : `hit:${spec.index}`,
        top: spec.top,
        height: spec.height,
        render: () => drawRow(saved),
        ...(spec.branch?.titleSource || (!spec.branch && source?.paged)
          ? {
              prepare: async (signal: AbortSignal) => {
                let match: PageMatchPreview | undefined;
                if (saved.branch) {
                  const reference = saved.branch.titleSource;
                  if (reference) {
                    const title = await outline!.text(reference, signal);
                    signal.throwIfAborted();
                    if (generation !== sourceGeneration)
                      throw new DOMException("搜索结果已替换", "AbortError");
                    saved.branch.title = title;
                    saved.branch.titleSource = undefined;
                  }
                } else match = await source!.preview(saved.index!, signal);
                signal.throwIfAborted();
                if (generation !== sourceGeneration) throw new DOMException("搜索结果已替换", "AbortError");
                return drawRow(saved, match);
              },
            }
          : {}),
      });
      // Pixel sums need not round to the same boundary as Fenwick prefixes.
      // Only the first row needs a pixel lookup; subsequent rows follow their
      // occurrence/entry identities, including the end of a visible run.
      const run = entries[ordinal].run;
      if (run && spec.index! + 1 < run.start + run.count) spec = rowAt(entries[ordinal], spec.index! + 1);
      else {
        const entry = entries[++ordinal];
        spec = entry ? rowAt(entry) : undefined;
      }
    }
    return rows;
  };
  const runFor = (index: number) => {
    let lo = 0,
      hi = runs.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (runs[mid].start <= index) lo = mid;
      else hi = mid - 1;
    }
    const run = runs[lo];
    return run && index >= run.start && index < run.start + run.count ? run : undefined;
  };
  const surface = () => {
    const generation = sourceGeneration;
    return {
      element: results,
      range,
      count: () => entries.reduce((sum, entry) => sum + (entry.run?.count ?? 1), 0),
      layoutRows: () =>
        entries.map((entry) => ({
          key: entry.branch ? `section:${entry.branch.key}` : `run:${entry.run!.start}`,
          top: entry.top,
          height: entry.height,
          kind: entry.branch ? ("section" as const) : ("content" as const),
        })),
      position: (value: string | number) => {
        if (generation !== sourceGeneration) return;
        const key = String(value);
        if (key.startsWith("section:")) {
          const branch = branchByKey.get(key.slice(8));
          return branch ? branchEntries.get(branch) : undefined;
        }
        if (key.startsWith("hit:")) {
          const index = Number(key.slice(4)),
            run = runFor(index);
          if (run && visibleRuns.has(run))
            return {
              top: run.top + heights.between(run.start, index),
              height: heights.height(index),
            };
        }
      },
      refresh: (value: string | number, element: HTMLElement) => {
        if (generation !== sourceGeneration) return;
        const key = String(value);
        let spec: Row | undefined;
        if (key.startsWith("section:")) {
          const branch = branchByKey.get(key.slice(8)),
            entry = branch && branchEntries.get(branch);
          if (branch && entry) spec = { ...entry, depth: branch.depth };
        } else if (key.startsWith("hit:")) {
          const index = Number(key.slice(4)),
            run = runFor(index);
          if (run && visibleRuns.has(run))
            spec = {
              top: run.top + heights.between(run.start, index),
              height: heights.height(index),
              index,
              depth: Math.min(6, run.parent.depth + 1),
            };
        }
        if (!spec) return;
        const previous = atTop(spec.top - 1),
          next = atTop(spec.top + spec.height);
        const stamp = [
          spec.top,
          spec.height,
          previous?.depth,
          previous?.height,
          next?.depth,
          next?.height,
        ].join("/");
        if (element.dataset.resultRailLayout === stamp) return;
        element.dataset.resultRailLayout = stamp;
        element.dataset.treeTop = String(spec.top);
        element.querySelector(":scope > .search-tree-rail")?.remove();
        resultTreeRail(element, spec.depth, spec.height, previous, next);
      },
      measure: (rows: { key: string | number; height: number }[]) => {
        if (generation !== sourceGeneration) return false;
        const anchor = atTop(results.scrollTop),
          offset = anchor ? results.scrollTop - anchor.top : 0;
        let changed = false;
        for (const row of rows) {
          if (!Number.isFinite(row.height) || row.height <= 0) continue;
          const key = String(row.key);
          if (key.startsWith("hit:")) {
            const index = Number(key.slice(4));
            if (index >= 0 && index < heights.size) changed = heights.set(index, row.height) || changed;
          } else if (key.startsWith("section:")) {
            const branch = branchByKey.get(key.slice(8)),
              entry = branch && branchEntries.get(branch);
            if (branch && entry && Math.abs(row.height - entry.height) >= 1 / 64) {
              branchHeights.set(branchKey(branch), row.height);
              changed = true;
            }
          }
        }
        if (!changed) return false;
        layout();
        if (anchor) {
          const placed = position(anchor);
          results.scrollTop = placed.top + Math.min(offset, Math.max(0, placed.height - 1));
        }
        render();
        announce();
        return true;
      },
    };
  };
  const position = (spec: Row) => {
    if (spec.branch) return branchEntries.get(spec.branch)!;
    const run = runFor(spec.index!)!;
    return { top: run.top + heights.between(run.start, spec.index!), height: heights.height(spec.index!) };
  };
  const renderPrepared = async () => {
    if (!active || !hits?.length) return;
    drawing?.abort();
    const task = (drawing = new AbortController()),
      generation = sourceGeneration;
    const rows = range(
      Math.max(0, results.scrollTop - rowHeight * 4),
      Math.min(totalHeight, results.scrollTop + results.clientHeight + rowHeight * 4),
    );
    const first = rows[0]?.top ?? 0,
      last = rows.at(-1)?.top ?? 0;
    if (first === start && last === end) {
      restoreKeyboardFocus();
      return;
    }
    const focused = spacer.querySelector<HTMLElement>(":focus");
    const anchor = atTop(results.scrollTop),
      anchorOffset = anchor ? results.scrollTop - anchor.top : 0;
    const focusKey = focused?.dataset.resultBranch;
    const focusMatch = focused?.dataset.pageMatch;
    const fragment = document.createDocumentFragment();
    for (const spec of rows) {
      const item = spec.prepare ? await spec.prepare(task.signal) : spec.render();
      if (task.signal.aborted || generation !== sourceGeneration || !active) return;
      item.style.top = spec.top + "px";
      fragment.append(item);
    }
    start = first;
    end = last;
    const restorePreviousFocus = focused && document.activeElement === focused;
    spacer.replaceChildren(fragment);
    // Native wrapping decides each row's height. Keep the reading row in place
    // while replacing estimates above it, then share the same offsets with the map.
    const measured = [...spacer.children].map((element) => ({
      element: element as HTMLElement,
      spec: atTop(Number((element as HTMLElement).dataset.treeTop))!,
      height: element.getBoundingClientRect().height,
    }));
    let changed = false;
    for (const { spec, height } of measured) {
      if (spec.branch) {
        if (Math.abs(height - spec.height) >= 1 / 64) {
          branchHeights.set(branchKey(spec.branch), height);
          changed = true;
        }
      } else changed = heights.set(spec.index!, height) || changed;
    }
    if (changed) {
      layout();
      if (anchor) {
        const placed = position(anchor);
        results.scrollTop = placed.top + Math.min(anchorOffset, Math.max(0, placed.height - 1));
      }
    }
    for (const { element, spec } of measured) {
      const placed = position(spec);
      element.style.top = placed.top + "px";
      element.dataset.treeTop = String(placed.top);
      element.querySelector(":scope > .search-tree-rail")?.remove();
      resultTreeRail(
        element,
        spec.depth,
        placed.height,
        atTop(placed.top - 1),
        atTop(placed.top + placed.height),
      );
    }
    if (changed) {
      schedule();
      announce();
    }
    if (!restoreKeyboardFocus() && restorePreviousFocus) {
      const next = [...spacer.children].find(
        (node) =>
          node instanceof HTMLElement &&
          (focusKey !== undefined
            ? node.dataset.resultBranch === focusKey
            : node.dataset.pageMatch === focusMatch),
      ) as HTMLElement | undefined;
      next?.focus({ preventScroll: true });
    }
  };
  const render = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    const key = [sourceGeneration, results.scrollTop, results.clientHeight, totalHeight].join("/");
    if (drawingRequest?.key === key && !drawing?.signal.aborted) return drawingRequest.ready;
    const job = Promise.resolve()
      .then(renderPrepared)
      .catch((error) => {
        if (error?.name === "AbortError") return;
        message.hidden = false;
        message.textContent = `搜索结果读取失败：${error.message}`;
        retry.hidden = false;
      });
    latestDrawing = job;
    drawingRequest = { key, ready: job };
    void job.then(() => {
      if (drawingRequest?.ready === job) drawingRequest = undefined;
    });
    return job;
  };
  const focusReady = async (model: typeof hits, request: number) => {
    const valid = () => active && hits === model && focusRevision === request;
    while (valid()) {
      const pending = latestDrawing;
      await pending;
      if (!valid()) return false;
      // A scroll or native height correction can supersede the drawing that
      // keyboard navigation started. Follow that actual work, including its
      // queued refinement, rather than dropping focus after an aborted draw.
      if (frame) {
        void render();
        continue;
      }
      if (pending === latestDrawing) return true;
    }
    return false;
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(render);
  };
  results.addEventListener("scroll", schedule, { passive: true });
  let measuredWidth = 0;
  const resetMeasurements = () => {
    sourceGeneration++;
    const anchor = atTop(results.scrollTop),
      offset = anchor ? results.scrollTop - anchor.top : 0;
    heights = new ResultHeights(hits?.length ?? 0, rowHeight);
    branchHeights.clear();
    layout();
    if (anchor) results.scrollTop = position(anchor).top + offset;
  };
  const resized = new ResizeObserver(() => {
    const nextHeight = parseFloat(getComputedStyle(results).getPropertyValue("--page-result-height")) || 112;
    if (results.clientWidth && (measuredWidth !== results.clientWidth || nextHeight !== rowHeight)) {
      measuredWidth = results.clientWidth;
      rowHeight = nextHeight;
      resetMeasurements();
    }
    schedule();
    announce();
  });
  resized.observe(results);
  addEventListener("airi:typography-commit", () => {
    resetMeasurements();
    schedule();
    announce();
  });
  results.addEventListener("click", (event) => {
    const heading = (event.target as Element)?.closest<HTMLElement>("[data-result-branch]");
    if (heading) {
      sourceGeneration++;
      const key = heading.dataset.resultBranch!;
      if (collapsed.has(key)) collapsed.delete(key);
      else collapsed.add(key);
      layout();
      render();
      announce();
      return;
    }
    const button = (event.target as Element)?.closest<HTMLElement>("[data-page-match]");
    if (button) actions.select(Number(button.dataset.pageMatch));
  });
  results.addEventListener("keydown", async (event) => {
    const heading = (event.target as Element)?.closest<HTMLElement>("[data-result-branch]");
    if (!heading || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const current = atTop(Number(heading.dataset.treeTop));
    if (!current) return;
    const next = atTop(
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? totalHeight - 1
          : event.key === "ArrowUp"
            ? current.top - 1
            : current.top + current.height,
    );
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    if (next.top < results.scrollTop) results.scrollTop = next.top;
    else if (next.top + next.height > results.scrollTop + results.clientHeight)
      results.scrollTop = next.top + next.height - results.clientHeight;
    const model = hits;
    const focusRequest = requestKeyboardFocus(
      next.branch ? { branch: next.branch.key } : { index: next.index },
    );
    await render();
    if (!(await focusReady(model, focusRequest))) return;
    restoreKeyboardFocus();
  });
  panel.addEventListener("focusout", (event) => {
    const next = (event as FocusEvent).relatedTarget;
    if (
      keyboardFocus &&
      next instanceof Element &&
      next !== results &&
      !next.closest("[data-page-match],[data-result-branch]")
    ) {
      cancelKeyboardFocus();
    }
    if (next instanceof Element && (panel.contains(next) || next.closest("#search-box"))) return;
    actions.leave();
  });
  panel.addEventListener("keydown", async (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelKeyboardFocus();
      actions.close();
    } else if (event.key === "Enter" && keyboardFocusValid() && keyboardFocus?.index !== undefined) {
      // Enter may follow End before the asynchronous row can receive DOM focus.
      // Activate the requested occurrence, not the stale focused button.
      event.preventDefault();
      const { index, endOffset } = keyboardFocus;
      cancelKeyboardFocus();
      if (endOffset !== undefined) actions.end(endOffset);
      else actions.select(index);
    } else if (event.target === editor && event.key === "Enter") {
      event.preventDefault();
      actions.step(event.shiftKey ? -1 : 1);
    } else if (
      (event.target === results || (event.target as Element).closest("[data-page-match]")) &&
      (hits?.length ||
        event.key === "End" ||
        (keyboardFocusValid() && keyboardFocus?.endOffset !== undefined))
    ) {
      const at =
        keyboardFocusValid() && keyboardFocus?.index !== undefined
          ? keyboardFocus.index
          : Number((event.target as HTMLElement).dataset.pageMatch ?? (selected < 0 ? 0 : selected));
      const length = hits?.length ?? 0;
      let endOffset = keyboardFocusValid() ? keyboardFocus?.endOffset : undefined;
      if (event.key === "End") endOffset = 0;
      else if (event.key === "Home") endOffset = undefined;
      else if (endOffset !== undefined && ["ArrowUp", "ArrowDown"].includes(event.key))
        endOffset = Math.min(0, endOffset + (event.key === "ArrowUp" ? -1 : 1));
      const index =
        event.key === "ArrowDown"
          ? endOffset === undefined
            ? Math.min(length - 1, at + 1)
            : Math.max(0, length - 1 + endOffset)
          : event.key === "ArrowUp"
            ? endOffset === undefined
              ? Math.max(0, at - 1)
              : Math.max(0, length - 1 + endOffset)
            : event.key === "Home"
              ? 0
              : event.key === "End"
                ? Math.max(0, length - 1)
                : -1;
      if (index >= 0) {
        event.preventDefault();
        const model = hits,
          focusRequest = requestKeyboardFocus({ index, endOffset }),
          drawn = reveal(index);
        await drawn;
        if (!(await focusReady(model, focusRequest))) return;
        restoreKeyboardFocus();
      }
    }
  });
  async function reveal(index: number) {
    const model = hits,
      ready = groupReady;
    try {
      await ready;
    } catch {
      return;
    }
    if (model !== hits || ready !== groupReady || !active) return;
    const run = runFor(index);
    if (!run) return;
    let changed = false;
    for (let branch: Branch | undefined = run.parent; branch; branch = branch.parent)
      changed = collapsed.delete(branch.key) || changed;
    if (changed) {
      sourceGeneration++;
      layout();
    }
    const top = run.top + heights.between(run.start, index),
      height = heights.height(index);
    if (top < results.scrollTop) results.scrollTop = top;
    else if (top + height > results.scrollTop + results.clientHeight)
      results.scrollTop = top + height - results.clientHeight;
    return render();
  }
  return {
    async presented(model: SearchMatches, signal: AbortSignal): Promise<boolean> {
      const valid = () => !signal.aborted && active && hits === model;
      const visible = () => {
        const bounds = panel.getBoundingClientRect();
        return (
          bounds.width > 0 &&
          bounds.height > 0 &&
          panel.checkVisibility({
            opacityProperty: true,
            visibilityProperty: true,
            contentVisibilityAuto: true,
          })
        );
      };
      if (!valid() || !visible()) return false;
      await groupReady;
      while (valid()) {
        const drawn = latestDrawing;
        await drawn;
        if (!valid()) return false;
        if (!retry.hidden) throw Error(message.textContent || "搜索结果读取失败");
        // As with search focus, allow the committed DOM a presentation task.
        // Follow existing draws/refinements without scheduling or delaying them.
        await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
        if (!valid()) return false;
        if (drawn === latestDrawing && !frame) return visible();
      }
      return false;
    },
    prepareQuery(preserveSelection: boolean) {
      if (!preserveSelection) {
        cancelKeyboardFocus();
        return;
      }
      const focused = spacer.querySelector<HTMLElement>("[data-page-match]:focus");
      if (
        focused?.dataset.pageMatch === String(selected) &&
        !(keyboardFocusValid() && keyboardFocus?.endOffset !== undefined)
      )
        requestKeyboardFocus({ followSelection: true });
    },
    open(value: boolean, reading = false) {
      if (active === value) return;
      sourceGeneration++;
      active = value;
      if (!value) {
        drawing?.abort();
        cancelKeyboardFocus();
      }
      panel.hidden = !value;
      pane.toggleAttribute("data-page-search", value);
      if (value) pane.setAttribute("aria-label", "当前文档搜索结果");
      else if (paneLabel) pane.setAttribute("aria-label", paneLabel);
      else pane.removeAttribute("aria-label");
      // Preserve both visibility and interactivity of the suspended workspace.
      for (const child of pane.children)
        if (child instanceof HTMLElement && child !== panel) {
          if (value) {
            child.dataset.pageSearchInert = child.inert ? "1" : "0";
            child.inert = true;
          } else {
            child.inert = child.dataset.pageSearchInert === "1";
            delete child.dataset.pageSearchInert;
          }
        }
      if (value) setRightResultSurface(surface);
      else setRightResultSurface(null);
      dispatchEvent(new CustomEvent("airi:page-search-mode", { detail: { active: value, reading } }));
      if (value) {
        start = end = -1;
        schedule();
      }
    },
    sync() {
      if (editor.value !== input.value) editor.value = input.value;
      clear.hidden = !input.value;
      status.textContent = count.textContent;
      status.hidden = !message.hidden;
      for (const [source, button] of optionButtons)
        button.setAttribute("aria-pressed", source.getAttribute("aria-pressed") ?? "false");
    },
    update(
      value: SearchMatches | null,
      lookup: (id: string) => Segment | undefined,
      state: string,
      findInCollection?: () => void,
    ) {
      grouping?.abort();
      drawing?.abort();
      // An early verified prefix is replaced by the complete query model.
      // End names that query's tail, rather than the last prefix row's index.
      // A same-query reading refresh follows the selected occurrence once the
      // page restores its stable locator; a new query relinquishes that intent.
      const endOffset = value && keyboardFocusValid() ? keyboardFocus?.endOffset : undefined;
      const focused = spacer.querySelector<HTMLElement>("[data-page-match]:focus");
      const followSelection =
        (keyboardFocusValid() && keyboardFocus?.followSelection) ||
        (value && focused?.dataset.pageMatch === String(selected));
      cancelKeyboardFocus();
      const controller = new AbortController();
      grouping = controller;
      sourceGeneration++;
      hits = value;
      keyboardFocus = undefined;
      if (endOffset !== undefined)
        requestKeyboardFocus({ index: Math.max(0, (hits?.length ?? 0) - 1 + endOffset), endOffset });
      else if (followSelection) requestKeyboardFocus({ followSelection: true });
      heights = new ResultHeights(hits?.length ?? 0, rowHeight);
      segmentFor = lookup;
      selected = -1;
      start = end = -1;
      results.scrollTop = 0;
      spacer.replaceChildren();
      roots = [];
      runs = [];
      branchByKey.clear();
      layout();
      results.hidden = false;
      message.hidden = !!hits?.length || !state;
      message.textContent = state;
      if (!message.hidden && findInCollection) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "search-tool-button";
        button.textContent = "在本集合查找";
        button.onclick = findInCollection;
        message.append(" ", button);
      }
      retry.hidden = true;
      if (!hits?.length) {
        groupReady = Promise.resolve();
        results.removeAttribute("aria-busy");
        announce();
        return;
      }
      results.setAttribute("aria-busy", "true");
      const ready = (groupReady = (async () => {
        await group(controller.signal);
      })());
      void ready
        .then(() => {
          if (controller.signal.aborted || ready !== groupReady) return;
          results.removeAttribute("aria-busy");
          if (keyboardFocusValid() && keyboardFocus?.endOffset !== undefined) {
            const model = hits,
              request = focusRevision;
            void reveal(keyboardFocus.index!).then(async () => {
              if (await focusReady(model, request)) restoreKeyboardFocus();
            });
          } else if (selected >= 0) void reveal(selected);
          else render();
          announce();
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          results.removeAttribute("aria-busy");
          message.hidden = false;
          message.textContent = `搜索目录读取失败：${error.message}`;
          retry.hidden = false;
        });
    },
    error(text: string) {
      message.hidden = false;
      message.textContent = text;
      retry.hidden = false;
      status.hidden = true;
    },
    select(index: number) {
      selected = index;
      for (const button of spacer.querySelectorAll<HTMLElement>("[data-page-match]")) {
        button.setAttribute("aria-selected", String(Number(button.dataset.pageMatch) === index));
        if (Number(button.dataset.pageMatch) === index) button.setAttribute("aria-current", "true");
        else button.removeAttribute("aria-current");
      }
      if (keyboardFocusValid() && keyboardFocus?.followSelection) {
        const model = hits,
          request = requestKeyboardFocus({ index, followSelection: true });
        void reveal(index).then(async () => {
          if (await focusReady(model, request)) restoreKeyboardFocus();
        });
      } else if (active) reveal(index);
      announce();
    },
    isOpen: () => active,
    focus() {
      editor.focus({ preventScroll: true });
      editor.select();
    },
    dispose() {
      grouping?.abort();
      drawing?.abort();
      removeEventListener("compiler:patch-committed", replaced);
      removeEventListener("pointerdown", cancelKeyboardFocus, { capture: true });
      removeEventListener("wheel", cancelKeyboardFocus, { capture: true });
      removeEventListener("keydown", relinquishKeyboardFocus, { capture: true });
      resized.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}
