import { escapeHtml } from "./shared/escape-html.mjs";
import { subsetInlineReaderFonts } from "../render/reader/reader-font-subset.mjs";
import { prepareStandaloneReadingMap } from "../render/minimap/reading-map.mjs";
import { placeReaderEntry } from "../render/reader/reader-entry.mjs";
/** React SSR page shell shared with the Astro layouts. Article HTML is inserted
 * after shell rendering, preserving the compiler's native content structure.
 * renderToString retains React text-boundary comments required by both paths. */
import { renderToString } from "react-dom/server";
import AppShell from "./components/AppShell";
import { portalProfile } from "../scripts/portal/portal-profile.mjs";
import type { PortalIdentity } from "./components/AppShell";
import TocNav from "./components/TocNav";
import ChaptersNav from "./components/ChaptersNav";
import { computeTocRange } from "./components/page-navigation";
import type { TocEntry, ChapterEntry } from "./components/types";
import { stampPageVersion } from "../scripts/page/page-version.mjs";
import { prepareSearchHtml } from "../render/search/prepare-search-html.mjs";
import { prepareDiffWindows } from "../scripts/review/windows.mjs";
import { readingPreferencesScript } from "./shared/reader/reading-preferences";
import { relativeCollectionIndex, relativeSiteIndex } from "./shared/search/search-resources";
import { SHORTCUT_HELP } from "./client/reader/shortcuts";
import { RenderedShellCache } from "./shared/wire/rendered-shell-cache.mjs";

const themeRestoreScript = (bootTimeoutScript: string) => `
      /* 首帧防闪：在 CSS 应用前恢复主题 */
      ${readingPreferencesScript()}
      ${bootTimeoutScript}
      if (location.protocol === "https:" || location.protocol === "http:") {
        const { articlePreload, searchPreload } = document.documentElement.dataset;
        if (articlePreload) {
          const url = new URL(articlePreload, document.baseURI).href;
          const controller = new AbortController();
          const response = fetch(url, { cache: "force-cache", signal: controller.signal }).catch(() => null);
          globalThis.__airiArticlePreload = { url, controller, response };
        }
        if (searchPreload && new URLSearchParams(location.search).has("find")) {
          const link = document.createElement("link");
          link.rel = "preload";
          link.as = "fetch";
          link.crossOrigin = "anonymous";
          link.href = searchPreload;
          document.head.append(link);
        }
      }
    `;
const renderedShellCache = new RenderedShellCache();

/** Remove one server-rendered element by id, including nested elements. */
function removeElementById(html: string, id: string): string {
  const idAt = html.indexOf(` id="${id}"`);
  if (idAt < 0) return html;
  const start = html.lastIndexOf("<", idAt);
  const open = /^<([a-z][\w-]*)\b/i.exec(html.slice(start));
  if (start < 0 || !open) return html;
  const tag = open[1];
  const token = new RegExp(`</?${tag}\\b[^>]*>`, "gi");
  token.lastIndex = start;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = token.exec(html))) {
    if (match[0].startsWith("</")) depth--;
    else if (!match[0].endsWith("/>")) depth++;
    if (depth === 0) return html.slice(0, start) + html.slice(token.lastIndex);
  }
  return html;
}

