import {
  materializeReadingTarget,
  navigateToReadingTarget,
  setReadingDisclosure,
} from "../../reading/windows/section-folds";
import { readerGeometry, notifyReaderLayout } from "../../reading/layout/reader-geometry";
import { notifySidebarLayout } from "../reader-surface";
import {
  contextOutlineLayout,
  registerContextOutlineSurface,
  setContextOutlineLayout,
} from "./context-outline-layout";
import { bindPointerGesture } from "../../overlay/pointer-gesture";
import { captureReadingAnchor, changeReadingPresentation } from "../../reading/reading-anchor";
import { DEFAULTS } from "../preferences/defaults";
import { outlineNumber, outlineNumberColumns } from "../../../shared/reader/outline-number.mjs";
import { OutlineViewport } from "./reader-outline-navigation";
import { TocRecord } from "./toc-records";
import { outlineRowProps } from "../../../shared/reader/outline-row.mjs";
import { tokenizeSemanticCode } from "../../../shared/dsl/semantic-code.mjs";

type Entry = { id: string; title: string; key?: string; number?: string; children?: Entry[] };
export type ContextOutlineState = {
  narrowCollapsed?: boolean;
  scrollTop?: number;
  folds: Map<string, boolean>;
};

/** Domain adapter only. Rows, rail, fold junctions, active track, keyboard and
 * scrolling use the same frontend as the main document outline. */
