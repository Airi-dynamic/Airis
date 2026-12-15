import { registerGlobalSearch } from "../ui/shortcut-router";
import { bindSearchMorph } from "../engine/morph";
import { $ } from "../../util";
import { CLIENT_RUNTIME_CONFIG } from "../../runtime-config";
import { SearchService } from "./service";
import { defaultOptions } from "../ui/options";
import { createSearchScope } from "../engine/scope";
import { createSearchFilters } from "../ui/filters";
import { createResultView } from "../results/result-view";
import { reorderGate } from "../ui/reorder";
import type { SearchFilters, SearchOptions, SearchResult } from "../engine/types";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { resolveSearchResources } from "../../../shared/search/search-resources";

type CollectionQuery = {
  query: string;
  scope: string;
  options: SearchOptions;
  filters: SearchFilters;
};
declare global {
  interface Window {
    __airiGlobalSearchWorkspace?: {
      snapshot(): CollectionQuery | undefined;
      restore(value: unknown): void;
      findInCollection(query: string, options: SearchOptions): void;
    };
  }
}

export function initGlobalSearch(opts: { ensureRightOpen: () => void; rightOpen: () => boolean }): void {
  const pane = document.querySelector<HTMLElement>("[data-gs-pane]"),
    input = $<HTMLInputElement>("gs-input"),
    results = $("gs-results"),
    count = $("gs-count"),
    right = $("pane-right");
  if (!pane || !input || !results || !count || !right) return;
  results.setAttribute("role", "tree");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", results.id);
  input.setAttribute("aria-expanded", "false");
  count.setAttribute("role", "status");
  const service = new SearchService();
  let active = false,
    started = false,
    revision = 0,
    catalogRevision = 0,
    rankScheduled = false,
    ranked = false,
    retryResources = false;
  let activeResultKey: string | null = null;
  const resultLinks = () => [...results.querySelectorAll<HTMLAnchorElement>(".gs-result")];
  const syncResultNavigation = () => {
    const links = resultLinks();
    if (activeResultKey && !links.some((link) => link.dataset.hitKey === activeResultKey))
      activeResultKey = links[0]?.dataset.hitKey ?? null;
    let selected: HTMLAnchorElement | undefined;
    for (const link of links) {
      const chosen = link.dataset.hitKey === activeResultKey;
      link.setAttribute("aria-selected", String(chosen));
      if (chosen) selected = link;
    }
    input.setAttribute("aria-expanded", String(active));
    if (active && selected) input.setAttribute("aria-activedescendant", selected.id);
    else input.removeAttribute("aria-activedescendant");
  };
  const gate = reorderGate(right),
    options = defaultOptions(),
    foot = $("gs-foot");
  const configured = new URL(
    pane.dataset.searchIndexUrl || CLIENT_RUNTIME_CONFIG.indexFile,
    document.baseURI,
  );
  let resources = resolveSearchResources(
    new URL(location.href),
    configured,
    pane.dataset.searchLocalIndexUrl,
    pane.dataset.searchSiteIndexUrl,
  );
  pane.dataset.searchResourceMode = resources.mode;
  let indexUrl = resources.collection,
    scope = "collection";
  const prepareIndex = async () => {
    const waits: Promise<string>[] = [];
    window.dispatchEvent(
      new CustomEvent("compiler:before-search", {
        detail: { waitUntil: (promise: Promise<string>) => waits.push(promise) },
      }),
    );
    if (!waits.length) return;
    const pages = await Promise.all(waits);
    const page = new URL(pages.at(-1)!, location.href);
    if (page.origin !== location.origin) throw Error("search generation origin mismatch");
    resources = resolveSearchResources(
      page,
      configured,
      pane.dataset.searchLocalIndexUrl,
      pane.dataset.searchSiteIndexUrl,
    );
    indexUrl = scope === "site" ? resources.site : resources.collection;
  };
  const local = location.protocol === "file:";
  const controls = right.querySelector<HTMLElement>("[data-gs-controls]")!;
  const view = createResultView(results, (offset) => service.control({ action: "page", offset }));
  let anchor: ReturnType<typeof view.anchor> = null;
  const message = (text: string) => {
    view.reset();
    const el = document.createElement("p");
    el.className = "gs-empty";
    el.textContent = text;
    results.append(el);
    syncResultNavigation();
  };
  const appendFailure = (text: string, label: string, activate: () => void) => {
    const notice = document.createElement("div");
    notice.className = "reader-notice reader-notice--search";
    const message = document.createElement("span");
    message.setAttribute("role", "status");
    message.textContent = text;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "reader-notice-action";
    retry.textContent = label;
    retry.onclick = activate;
    notice.append(message, retry);
    view.showFailure(notice);
  };
  const scopeControl = createSearchScope(controls, (value) => {
    service.cancelPreparation();
    catalogRevision++;
    scope = value;
    indexUrl = value === "site" ? resources.site : resources.collection;
    service.cancelCatalog();
    filters.resetCatalog();
    run();
  });
  const filters = createSearchFilters(
    pane,
    options,
    () => run(),
    (deliver, retryResources) => {
      const own = catalogRevision;
      void prepareIndex().then(
        () => {
          if (own === catalogRevision)
            service.catalog(
              { op: "catalog", query: "", options, indexUrl: indexUrl.href, retryResources },
              deliver,
            );
        },
        () => {
          if (own === catalogRevision)
            deliver({ hits: [], total: 0, complete: true, error: "当前版本的搜索索引尚未生成，请稍后重试" });
        },
      );
    },
  );
  const display = (result: SearchResult) => {
    count.textContent = result.error ? "结果不完整" : result.total + " 处" + (result.complete ? "" : "…");
    if (foot)
      foot.textContent = result.error
        ? "部分文档暂不可用"
        : result.rankRevision
          ? "已按相关度排序"
          : result.complete
            ? "搜索完成"
            : "正在搜索其余文档…";
    const layoutChanged = view.render(
      result,
      input.value,
      options,
      result.rankRevision === 1 && !ranked ? anchor : undefined,
    );
    syncResultNavigation();
    if (layoutChanged) dispatchEvent(new Event("airi:right-results-layout"));
    performance.clearMarks("airi-search:global-commit");
    performance.mark("airi-search:global-commit", {
      detail: {
        revision,
        text: input.value,
        complete: result.complete,
        total: result.total,
        error: result.error ?? null,
        rankRevision: result.rankRevision ?? 0,
      },
    });
    if (result.error) {
      appendFailure(
        local
          ? "部分本地文档资源无法读取，当前结果可能不完整。请确认站点目录完整。"
          : "部分文档暂时无法读取，当前结果可能不完整。",
        "重试搜索",
        () => {
          retryResources = true;
          void run();
          filters.resetCatalog(false);
        },
      );
    } else {
      view.showFailure();
      if (result.complete && !result.total) message("没有匹配结果。可调整范围、筛选或“含折叠”选项。");
    }
    if (result.rankRevision === 1 && !ranked) {
      ranked = true;
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
        results.animate([{ opacity: 0.72 }, { opacity: 1 }], {
          duration: PUBLIC_CONFIG.reader.search.reorderMs,
        });
    }
    if (result.complete && !result.error && !result.rankRevision && !rankScheduled) {
      rankScheduled = true;
      gate.schedule(() => {
        anchor =
          activeResultKey || results.scrollTop > 0 || results.contains(document.activeElement)
            ? view.anchor(activeResultKey ?? undefined)
            : null;
        service.control({ action: "rank", anchor: anchor?.key });
      });
    }
  };
  const run = async () => {
    gate.cancel();
    rankScheduled = false;
    ranked = false;
    started = false;
    anchor = null;
    activeResultKey = null;
    const own = ++revision;
    service.cancel();
    view.reset();
    syncResultNavigation();
    count.textContent = "";
    if (!active || right.hasAttribute("data-page-search")) return;
    if (!input.value.trim()) {
      message("");
      if (foot) foot.textContent = "";
      return;
    }
    right.setAttribute("data-right-search-used", "");
    message("正在搜索…");
    if (foot) foot.textContent = "";
    try {
      await prepareIndex();
    } catch {
      if (own !== revision || !active) return;
      count.textContent = "索引未就绪";
      view.reset();
      appendFailure(
        local ? "未能读取本地搜索索引。请确认站点目录和资源完整。" : "当前版本的搜索索引暂不可用。",
        "重试搜索",
        () => void run(),
      );
      return;
    }
    if (own !== revision || !active) return;
    started = true;
    service.query(
      {
        op: "global",
        retryResources,
        filters: filters.value(),
        query: input.value,
        options: { ...options },
        indexUrl: indexUrl.href,
        limit: PUBLIC_CONFIG.reader.search.resultWindow,
      },
      (result) => {
        if (!active || own !== revision) return;
        try {
          display(result);
        } catch {
          gate.cancel();
          service.cancel();
          started = false;
          count.textContent = "显示失败";
          if (foot) foot.textContent = "搜索内容已保留，可直接重试";
          results.replaceChildren();
          appendFailure("未能显示搜索结果。", "重试搜索", () => void run());
          syncResultNavigation();
        }
      },
    );
    retryResources = false;
  };
  // A static patch is itself the new index boundary. A development client
  // signals separately, after installing the draft for this or a sibling page.
  const development = document.querySelector('meta[name="compiler-dev-generation"]');
  addEventListener(development ? "compiler:search-changed" : "compiler:patch-committed", () => {
    retryResources = true;
    revision++;
    catalogRevision++;
    started = false;
    service.cancel();
    service.cancelCatalog();
    filters.resetCatalog(false);
    void run();
  });
  const show = () => {
    dispatchEvent(new Event("airi:page-search-close"));
    opts.ensureRightOpen();
    active = true;
    syncResultNavigation();
    pane.hidden = false;
    controls.hidden = false;
    view.active(true);
    right.querySelectorAll<HTMLElement>("nav").forEach((n) => {
      n.hidden = true;
    });
    if (started) {
      rankScheduled = false;
      service.control({ action: "resume" });
    } else {
      if (!input.value && scope === "collection" && !local && !development)
        service.prepareCollection(indexUrl.href);
      void run();
    }
  };
  const hide = () => {
    service.cancelPreparation();
    active = false;
    right.removeAttribute("data-right-search-used");
    syncResultNavigation();
    gate.cancel();
    view.active(false);
    if (started) service.control({ action: "pause" });
    pane.hidden = true;
    controls.hidden = true;
    right.querySelectorAll<HTMLElement>("nav").forEach((n) => {
      n.hidden = false;
    });
  };
  const resume = (visible: boolean) => {
    if (!active) return;
    view.active(visible);
    if (started) service.control({ action: visible ? "resume" : "pause" });
    else if (visible) void run();
  };
  addEventListener("airi:right-visibility", (event) => {
    resume(!!(event as CustomEvent).detail.open && !right.hasAttribute("data-page-search"));
  });
  addEventListener("airi:page-search-mode", (event) => {
    resume(!(event as CustomEvent).detail.active && opts.rightOpen());
  });
  const morph = bindSearchMorph(
    input.closest<HTMLElement>("[data-pane-search-shell]")!,
    {
      open: show,
      close: hide,
      input: run,
    },
    { idleMs: PUBLIC_CONFIG.reader.search.collapseIdleMs, region: right },
  );
  addEventListener("airi:right-documents", () => {
    if (!morph.isComposing()) morph.close(false);
  });
  window.__airiGlobalSearchWorkspace = {
    findInCollection(query, options) {
      if (morph.isComposing()) return;
      dispatchEvent(new Event("airi:page-search-close"));
      opts.ensureRightOpen();
      this.restore({ query, scope: "collection", options });
      input.focus({ preventScroll: true });
    },
    snapshot: () =>
      active && input.value.trim() && !right.hasAttribute("data-page-search")
        ? { query: input.value, scope, options: { ...options }, filters: filters.value() }
        : undefined,
    restore(value) {
      const saved = value as Partial<CollectionQuery> | undefined;
      if (morph.isComposing()) return;
      if (typeof saved?.query !== "string" || !saved.query.trim()) {
        if (active) morph.close(false);
        return;
      }
      const next = saved.scope === "site" ? "site" : "collection";
      scopeControl.set(next);
      scope = next;
      indexUrl = scope === "site" ? resources.site : resources.collection;
      for (const key of Object.keys(options) as (keyof SearchOptions)[])
        options[key] = saved.options?.[key] === true;
      filters.restore(saved.filters);
      catalogRevision++;
      service.cancelCatalog();
      filters.resetCatalog(false);
      // Opening a hidden pane normally resumes its suspended query. A
      // restored query has its own scope and filters, so start it afresh.
      started = false;
      morph.restore({ open: true, value: saved.query.slice(0, 256) });
    },
  };
  addEventListener("airi:right-visibility", (event) => {
    if (!(event as CustomEvent).detail.open) morph.close(false);
  });
  document.documentElement.dataset.readerGlobalSearch = "available";
  const findExplanation = (event: Event) => {
    const button = (event.target as Element)?.closest<HTMLElement>("[data-reader-find-symbol]");
    const symbol = button?.dataset.readerFindSymbol;
    if (!symbol) return;
    opts.ensureRightOpen();
    input.value = symbol;
    morph.open();
    run();
    input.focus();
  };
  document.addEventListener("click", findExplanation);
  results.addEventListener("pointerover", (event) => {
    const link = (event.target as Element)?.closest<HTMLAnchorElement>(".gs-result");
    if (!link) return;
    activeResultKey = link.dataset.hitKey!;
    syncResultNavigation();
  });
  right.addEventListener(
    "keydown",
    (event) => {
      if (
        !active ||
        event.isComposing ||
        event.keyCode === 229 ||
        morph.isComposing() ||
        (event.altKey && event.key === "Enter")
      )
        return;
      // Filters and document trees own their keyboard input.
      const fromInput = event.target === input;
      const fromResult = (event.target as Element)?.closest<HTMLAnchorElement>(".gs-result");
      if (!fromInput && !fromResult) return;
      const links = resultLinks();
      if (!links.length) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const prior = fromResult
          ? links.indexOf(fromResult)
          : links.findIndex((link) => link.dataset.hitKey === activeResultKey);
        const index =
          prior < 0
            ? event.key === "ArrowDown"
              ? 0
              : links.length - 1
            : Math.max(0, Math.min(links.length - 1, prior + (event.key === "ArrowDown" ? 1 : -1)));
        const selected = links[index];
        activeResultKey = selected.dataset.hitKey!;
        syncResultNavigation();
        if (fromResult) selected.focus({ preventScroll: true });
        const box = selected.getBoundingClientRect(),
          viewport = results.getBoundingClientRect();
        if (box.top < viewport.top) results.scrollTop += box.top - viewport.top;
        else if (box.bottom > viewport.bottom) results.scrollTop += box.bottom - viewport.bottom;
      } else if (event.key === "Enter" && event.target === input) {
        event.preventDefault();
        (links.find((link) => link.dataset.hitKey === activeResultKey) ?? links[0]).click();
      }
    },
    { capture: true },
  );
  registerGlobalSearch({
    rightOpen: opts.rightOpen,
    open: () => {
      dispatchEvent(new Event("airi:page-search-close"));
      opts.ensureRightOpen();
      morph.open();
    },
  });
  addEventListener(
    "pagehide",
    (event) => {
      if (event.persisted) return;
      document.removeEventListener("click", findExplanation);
      gate.cancel();
      view.destroy();
      service.dispose();
    },
    {},
  );
}