export interface RenderDocOptions {
  searchIncludeInSite?: boolean;
  navigation?: object;
  title: string;
  toc: TocEntry[];
  /** A real native outline product prepared by the compiler, before SSR. */
  logicalOutline?: { manifest: object; minDepth: number; maxDepth: number };
  chapters: ChapterEntry[];
  currentSlug: string;
  /** 集合 id，即 src 下的相对路径（可含 `/`）。不能从 currentSlug 切第一段得到它。 */
  collection: string;
  sourceDigest: string;
  /** 顶栏身份（品牌、仓库、提交）：随集合而定，属于这一页的内容，进逐页缓存键。 */
  identity: PortalIdentity;
  contentHtml: string;
  logoUrl: string;
  mascotUrl: string;
  indexFile: string;
  portalFile?: string;
  /** 发布版本清单文件名，集合可对应自己的发布批次。 */
  releaseFile: string;
  showCollectionVersion?: boolean;
  showCredit?: boolean;
  themeStorageKey: string;
  sourceDigestMeta: string;
  /** 章链接前缀（站点 /airi-docs，独立文档产物可使用相对根）。 */
  base: string;
  /** 单文件模式 false：右栏与全局搜索缺省；目录模式 true。 */
  showRightPane: boolean;
  /** Collection capability; disabling the map keeps article sharding intact. */
  minimap?: boolean;
  css: string;
  clientJS: string;
  /** Authenticated classic map payload for self-contained pages. */
  mapRuntimeJS?: string;
  /** 仅在正文包含 图标记时注入的 ELK Worker 运行时。 */
  diagramJS?: string;
  /** Portable read-only code runtime, independent of semantic bindings. */
  readonlyRuntime?: {
    runtime: string;
    monacoHash: string;
    monaco: string;
    styles?: { hash: string; text: string };
  };
  theme: "light" | "dark";
  /** Current shell configuration, bound independently of article/search output. */
  readerSettingsHtml: string;
  bookmarkCacheCapacity: string;
  bootTimeoutScript: string;
  bootHeartbeatScript: string;
  /** Runtime diagnostics only; never enters page content or its cache key. */
  onTiming?: (name: string, ms: number) => void;
  /** Ephemeral parsed article for the next page stage; never serialized. */
  standaloneReadingMap?: boolean;
  pageTransform?: {
    searchSeedMinBytes: number;
    searchSeedTreeMinBytes?: number;
    contentShardBudgetBytes: number;
    contentShardMinBytes: number;
  };
  onArticle?: (value: unknown) => void;
  /** Ephemeral search seed structure for the next page stage, only with an exact page handoff. */
  onSearchProjection?: (value: unknown) => void;
  /** Advisory speed-mode parser reuse; never changes semantic cache keys. */
  reuseParsedArticle?: boolean;
  /** Advisory speed-mode SSR shell reuse; never changes semantic cache keys. */
  reuseRenderedShell?: boolean;
  /** Proven same-length top-level paragraph edit; presentation reuse is advisory. */
  presentationPatch?: { oldText: string; newText: string; oldDigest: string; newDigest: string } | null;
  /** The compiler stamps after all page transforms. Other renderers still stamp here. */
  deferPageVersion?: boolean;
  /** Let the authenticated article handoff produce the seed at externalization. */
  deferSearchSeed?: boolean;
  /** Build-only block analysis, tied to the exact input body. */
  compiledArticle?: {
    sourceHtml: string;
    bodyHtml: string;
    paletteHtml: string;
    capabilities?: { code: boolean; diagram: boolean };
  } | null;
  /** Authenticated logical content enters through its own compiler producer. */
  nativeContent?: { paletteHtml: string; code: boolean; diagram: boolean };
}

