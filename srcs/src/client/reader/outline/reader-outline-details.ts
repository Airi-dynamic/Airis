import { updateLegacyOutlineSources } from "./reader-outline-sources";

export function prepareOutlineDetail(row: Element | null, panel: HTMLElement) {
  if (panel.querySelector('[data-symbol-role="primary"]')) return;
  const primary = row?.querySelector<HTMLElement>('a [data-symbol-role="primary"]');
  if (!primary) return;
  const copy = primary.cloneNode(true) as HTMLElement;
  copy.classList.add("reader-info-primary");
  copy.setAttribute("data-search-ignore", "");
  panel.prepend(copy);
}

export function hasOutlinePreviewFields(panel: HTMLElement) {
  return (
    !!panel.querySelector(".toc-section-summary")?.textContent?.trim() ||
    !!panel.querySelector(".toc-section-symbol,[data-symbol-role]:not([data-symbol-role=source]) code") ||
    (!panel.hasAttribute("data-toc-sources-omitted") &&
      !!panel.querySelector(".toc-section-file,.toc-section-line"))
  );
}

export function syncOutlineDetails(item: HTMLElement) {
  item.querySelector(":scope > [data-reader-info]")?.remove();
  const panel = item.querySelector<HTMLElement>(":scope > .toc-details");
  if (!panel) return;
  if (item.dataset.depth === "1") {
    item
      .querySelectorAll(".toc-source-locations,.toc-section-files,.toc-section-lines")
      .forEach((field) => field.remove());
    item.classList.remove("has-inherited-locations");
    panel.classList.remove("has-inherited-locations");
    for (const name of ["data-toc-files", "data-toc-lines", "data-toc-locations"]) item.removeAttribute(name);
  }
  updateLegacyOutlineSources(item, panel);
  prepareOutlineDetail(item, panel);
  panel.hidden = true;
  const link = item.querySelector(":scope > a");
  if (hasOutlinePreviewFields(panel)) link?.setAttribute("aria-keyshortcuts", "Alt+Enter");
  else link?.removeAttribute("aria-keyshortcuts");
}
