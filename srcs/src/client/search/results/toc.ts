import { expandQuery, matchText } from "../../../shared/search/search-core.mjs";
import type { SearchOptions } from "../engine/types";
import { tocSearchFields, tocSearchText } from "../../../shared/search/toc-search-text.mjs";

export const tocSearchLabels = {
  all: "全部字段",
  title: "章节标题",
  file: "源码文件",
  primary: "主要符号",
  secondary: "次要符号",
};
export type TocSearchField = Exclude<keyof typeof tocSearchLabels, "all">;
export type TocSearchScope = "all" | readonly TocSearchField[];
export type TocSearchFields = Record<TocSearchField, string[]>;
export const tocSearchFieldsInOrder: readonly TocSearchField[] = ["title", "file", "primary", "secondary"];

export function normalizeTocSearchScope(value: unknown): TocSearchScope {
  // Older workspace snapshots saved one field as a string.
  const fields = Array.isArray(value) ? value : [value];
  const selected = tocSearchFieldsInOrder.filter((field) => fields.includes(field));
  return selected.length && selected.length < tocSearchFieldsInOrder.length ? selected : "all";
}

export function matchesTocFields(
  fields: TocSearchFields,
  selected: readonly TocSearchField[],
  matches: (text: string) => boolean,
): boolean {
  return selected.some((field) => fields[field].some(matches));
}

const domTree = {
  text: (node: Node) => (node.nodeType === Node.TEXT_NODE ? (node.textContent ?? "") : null),
  children: (node: Node) => [...node.childNodes],
  tag: (node: Node) => (node instanceof Element ? node.localName : ""),
  attribute: (node: Node, name: string) =>
    node instanceof Element ? (node.getAttribute(name) ?? undefined) : undefined,
};

export function tocFieldsFromMarkup(markup: string): TocSearchFields {
  const template = document.createElement("template");
  template.innerHTML = markup;
  return tocSearchFields(template.content.firstElementChild, domTree);
}

/** Symbol visibility is presentation only; summary/file filters keep their existing semantics. */
export function tocVisibleText(anchor: Element | null, pane: Element, includeHiddenMetadata = false): string {
  if (!anchor) return "";
  const hidden = includeHiddenMetadata
    ? []
    : [
        ...(pane.classList.contains("toc-summary-hidden") ? ["toc-section-summary"] : []),
        ...(pane.classList.contains("toc-files-hidden") ? ["toc-section-files", "toc-section-file"] : []),
      ];
  const item = anchor.closest(".nav-item");
  const details = item?.querySelector(":scope > .toc-details");
  return tocSearchText(anchor, details, domTree, hidden);
}
export function tocMatches(text: string, query: string, options: SearchOptions): boolean {
  return !!matchText(
    text,
    query,
    options,
    options.approximate ? expandQuery(query, text.toLowerCase().match(/[a-z]{4,32}/g) ?? []) : [],
  );
}
