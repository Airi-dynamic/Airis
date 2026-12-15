import {
  summarizeSourceLocations,
  tocSourceLocations,
} from "../../../shared/source/source-location-summary.mjs";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

export type TocSourceLocation = { file: string; lines: string[] };
export const outlineSourceLevels = { min: 1, max: 6, step: 1 };

export function omitOutlineSources(item: HTMLElement, omit: boolean): void {
  item.toggleAttribute("data-toc-sources-omitted", omit);
  item.querySelector(":scope > .toc-details")?.toggleAttribute("data-toc-sources-omitted", omit);
}

export function outlineSourceLocations(item: Element | null): TocSourceLocation[] {
  if (item?.getAttribute("data-depth") === "1") return [];
  return tocSourceLocations(
    item?.getAttribute("data-toc-files"),
    item?.getAttribute("data-toc-locations"),
    item?.getAttribute("data-toc-lines"),
  );
}

export function outlineSourcesFromMarkup(markup: string): TocSourceLocation[] {
  const template = document.createElement("template");
  template.innerHTML = markup;
  return outlineSourceLocations(template.content.firstElementChild);
}

export async function summarizeOutlineSources<T extends { depth: number }>(
  rows: readonly T[],
  directSources: (row: T) => TocSourceLocation[] | Promise<TocSourceLocation[]>,
  signal: AbortSignal,
  cutoff = 1,
): Promise<Map<T, TocSourceLocation[]>> {
  const summaries = new Map<T, TocSourceLocation[]>();
  const locations: TocSourceLocation[] = [];
  const ancestors: { row: T; start: number; ownEnd: number }[] = [];
  const budget = createReaderTaskBudget(signal);
  const close = () => {
    const { row, start, ownEnd } = ancestors.pop()!;
    if (row.depth > cutoff && locations.length > ownEnd)
      summaries.set(row, summarizeSourceLocations(locations.slice(start)));
    if (!ancestors.length) locations.length = 0;
  };
  for (const row of rows) {
    while (ancestors.length && ancestors.at(-1)!.row.depth >= row.depth) close();
    const start = locations.length;
    if (row.depth > cutoff) for (const location of await directSources(row)) locations.push(location);
    ancestors.push({ row, start, ownEnd: locations.length });
    const pause = budget();
    if (pause) await pause;
  }
  while (ancestors.length) close();
  return summaries;
}

const presentedSources = new WeakMap<HTMLElement, readonly TocSourceLocation[] | undefined>();

function sourceLabels(sources: readonly TocSourceLocation[], modifier = "") {
  const group = document.createElement("span");
  group.className = modifier ? `toc-source-locations ${modifier}` : "toc-source-locations";
  group.setAttribute("aria-label", "源码文件");
  if (modifier) group.setAttribute("data-search-ignore", "");
  for (const { file, lines } of sources) {
    const row = document.createElement("span");
    row.className = "toc-source-location";
    const path = document.createElement("code");
    path.className = "toc-section-file";
    path.textContent = path.title = file;
    row.append(path);
    if (lines.length) {
      const ranges = document.createElement("span");
      ranges.className = "toc-source-ranges";
      ranges.setAttribute("aria-label", "行号范围");
      for (const line of lines) {
        const code = document.createElement("code");
        code.className = "toc-section-line";
        code.textContent = line;
        ranges.append(code);
      }
      row.append(ranges);
    }
    group.append(row);
  }
  return group;
}

/** A browser-resource refresh can keep outline records from an older build. */
export function updateLegacyOutlineSources(item: HTMLElement, panel: HTMLElement) {
  const compact = item.querySelector(":scope > a .toc-section-files.toc-row-files");
  const legacy = panel.querySelectorAll(":scope > .toc-section-files, :scope > .toc-section-lines");
  if (!compact && !legacy.length) return;
  const sources = summarizeSourceLocations(outlineSourceLocations(item));
  if (!sources.length) return;
  compact?.replaceWith(sourceLabels(sources, "toc-row-files"));
  if (legacy.length) {
    legacy[0].replaceWith(sourceLabels(sources));
    for (const field of Array.from(legacy).slice(1)) field.remove();
  }
}

export function presentOutlineSourceSummary(item: HTMLElement, sources?: readonly TocSourceLocation[]) {
  if (item.dataset.depth === "1") sources = undefined;
  if (presentedSources.has(item) && presentedSources.get(item) === sources) return;
  presentedSources.set(item, sources);
  const inherited = !!sources?.length;
  if (!inherited && !item.classList.contains("has-inherited-locations")) return;
  const details = item.querySelector(":scope > .toc-details");
  const compact = item.querySelector(":scope > a .toc-section-main");
  item.classList.toggle("has-inherited-locations", inherited);
  details?.classList.toggle("has-inherited-locations", inherited);
  for (const target of [compact, details]) {
    if (!target) continue;
    target.querySelector(":scope > .toc-inherited-locations")?.remove();
    if (sources?.length) target.append(sourceLabels(sources, "toc-inherited-locations"));
  }
}
