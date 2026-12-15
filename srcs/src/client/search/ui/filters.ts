import { ownPointer } from "../../overlay/pointer-ownership";
import { searchControlIcon, searchOptionLabel } from "./control-icon";
import type { SearchFilters, SearchOptions, SearchResult } from "../engine/types";
import { createDocumentTree } from "./filter-tree";
import { searchOptions } from "./options";

export function createSearchFilters(
  container: HTMLElement,
  options: SearchOptions,
  changed: () => void,
  catalog: (deliver: (r: SearchResult) => void, retryResources: boolean) => void,
) {
  const shell = document.createElement("section");
  shell.className = "search-filters";
  const strip = document.createElement("div");
  strip.className = "search-filter-strip";
  const syncOptions = searchOptions(strip, options, changed);
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "search-filter-toggle";
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-label", "复杂筛选");
  toggle.title = "复杂筛选";
  const summaryCount = document.createElement("span");
  summaryCount.className = "search-filter-summary-count";
  summaryCount.ariaHidden = "true";
  toggle.append(searchControlIcon("filter"), searchOptionLabel("复杂筛选"), summaryCount);
  strip.append(toggle);
  const body = document.createElement("div");
  body.className = "search-filter-body";
  body.id = "search-filter-body";
  body.hidden = true;
  toggle.setAttribute("aria-controls", body.id);
  shell.append(strip, body);
  const documents = new Set<string>(),
    selectedKinds = new Set<string>();
  let loaded = false,
    loading = false,
    version = 0;

  const toolbar = document.createElement("div");
  toolbar.className = "search-filter-toolbar";
  const kinds = document.createElement("div");
  kinds.className = "search-options search-filter-kinds";
  kinds.setAttribute("role", "group");
  kinds.setAttribute("aria-label", "内容类型");
  const buttons: HTMLButtonElement[] = [];
  for (const [value, title] of [
    ["prose", "正文"],
    ["code", "代码"],
    ["dsl", "DSL"],
  ]) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.searchKind = value;
    button.setAttribute("aria-pressed", "false");
    button.append(searchControlIcon(value), searchOptionLabel(title));
    button.setAttribute("aria-label", title);
    button.title = title;
    button.onclick = () => {
      if (selectedKinds.has(value)) selectedKinds.delete(value);
      else selectedKinds.add(value);
      button.setAttribute("aria-pressed", String(selectedKinds.has(value)));
      commit();
    };
    kinds.append(button);
    buttons.push(button);
  }
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "search-tool-button search-filter-reset";
  clear.append(searchControlIcon("reset"), searchOptionLabel("重置筛选"));
  clear.setAttribute("aria-label", "重置筛选");
  clear.title = "重置筛选";
  toolbar.append(kinds, clear);

  const docs = document.createElement("div");
  docs.className = "search-filter-documents";
  docs.tabIndex = 0;
  docs.setAttribute("role", "tree");
  docs.setAttribute("aria-label", "筛选文档");
  const tree = createDocumentTree(docs, documents, () => commit());

  const status = document.createElement("span");
  status.className = "search-filter-status";
  status.setAttribute("role", "status");
  status.hidden = true;
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "search-tool-button search-filter-retry";
  retry.textContent = "重新读取文档目录";
  retry.hidden = true;
  retry.onclick = () => load(true);
  body.append(toolbar, docs, status, retry);

  const updateSummary = () => {
    const count = documents.size + selectedKinds.size;
    summaryCount.textContent = String(count);
    summaryCount.hidden = !count;
    toggle.ariaDescription = count ? `已启用 ${count} 项筛选` : null;
    clear.hidden = !count;
  };
  const notifyLayout = () => dispatchEvent(new Event("airi:right-results-layout"));
  const commit = () => {
    updateSummary();
    changed();
    notifyLayout();
  };
  clear.onclick = () => {
    documents.clear();
    selectedKinds.clear();
    tree.sync();
    buttons.forEach((button) => button.setAttribute("aria-pressed", "false"));
    commit();
  };

  function load(retryResources = false) {
    if (loaded || loading) return;
    loading = true;
    retry.hidden = true;
    status.hidden = false;
    status.textContent = "读取文档目录…";
    const own = version;
    const failed = () => {
      if (own !== version) return;
      loading = false;
      loaded = false;
      status.hidden = false;
      status.textContent = "文档目录暂不可用";
      retry.hidden = false;
    };
    try {
      catalog((result) => {
        if (own !== version) return;
        loading = false;
        if (result.error) return failed();
        try {
          tree.render(result.documents ?? []);
          loaded = true;
          status.hidden = true;
          status.textContent = "";
        } catch {
          failed();
        }
      }, retryResources);
    } catch {
      failed();
    }
  }
  const sash = document.createElement("div");
  sash.className = "search-filter-sash reader-sash";
  sash.dataset.sashAxis = "horizontal";
  sash.tabIndex = 0;
  sash.setAttribute("role", "separator");
  sash.setAttribute("aria-label", "调整筛选区与搜索结果高度");
  sash.setAttribute("aria-orientation", "horizontal");
  sash.setAttribute("aria-controls", body.id);
  sash.title = "拖动调整筛选区高度；方向键微调，双击还原";
  const grip = document.createElement("span");
  grip.className = "reader-sash-grip";
  grip.ariaHidden = "true";
  sash.append(grip);
  sash.hidden = true;
  container.prepend(shell, sash);

  const defaultHeight = () => Math.min(300, container.clientHeight * 0.5);
  let preferredHeight: number | undefined;
  const resize = () => {
    const available = container.clientHeight;
    if (body.hidden || !available) return;
    const minimum = strip.offsetHeight + toolbar.offsetHeight + 48;
    const maximum = Math.max(minimum, available - 105);
    const value = Math.max(minimum, Math.min(maximum, preferredHeight ?? defaultHeight()));
    container.style.setProperty("--search-filter-height", value + "px");
    sash.setAttribute("aria-valuemin", String(minimum));
    sash.setAttribute("aria-valuemax", String(maximum));
    sash.setAttribute("aria-valuenow", String(Math.round(value)));
    notifyLayout();
  };
  let cancelDrag: (() => void) | undefined;
  sash.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || cancelDrag) return;
    const y = event.clientY,
      height = shell.getBoundingClientRect().height;
    cancelDrag = ownPointer(event, sash, {
      kind: "control",
      capture: true,
      move(next) {
        preferredHeight = height + next.clientY - y;
        resize();
      },
      end() {
        cancelDrag = undefined;
        delete sash.dataset.sashDragging;
      },
    });
    if (cancelDrag) sash.dataset.sashDragging = "";
  });
  sash.addEventListener("dblclick", () => {
    preferredHeight = undefined;
    resize();
  });
  sash.addEventListener("keydown", (event) => {
    const height = shell.getBoundingClientRect().height;
    const next =
      event.key === "ArrowUp"
        ? height - 24
        : event.key === "ArrowDown"
          ? height + 24
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? container.clientHeight
              : null;
    if (next !== null) {
      event.preventDefault();
      event.stopPropagation();
      preferredHeight = next;
      resize();
    }
  });
  toggle.onclick = () => {
    const open = body.hidden;
    body.hidden = sash.hidden = !open;
    shell.toggleAttribute("data-expanded", open);
    toggle.setAttribute("aria-expanded", String(open));
    if (open) {
      resize();
      load();
    } else {
      cancelDrag?.();
      notifyLayout();
    }
  };
  const bounds = new ResizeObserver(resize);
  bounds.observe(container);
  bounds.observe(strip);
  addEventListener("pagehide", (event) => {
    if (!event.persisted) bounds.disconnect();
  });
  updateSummary();
  return {
    value: (): SearchFilters => ({ documents: [...documents], kinds: [...selectedKinds] }),
    restore(saved?: SearchFilters) {
      syncOptions();
      documents.clear();
      if (Array.isArray(saved?.documents))
        for (const id of saved.documents) if (typeof id === "string") documents.add(id);
      selectedKinds.clear();
      for (const button of buttons) {
        const kind = button.dataset.searchKind!;
        const selected = Array.isArray(saved?.kinds) && saved.kinds.includes(kind);
        if (selected) selectedKinds.add(kind);
        button.setAttribute("aria-pressed", String(selected));
      }
      tree.sync();
      updateSummary();
    },
    resetCatalog: (clearSelection = true) => {
      version++;
      loaded = false;
      loading = false;
      if (clearSelection) documents.clear();
      tree.render([]);
      updateSummary();
      if (!body.hidden) load();
    },
  };
}