export function createContextOutline(
  body: HTMLElement,
  stages: HTMLButtonElement[],
  state: ContextOutlineState,
) {
  const kind = body.closest(".ctx-context--section") ? "section" : "source";
  const layout = () => contextOutlineLayout(kind);
  const setLayout = (next: ReturnType<typeof contextOutlineLayout>) => setContextOutlineLayout(next, kind);
  const lifetime = new AbortController(),
    signal = lifetime.signal;
  const prose = () => body.querySelector<HTMLElement>(":scope > .ctx-prose");
  const panel = document.createElement("aside");
  panel.className = "ctx-outline";
  panel.dataset.searchIgnore = "";
  panel.setAttribute("aria-label", kind === "section" ? "章节背景目录" : "代码上下文目录");
  const nav = document.createElement("nav");
  nav.className = "reader-outline-surface ctx-outline-scroll";
  nav.id = `${body.id}-outline`;
  nav.dataset.nativeScroll = "";
  nav.dataset.readerSurface = "context";
  nav.setAttribute("aria-label", kind === "section" ? "章节背景内部导航" : "代码上下文内部导航");
  const list = document.createElement("ul");
  nav.append(list);
  const sash = document.createElement("button");
  sash.type = "button";
  sash.className = "ctx-outline-sash reader-sash";
  sash.dataset.sashAxis = "vertical";
  sash.setAttribute("role", "separator");
  sash.setAttribute("aria-orientation", "vertical");
  sash.setAttribute("aria-label", "调整上下文目录宽度；点击切换启用状态");
  sash.setAttribute("aria-controls", nav.id);
  sash.innerHTML = '<span class="reader-sash-grip" aria-hidden="true"></span>';
  panel.append(nav, sash);
  body.append(panel);
  const isNarrow = () => body.clientWidth <= 640;
  const isCollapsed = () => !layout().enabled || (isNarrow() && (state.narrowCollapsed ?? true));
  let entries: Entry[] = [];
  if (body.dataset.contextOutline) {
    try {
      entries = JSON.parse(body.dataset.contextOutline);
    } catch (error) {
      console.error("[context outline]", error);
    }
  }
  if (!entries.length)
    entries = stages.map((stage) => {
      const phase = document.getElementById(stage.dataset.contextStage!);
      return {
        id: stage.dataset.contextStage!,
        key: stage.dataset.contextPhase,
        title: stage.textContent!.replace(/^\d+\s+/u, "").trim(),
        children: [...(phase?.querySelectorAll<HTMLElement>(".ctx-card-summary") ?? [])].flatMap(
          (summary) => {
            const title = summary.querySelector<HTMLElement>("[role=heading]"),
              id = summary.parentElement?.id || summary.id;
            return title && id ? [{ id, title: title.textContent!.trim() }] : [];
          },
        ),
      };
    });
  const apply = (element: HTMLElement, props: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(props))
      if (value !== undefined) element.setAttribute(key === "className" ? "class" : key, String(value));
  };
  type Row = { entry: Entry; record: TocRecord; parent?: string };
  const rows: Row[] = [];
  const render = (entry: Entry, phase: string, depth: number, parent?: string) => {
    const frame = outlineRowProps(entry.id, depth, { parent, part: body.id });
    const item = document.createElement("li");
    apply(item, frame.item);
    item.dataset.contextPhase = phase;
    const fold = document.createElement("button");
    apply(fold, frame.fold);
    fold.setAttribute("aria-label", `展开或收起${entry.title}`);
    fold.setAttribute("aria-controls", entry.id);
    fold.innerHTML = '<i aria-hidden="true"></i>';
    const link = document.createElement("a");
    apply(link, frame.link);
    const number = document.createElement("span");
    number.className = "toc-section-number";
    number.style.color = "var(--ctx-tone)";
    if (parent) number.textContent = entry.number!;
    else {
      const icon = document.createElement("span");
      icon.className = "ctx-stage-icon";
      icon.setAttribute("aria-hidden", "true");
      number.append(icon);
    }
    const main = document.createElement("span");
    main.className = "toc-section-main";
    const topic = document.createElement("span");
    topic.className = "toc-section-topic";
    topic.style.color = "var(--ctx-tone)";
    for (const token of tokenizeSemanticCode(entry.title)) {
      const span = document.createElement("span");
      if (token.kind !== "plain") span.className = `code-sem code-sem-${token.kind}`;
      span.textContent = token.value;
      topic.append(span);
    }
    main.append(topic);
    link.append(number, main);
    item.append(fold, link);
    return item;
  };
  const indexEntry = (entry: Entry, phase: string, parent?: string, path: number[] = []) => {
    if (parent) entry.number ??= outlineNumber(path);
    const depth = path.length + 1;
    const record = TocRecord.fromLocal({ id: entry.id, depth, part: body.id }, entry.title, () =>
      render(entry, phase, depth, parent),
    );
    record.leaf = !entry.children?.length;
    rows.push({ entry, record, parent });
    entry.children?.forEach((child, index) => indexEntry(child, phase, entry.id, [...path, index + 1]));
  };
  entries.forEach((entry) => indexEntry(entry, entry.key!));
  body.style.setProperty("--ctx-number-columns", String(outlineNumberColumns(entries)));
  const byId = new Map(rows.map((row) => [row.entry.id, row]));
  const viewport = new OutlineViewport(
    nav,
    rows.map((row) => row.record),
  );
  registerContextOutlineSurface(nav, viewport.surface());
  const detailsFor = (id: string) => {
    const node = document.getElementById(id);
    const details = node instanceof HTMLDetailsElement ? node : node?.closest("details");
    return details && body.contains(details) ? details : null;
  };
  const report = (error: Error) => {
    if (error.name !== "AbortError") console.error("[context outline]", error);
  };
  nav.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const item = target?.closest<HTMLElement>(".nav-item");
      const row = byId.get(item?.dataset.sectionId ?? "");
      if (!row) return;
      if (target?.closest(".toc-section-toggle")) {
        event.preventDefault();
        event.stopPropagation();
        const details = detailsFor(row.entry.id),
          open = !(state.folds.get(row.entry.id) ?? true);
        const prepared = setReadingDisclosure(details ?? row.entry.id, open);
        const apply = (target: HTMLDetailsElement | null) => {
          if (!target) return;
          target.open = open;
          invalidate();
          update();
        };
        if (prepared)
          void prepared
            .then(() => {
              state.folds.set(row.entry.id, open);
              refresh = true;
              invalidate();
              update();
            })
            .catch(report);
        else if (details) apply(details);
        else
          void materializeReadingTarget(row.entry.id, signal)
            .then(() => apply(detailsFor(row.entry.id)))
            .catch(report);
      } else if (target?.closest("a")) {
        event.preventDefault();
        event.stopPropagation();
        void navigateToReadingTarget(row.entry.id, { focus: true }).catch(report);
      }
    },
    { signal },
  );
  const collapse = (collapsed = isCollapsed(), measured?: number) => {
    const opening = !collapsed && panel.hasAttribute("data-collapsed");
    const changed = nav.hidden !== collapsed;
    if (changed) nav.hidden = collapsed;
    panel.toggleAttribute("data-collapsed", collapsed);
    // A collapsed narrow overlay measured zero before revealing its actual width.
    const visibleWidth = opening ? undefined : measured;
    const width = collapsed ? 0 : (visibleWidth ?? Math.round(panel.getBoundingClientRect().width));
    for (const [key, value] of [
      ["aria-valuemin", "0"],
      ["aria-valuemax", "420"],
      ["aria-valuenow", String(width)],
      ["aria-valuetext", collapsed ? "目录已停用；点击启用" : `${width}px；点击停用，拖动调整宽度`],
    ])
      if (sash.getAttribute(key) !== value) sash.setAttribute(key, value);
    if (changed) notifySidebarLayout("context", { geometry: true });
  };
  const commitLayout = (enabled: boolean, width?: number) => {
    if (isNarrow()) {
      state.narrowCollapsed = !enabled;
      if ((enabled && !layout().enabled) || width)
        setLayout({ ...layout(), enabled: true, ...(width ? { width } : {}) });
      collapse();
      return;
    }
    if (!enabled && nav.contains(document.activeElement)) sash.focus({ preventScroll: true });
    const geometry = readerGeometry(),
      rect = (prose() ?? body).getBoundingClientRect();
    const wrap = document.getElementById("content-wrap") ?? body.closest<HTMLElement>(".content")!;
    const anchor = captureReadingAnchor(
      wrap,
      (rect.left + rect.right) / 2,
      Math.max(geometry.top + 24, Math.min(rect.bottom - 1, rect.top + 24)),
    );
    changeReadingPresentation(anchor, () => {
      setLayout({ ...layout(), enabled, ...(width ? { width } : {}) });
      notifyReaderLayout("context-outline-width");
    });
  };
  const ghost = document.createElement("div");
  ghost.className = "drag-ghost";
  const tip = document.createElement("span");
  tip.className = "dg-tip";
  ghost.append(tip);
  document.body.append(ghost);
  const cancelDrag = bindPointerGesture(sash, (start) => {
    start.preventDefault();
    const box = body.getBoundingClientRect(),
      panelBox = panel.getBoundingClientRect();
    let moved = false,
      enabled = !isCollapsed(),
      width = panelBox.width,
      frame = 0;
    const preview = () => {
      frame = 0;
      ghost.classList.add("show");
      ghost.classList.toggle("is-collapse", !enabled);
      ghost.style.transform = `translateX(${Math.round(box.right - (enabled ? width : 10))}px)`;
      tip.textContent = enabled ? `${Math.round(width)}px` : "收起";
    };
    ghost.style.top = `${panelBox.top}px`;
    ghost.style.bottom = "auto";
    ghost.style.height = `${panelBox.height}px`;
    tip.style.top = "50%";
    const clear = () => {
      ghost.classList.remove("show");
      sash.classList.remove("active");
      cancelAnimationFrame(frame);
    };
    return {
      move(event) {
        if (Math.abs(event.clientX - start.clientX) > 3) moved = true;
        if (!moved) return;
        sash.classList.add("active");
        const raw = box.right - event.clientX;
        enabled = raw >= DEFAULTS.layout.paneSnapW;
        width = Math.min(
          Math.max(DEFAULTS.layout.paneMinW, raw),
          420,
          box.width * (isNarrow() ? 0.85 : 0.45),
        );
        if (!frame) frame = requestAnimationFrame(preview);
      },
      cancel: clear,
      commit() {
        clear();
        if (!moved) commitLayout(isCollapsed());
        else commitLayout(enabled, width);
      },
    };
  });
  sash.addEventListener(
    "click",
    (event) => {
      if (!event.detail) commitLayout(isCollapsed());
    },
    { signal },
  );
  sash.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        commitLayout(isCollapsed());
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const width = Math.max(
          140,
          Math.min(420, (layout().width ?? panel.clientWidth) + (event.key === "ArrowLeft" ? 16 : -16)),
        );
        commitLayout(true, width);
      }
    },
    { signal },
  );
  let current = "",
    rowsDirty = true,
    mounted: { row: Row; details: HTMLDetailsElement }[] = [],
    refresh = true,
    foldFrame = 0,
    restoringScroll = false;
  const invalidate = () => {
    rowsDirty = true;
  };
  const updateRows = () => {
    rowsDirty = false;
    const targets: typeof mounted = [];
    for (const details of body.querySelectorAll<HTMLDetailsElement>(
      "details[data-context-phase],details[data-context-card]",
    )) {
      const row = byId.get(details.id);
      if (!row) continue;
      refresh ||= (state.folds.get(details.id) ?? true) !== details.open;
      state.folds.set(details.id, details.open);
      if (!details.hidden) targets.push({ row, details });
      const summary = details.querySelector<HTMLElement>(":scope > .ctx-card-summary");
      if (!row.parent || !summary) continue;
      let marker = summary.querySelector<HTMLElement>(":scope > .ctx-context-item-marker");
      if (!marker) {
        marker = document.createElement("span");
        marker.className = "ctx-context-item-marker";
        marker.setAttribute("aria-hidden", "true");
        summary.append(marker);
      }
      if (marker.textContent !== row.entry.number) marker.textContent = row.entry.number!;
      const label = summary.querySelector<HTMLElement>(".ctx-case-label");
      const kind = summary.querySelector<HTMLElement>(".ctx-case-kind");
      if (label && kind) {
        kind.textContent = label.textContent;
        label.remove();
        kind.removeAttribute("aria-hidden");
      }
    }
    if (refresh)
      for (const row of rows) {
        const parent = row.parent ? byId.get(row.parent) : undefined;
        row.record.folded = state.folds.get(row.entry.id) === false;
        row.record.hidden = Boolean(parent && (parent.record.hidden || parent.record.folded));
      }
    mounted = targets.filter(({ row }) => !row.record.hidden);
  };
  const activeAt = (line: number) => {
    let start = 0,
      end = mounted.length;
    while (start < end) {
      const middle = (start + end) >>> 1;
      if (mounted[middle].details.getBoundingClientRect().top <= line) start = middle + 1;
      else end = middle;
    }
    return mounted[start - 1]?.row ?? byId.get(current) ?? rows[0];
  };
  const update = () => {
    if (!body.isConnected || body.hidden) return;
    if (rowsDirty) updateRows();
    // This runs on every body-scroll frame. Read first, then write: the old
    // order hid the nav, wrote the changing outline height and only then
    // measured the panel and every phase, forcing a fresh layout of the whole
    // Context on the scroll path while the block entered the viewport.
    const collapsed = isCollapsed();
    const panelBox = panel.getBoundingClientRect();
    const collapsedWidth = collapsed ? 0 : Math.round(panelBox.width);
    const geometry = readerGeometry(),
      top = geometry.top;
    const proseBox = (prose() ?? body).getBoundingClientRect();
    const visibleTop = Math.max(top, proseBox.top);
    const height = Math.max(
      44,
      Math.min(proseBox.height, proseBox.bottom - visibleTop, geometry.content.bottom - visibleTop),
    );
    const visibleStart = Math.max(panelBox.top, geometry.top, 0);
    const visibleEnd = Math.min(panelBox.bottom, geometry.content.bottom, innerHeight);
    // A reading shard can be absent for a frame while the next window is
    // prepared. Do not jump back to the first row during that interval.
    const active = activeAt(top + 20);
    collapse(collapsed, collapsedWidth);
    for (const [property, value] of [
      ["--ctx-outline-height", `${Math.floor(height)}px`],
      ["--ctx-outline-top", `${top}px`],
    ])
      if (panel.style.getPropertyValue(property) !== value) panel.style.setProperty(property, value);
    for (const [key, value] of [
      ["--ctx-sash-top", `${Math.max(0, visibleStart - panelBox.top)}px`],
      ["--ctx-sash-height", `${Math.max(0, visibleEnd - visibleStart)}px`],
    ])
      if (sash.style.getPropertyValue(key) !== value) sash.style.setProperty(key, value);
    if (active?.parent !== byId.get(current)?.parent) {
      for (let parent = byId.get(current)?.parent; parent; parent = byId.get(parent)?.parent)
        byId.get(parent)!.record.ancestor = false;
      for (let parent = active?.parent; parent; parent = byId.get(parent)?.parent)
        byId.get(parent)!.record.ancestor = true;
    }
    if (refresh && !collapsed) {
      refresh = false;
      viewport.refresh(rows.filter(({ record }) => !record.hidden).map(({ record }) => record));
      notifySidebarLayout("context", { geometry: true });
    }
    if (active && current !== active.entry.id) {
      current = active.entry.id;
      viewport.setActive(current);
      if (!collapsed) notifySidebarLayout("context", { geometry: true });
      if (!collapsed && !panel.matches(":hover,:focus-within") && state.scrollTop === undefined)
        viewport.reveal(active.record, true);
    }
    if (!collapsed && state.scrollTop !== undefined && !restoringScroll) {
      restoringScroll = true;
      void viewport
        .ready()
        .then(() => {
          restoringScroll = false;
          if (signal.aborted || isCollapsed() || state.scrollTop === undefined) return;
          nav.scrollTop = state.scrollTop;
          state.scrollTop = undefined;
        })
        .catch(report);
    }
  };
  addEventListener("airi:context-outline-layout", update, { signal });
  body.addEventListener(
    "toggle",
    (event) => {
      if (event.target instanceof HTMLDetailsElement && byId.has(event.target.id)) {
        invalidate();
        foldFrame ||= requestAnimationFrame(() => {
          foldFrame = 0;
          update();
        });
      }
    },
    { capture: true, signal },
  );
  update();
  const resize = new ResizeObserver(update);
  resize.observe(body);
  return {
    invalidate,
    update,
    dispose() {
      if (!nav.hidden) state.scrollTop = nav.scrollTop;
      cancelDrag();
      ghost.remove();
      lifetime.abort();
      cancelAnimationFrame(foldFrame);
      resize.disconnect();
      viewport.dispose();
      panel.remove();
      notifySidebarLayout("context", { geometry: true });
    },
  };
}

/** Existing admitted HTML receives the same icon labels as a new compilation. */
export function decorateContextStages(buttons: HTMLButtonElement[]): void {
  for (const button of buttons) {
    if (button.querySelector(".ctx-stage-icon")) continue;
    const label = button.textContent!.replace(/^\d+\s+/u, "").trim();
    const icon = document.createElement("span");
    icon.className = "ctx-stage-icon";
    icon.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.className = "ctx-stage-label";
    text.textContent = label;
    button.replaceChildren(icon, text);
  }
}