export function renderDocHtml(opts: RenderDocOptions): string {
  const timed = <T,>(name: string, task: () => T): T => {
    if (!opts.onTiming) return task();
    const started = performance.now();
    try {
      return task();
    } finally {
      opts.onTiming(name, performance.now() - started);
    }
  };
  const { tocItems, tocMinDepth, tocMaxDepth } = opts.logicalOutline
    ? { tocItems: [], tocMinDepth: opts.logicalOutline.minDepth, tocMaxDepth: opts.logicalOutline.maxDepth }
    : computeTocRange(opts.toc);
  const { currentSlug, chapters } = opts;
  const base = opts.base.replace(/\/$/u, "");
  const searchIndexUrl = opts.collection
    ? `${base}/${opts.collection}/${opts.indexFile}`
    : relativeSiteIndex(currentSlug, opts.indexFile);

  const shellProps = {
    readerSettings: <template data-reader-settings-binding="" />,
    bookmarkCacheCapacity: opts.bookmarkCacheCapacity,
    bootHeartbeatScript: opts.bootHeartbeatScript,
    chapterTitle: opts.title,
    collection: opts.collection,
    documentPath: `${portalProfile.docRoot}/${currentSlug}`,
    sourceDigest: opts.sourceDigest,
    logoUrl: opts.logoUrl,
    mascotUrl: opts.mascotUrl,
    identity: opts.identity,
    showCredit: opts.showCredit,
    releaseUrl:
      opts.collection && opts.showCollectionVersion !== false
        ? relativeCollectionIndex(currentSlug, opts.collection, opts.releaseFile)
        : relativeSiteIndex(currentSlug, opts.releaseFile),
    releaseFallbackUrl:
      opts.collection && opts.showCollectionVersion !== false
        ? relativeSiteIndex(currentSlug, opts.releaseFile)
        : undefined,
    portalUrl: opts.portalFile ? relativeSiteIndex(currentSlug, opts.portalFile) : undefined,
    searchIndexUrl,
    searchLocalIndexUrl: relativeCollectionIndex(currentSlug, opts.collection, opts.indexFile),
    searchSiteIndexUrl: relativeSiteIndex(currentSlug, opts.indexFile),
    tocMinDepth,
    tocMaxDepth,
    leftPane: (
      <TocNav tocItems={tocItems} sources={opts.navigation} logicalOutline={opts.logicalOutline?.manifest} />
    ),
    rightPane: opts.showRightPane ? <ChaptersNav chapters={chapters} currentSlug={currentSlug} /> : null,
  };
  const renderShell = () =>
    renderToString(<AppShell {...shellProps} />).replace(
      '<template data-reader-settings-binding=""></template>',
      () => opts.readerSettingsHtml,
    );
  const shell = timed("pageReactShellMs", () => {
    if (!opts.reuseRenderedShell || opts.contentHtml.length < 2 ** 20) return renderShell();
    // Include every scalar AppShell prop automatically. The two React children
    // are represented by their complete semantic inputs, not object identity.
    const {
      sourceDigest: _digest,
      leftPane: _left,
      rightPane: _right,
      readerSettings: _settings,
      ...shellInputs
    } = shellProps;
    const key = JSON.stringify([
      shellInputs,
      opts.readerSettingsHtml,
      tocItems,
      opts.logicalOutline?.manifest,
      opts.navigation,
      opts.showRightPane,
      opts.showRightPane ? chapters : null,
    ]);
    const result = renderedShellCache.render(key, opts.sourceDigest, renderShell);
    if (result.reused) opts.onTiming?.("pageReactShellReused", 1);
    return result.html;
  });

  // 右栏消失时，依附它的快捷键说明也必须消失，否则浮层会承诺按不出效果的键位。要删哪些
  // 行由 SHORTCUT_HELP 自己的 requires 推导 —— 新增依赖右栏的行时无需记得回来补名单。
  const removedElements = ["btn-right", "div-right", "pane-right", "right-edge"];
  const orphanedHelp = SHORTCUT_HELP.filter(
    (row) => row.requires && removedElements.includes(row.requires),
  ).map((row) => row.id!);
  const paneShell = opts.showRightPane
    ? shell
    : [...removedElements, ...orphanedHelp].reduce(removeElementById, shell);
  const visibleShell = opts.minimap === false ? removeElementById(paneShell, "reading-map") : paneShell;

  const compiledArticle = opts.compiledArticle;
  if (compiledArticle && compiledArticle.sourceHtml !== opts.contentHtml)
    throw Error("compiled page body mismatch");
  const body = visibleShell.replace(
    '<article class="content"></article>',
    () => `<article class="content">${compiledArticle?.bodyHtml ?? opts.contentHtml}</article>`,
  );

  const hasReadonlyRuntime =
    opts.readonlyRuntime &&
    (opts.nativeContent?.code ??
      compiledArticle?.capabilities?.code ??
      opts.contentHtml.includes("data-code-artifact"));
  const monacoBlob = hasReadonlyRuntime
    ? `<script type="application/octet-stream" id="monaco-blob-${opts.readonlyRuntime!.monacoHash}">${opts.readonlyRuntime!.monaco}</script><!--monaco-inline-complete-->`
    : "";
  const mapRuntime =
    opts.minimap !== false && opts.mapRuntimeJS
      ? `<script type="application/airi-minimap-runtime" id="reading-map-runtime">${opts.mapRuntimeJS}</script>`
      : "";
  const html =
    `<!DOCTYPE html>\n` +
    `<html lang="zh-CN" data-page-kind="document"${opts.searchIncludeInSite === false ? ' data-search-include-in-site="false"' : ""} data-theme="${opts.theme}" data-brand="pink" data-appearance="instrument" data-theme-storage-key="${escapeHtml(opts.themeStorageKey)}" data-page-version="${opts.sourceDigest}" class="is-booting">\n` +
    `<head>\n` +
    `<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<meta name="${escapeHtml(opts.sourceDigestMeta)}" content="${opts.sourceDigest}">\n` +
    `<title>${escapeHtml(opts.title)}</title>\n` +
    `<script>${themeRestoreScript(opts.bootTimeoutScript)}</script>\n` +
    `<style>${subsetInlineReaderFonts(opts.css, [shell, opts.contentHtml, opts.clientJS, opts.diagramJS, opts.readonlyRuntime?.runtime])}</style>\n` +
    (opts.nativeContent?.paletteHtml ?? compiledArticle?.paletteHtml ?? "") +
    `</head>\n` +
    `<body>\n${body}\n` +
    mapRuntime +
    `<script>${opts.clientJS}</script>\n` +
    (opts.diagramJS &&
    (opts.nativeContent?.diagram ??
      compiledArticle?.capabilities?.diagram ??
      opts.contentHtml.includes('class="custom-block diagram dg '))
      ? `<script type="application/airi-diagram-runtime" data-diagram-runtime>${opts.diagramJS}</script>\n`
      : "") +
    (hasReadonlyRuntime
      ? `${opts.standaloneReadingMap ? "" : monacoBlob}<script data-symbol-base="./" data-monaco-inline="1">${opts.readonlyRuntime!.runtime.replace(/<\/script/giu, "<\\/script")}</script>\n`
      : "") +
    `</body>\n` +
    `</html>\n`;
  if (opts.nativeContent) return opts.deferPageVersion ? html : stampPageVersion(html);
  let article: unknown;
  let searchProjection: unknown;
  let reviewWindowAbsent = false;
  const searched = timed("pageSearchPreparationMs", () =>
    prepareSearchHtml(html, {
      measure: opts.onTiming ? timed : null,
      compiledArticle,
      articleCacheKey: opts.reuseParsedArticle ? opts.currentSlug : null,
      presentationPatch: opts.presentationPatch,
      onPresentationPatch: ({ reviewWindowAbsent: absent }) => {
        reviewWindowAbsent = absent;
        opts.onTiming?.("pagePresentationPatchHits", 1);
      },
      onPresentationPlanReuse: opts.onTiming ? () => opts.onTiming?.("pagePresentationPlanReused", 1) : null,
      onArticle:
        opts.onArticle || opts.standaloneReadingMap
          ? (value: unknown) => {
              article = value;
            }
          : null,
      onProjection: opts.onSearchProjection
        ? (value: unknown) => {
            searchProjection = value;
          }
        : null,
      // The callback is delivered only when the later window/version pass has
      // left this page untouched. The shard pass then verifies page identity
      // instead of hashing the same large article a second time.
      deferArticleDigest: Boolean(opts.onArticle && opts.deferPageVersion),
      deferSearchSeed: Boolean(
        opts.deferSearchSeed && opts.onArticle && !html.includes('<div class="rd-body">'),
      ),
    }),
  );
  // A verified plain-text substitution cannot introduce an HTML review window.
  // The previous presentation was scanned once when it entered the cache.
  const windowed = reviewWindowAbsent
    ? searched
    : timed("pageReviewWindowsMs", () =>
        prepareDiffWindows(searched, { budgetBytes: opts.pageTransform?.contentShardBudgetBytes }),
      );
  if (reviewWindowAbsent) opts.onTiming?.("pageReviewWindowsProofHits", 1);
  const stamped = opts.deferPageVersion
    ? windowed
    : timed("pageVersionStampMs", () => stampPageVersion(windowed));
  if (windowed === searched) {
    if (article && typeof article === "object") opts.onArticle?.({ ...article, pageHtml: stamped });
    if (searchProjection) opts.onSearchProjection?.({ projection: searchProjection, pageHtml: stamped });
  }
  if (opts.standaloneReadingMap) {
    const mapped = prepareStandaloneReadingMap(
      stamped,
      article && windowed === searched ? { ...(article as object), pageHtml: stamped } : null,
      {
        ...(opts.pageTransform
          ? {
              budgetBytes: opts.pageTransform.contentShardBudgetBytes,
              minShardBytes: opts.pageTransform.contentShardMinBytes,
            }
          : {}),
        minimap: opts.minimap !== false,
      },
    );
    const entry = placeReaderEntry(mapped, opts.clientJS, mapRuntime);
    const at = entry.lastIndexOf("</body>");
    const ready = monacoBlob && at >= 0 ? entry.slice(0, at) + monacoBlob + entry.slice(at) : entry;
    return opts.deferPageVersion ? ready : stampPageVersion(ready);
  }
  return stamped;
}
