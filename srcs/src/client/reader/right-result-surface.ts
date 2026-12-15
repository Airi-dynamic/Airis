import { chapterOutlineSurface } from "./outline/chapter-outline";

export type RightResultSurface = {
  element: HTMLElement;
  count?(): number;
  layoutRows?(): {
    key: string | number;
    top: number;
    height: number;
    kind?: "section" | "content" | "code" | "heading";
  }[];
  measure?(rows: { key: string | number; height: number }[]): boolean;
  position?(key: string | number): { top: number; height: number } | undefined;
  refresh?(key: string | number, element: HTMLElement): void;
  range(
    from: number,
    to: number,
  ): {
    key: string | number;
    top: number;
    height: number;
    render(): HTMLElement | null;
    prepare?(signal: AbortSignal): Promise<HTMLElement>;
  }[];
};
let custom: (() => RightResultSurface) | null = null;
let preferred: HTMLElement | null = null;
let initialized = false;
export function setRightResultSurface(surface: (() => RightResultSurface) | null) {
  custom = surface;
  dispatchEvent(new Event("airi:right-results-layout"));
}
/** The same live rows feed the right workspace and its native near-view map. */
export function rightResultSurface(): RightResultSurface | null {
  const pane = document.getElementById("pane-right");
  if (!pane || pane.classList.contains("collapsed")) return null;
  if (pane.hasAttribute("data-page-search")) return custom?.() ?? null;
  if (!initialized) {
    initialized = true;
    const update = (event: Event) => {
      const target = (event.target as Element)?.closest<HTMLElement>(
        "#pane-right .search-filter-documents,#pane-right .gs-results,#pane-right nav",
      );
      if (target && target !== preferred) {
        preferred = target;
        dispatchEvent(new Event("airi:right-results-layout"));
      }
    };
    pane.addEventListener("pointerover", update, { passive: true });
    pane.addEventListener("focusin", update);
    const observer = new MutationObserver((records) => {
      if (
        records.some((record) => {
          const target = record.target instanceof Element ? record.target : record.target.parentElement;
          if (!target || target.closest("#page-search-panel")) return false;
          const outline = target.closest("[data-reader-collection-outline]");
          if (outline && target !== outline) return false;
          if (record.type === "attributes") return true;
          // Header counters do not change result rows. Do not rasterize the
          // unchanged result window again for every streamed total update.
          return (
            target === pane ||
            target.matches(".gs-pane") ||
            !!target.closest(".gs-results,nav,.search-filter-documents")
          );
        })
      )
        dispatchEvent(new Event("airi:right-results-layout"));
    });
    observer.observe(pane, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["hidden", "open"],
    });
    addEventListener("pagehide", (event) => {
      if (!event.persisted) observer.disconnect();
    });
  }
  const visible = (node: HTMLElement | null): node is HTMLElement =>
    !!node?.isConnected && node.clientHeight > 0 && !node.closest("[hidden]");
  const element = visible(preferred)
    ? preferred
    : [...pane.querySelectorAll<HTMLElement>(".gs-results,nav")].find(visible);
  if (!element) return null;
  const outline = chapterOutlineSurface(element);
  if (outline) return outline;
  if (element.classList.contains("search-filter-documents")) {
    return {
      element,
      count: () => 1,
      range: () => [
        {
          key: "filters",
          top: 0,
          height: element.scrollHeight,
          render() {
            const copy = document.createElement("div");
            copy.style.display = "flow-root";
            for (const child of element.childNodes) copy.append(child.cloneNode(true));
            return copy;
          },
        },
      ],
    };
  }
  // Queries and filters are bounded by the existing global result window.
  const nodes = [...element.querySelectorAll<HTMLElement>(".gs-result,.search-tree-heading,.nav-item")];
  const top = element.getBoundingClientRect().top - element.scrollTop;
  const rows = nodes
    .map((node, i) => {
      const rect = node.getBoundingClientRect();
      return {
        key: String(i),
        top: rect.top - top,
        height: rect.height,
        kind: node.matches(".search-tree-heading,.nav-item")
          ? ("section" as const)
          : node.dataset.contentKind === "code"
            ? ("code" as const)
            : ("content" as const),
        render: () => node.cloneNode(true) as HTMLElement,
      };
    })
    .filter((row) => row.height > 0);
  return {
    element,
    count: () => rows.length,
    layoutRows: () => rows,
    position: (key) => rows.find((row) => row.key === String(key)),
    range: (from, to) => rows.filter((row) => row.top < to && row.top + row.height > from),
  };
}
