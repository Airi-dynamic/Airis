/**
 * ChaptersNav —— 右栏「全部文档」集合条目列表（纯展示，站点与 CLI 共用）。
 *
 * 条目按章号（NN- 前缀）排序，当前文档保留 aria-current。href 始终相对当前产物，
 * 因此同一份目录树可同时在 HTTP 部署前缀和 file:// 本地打开场景中导航。
 */
import type { ChapterEntry } from "./types";
import { relativeDocumentHref } from "./page-navigation";
import OutlineNav, { OutlineLink } from "./OutlineNav";
import { outlineRowProps } from "../shared/reader/outline-row.mjs";

export default function ChaptersNav({
  chapters,
  currentSlug,
}: {
  chapters: ChapterEntry[];
  currentSlug: string;
}) {
  return (
    <OutlineNav aria-label="全部文档" data-reader-surface="right" data-reader-collection-outline="">
      <ul>
        {chapters.map((chapter) => {
          const frame = outlineRowProps(`chapter:${chapter.slug}`, 1, {
            href: relativeDocumentHref(currentSlug, chapter.slug),
          });
          return (
            <li
              key={chapter.slug}
              {...frame.item}
              data-toc-search-text={[chapter.num, chapter.title].join(" ")}
            >
              <OutlineLink
                {...frame.link}
                aria-current={chapter.slug === currentSlug ? "page" : undefined}
                number={chapter.num}
                topic={{ children: chapter.title }}
                headingStyle={{ color: "var(--heading-h1)" }}
              />
            </li>
          );
        })}
      </ul>
    </OutlineNav>
  );
}
