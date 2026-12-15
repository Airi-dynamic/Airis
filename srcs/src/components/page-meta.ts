/**
 * page-meta —— 服务端目录/章列表与作者标题读取（无 JSX、无 React），站点与 CLI 共用。
 *
 * Astro 的 [...slug].astro 与 DocLayout.astro 各自推导目录范围、章号与首标题；
 * CLI 要在独立 bundle 里复现同一结果，这些规则抽到此处单点维护，避免「改站点
 * 忘了同步 CLI」的漂移。
 */
import type { TocEntry, ChapterEntry } from "./types";
import { documentTitle, requiredDocumentTitle } from "../../compiler/document/title/document-title.mjs";

// Server-side author syntax admission is shared with the compiler. Presentation
// components import page-navigation directly, without importing the parser.
export { documentTitle, requiredDocumentTitle };

export { computeTocRange, relativeDocumentHref } from "./page-navigation.ts";

/** 排序编号属于文件身份，主题标题不再重复“第 N 章”。 */
function chapterNum(id: string): string | null {
  return /^(\d+)-/u.exec(id.split(/[\\/]/u).at(-1) ?? "")?.[1]?.padStart(2, "0") ?? null;
}

/** 由 { id, body } 列表推导右栏章条目（按章号 → slug 排序）。 */
export function buildChapters(
  entries: { id: string; body?: string; title?: string }[],
  collection: string,
): ChapterEntry[] {
  const slugOf = (id: string) => `${collection}/${id}`;
  return entries
    .map((entry) => {
      const title = entry.title ?? requiredDocumentTitle(entry.body, entry.id);
      return { slug: slugOf(entry.id), num: chapterNum(entry.id), title };
    })
    .sort((a, b) => {
      /* 章号相同时必须再比 slug，否则这个比较不是全序：本仓库确有 `03-平台目录` 与
         `03-计算资源与部署` 两章，只比到章号会把它们判成「相等」，而 sort 是稳定的，
         相对次序就退化成输入顺序 —— 输入来自 Astro 的 getCollection，其顺序不保证，
         于是同一份源码两次构建里这两章的先后会翻。加一级 slug 兜底就是给定一个全序。 */
      if (a.num !== null && b.num !== null) return a.num.localeCompare(b.num) || a.slug.localeCompare(b.slug);
      if (a.num !== null) return -1;
      if (b.num !== null) return 1;
      return a.slug.localeCompare(b.slug);
    });
}

/** 目录条目 = Astro headings 与结构化 section 投影的合并（同 [...slug].astro）。 */
export function* buildTocEntries(
  headings: { depth: number; slug: string; text: string; number?: string; parent?: string | null }[],
  structuredSections: {
    get(key: string):
      | {
          readingPart?: "overview" | "code";
          number: string | null;
          symbols: string[];
          primarySymbol?: string;
          secondarySymbols?: string[];
          files: string[];
          lines: string[];
          locations?: { file: string; lines: string[] }[];
          topic: string | null;
          summary: string | null;
          context?: unknown;
        }
      | null
      | undefined;
  },
): Generator<TocEntry> {
  for (const heading of headings) {
    const section = structuredSections.get(heading.slug);
    yield section
      ? {
          depth: heading.depth,
          slug: heading.slug,
          text: heading.text,
          parent: heading.parent,
          readingPart: section.readingPart,
          number: section.number ?? undefined,
          symbols: section.symbols,
          primarySymbol: section.primarySymbol,
          secondarySymbols: section.secondarySymbols,
          files: section.files,
          lines: section.lines,
          locations: section.locations,
          topic: section.topic ?? undefined,
          summary: section.summary ?? undefined,
        }
      : {
          depth: heading.depth,
          slug: heading.slug,
          text: heading.text,
          parent: heading.parent,
          number: heading.number,
        };
  }
}

export function buildToc(...args: Parameters<typeof buildTocEntries>): TocEntry[] {
  return [...buildTocEntries(...args)];
}
