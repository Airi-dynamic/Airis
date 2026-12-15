import { airisAuthor, airisRepository } from "../shared/reader/credit.mjs";
import { bootCopy } from "../shared/reader/boot-copy";
/**
 * AppShell —— 纯展示组件（服务端渲染，零客户端 React）。
 *
 * 单文件产物约束：React 水合岛依赖外链 _astro/*.js chunk，无法单 HTML 化。
 * 因此 React/TSX 只作为静态模板语言使用；全部交互（主题/侧栏/拖动/
 * scrollspy/识别框）在 src/client/app.ts，构建后由 postbuild 脚本
 * esbuild 打包并内联进每页的 <script>。
 *
 * 交互脚本通过 id/class 钩子接管本组件输出的 DOM——两边的契约见
 * src/client/app.ts 顶部注释。
 */
import type { ReactNode } from "react";
import { SHORTCUTS, INPUT_KEYS, SHORTCUT_HELP, shortcutLabel } from "../client/reader/shortcuts";
import { PaneSearch } from "./PaneSearch";
import { TerminalBrand, TerminalFrame, TerminalThemeSheet } from "./TerminalFrame";
import { portalProfile } from "../../scripts/portal/portal-profile.mjs";
import { terminalWidth } from "../shared/terminal/terminal-table";

import { SettingsIcon } from "./SettingsIcon";
import { presentation } from "../shared/reader/reader-presentation";
import { ReaderBackdrop, ReaderBrand } from "../shared/reader/reader-brand";

/** 顶栏左上角那一块：本文档讲的是哪个仓库的哪一版。
 *
 * 字段都在配置期由 srcs/scripts/portal/portal-identity.mjs 算好：渲染期只负责显示，
 * 不再自己拼字符串 —— Astro 与 React 是两条渲染路径，各自拼一次就有两个格式实现。
 *
 * 本页产物版本由 HTML 的 data-page-version 决定，源码仓库身份单独显示。
 */
export interface PortalIdentity {
  /** 品牌名（配置里的 portal.brand），由站点配置决定。 */
  brandName: string;
  /** 品牌对应的 GitLab 仓库地址；点击在新标签页打开。 */
  brandUrl: string;
  historyUrl?: string;
  /** 仓库标识 + 提交号短号，如 group/project@b688b9ed。 */
  originTag: string;
  /** 本项目仓库的 originTag/historyUrl 不含动态提交号。 */
  liveRevision?: boolean;
}

export interface AppShellProps {
  chapterTitle: string;
  collection?: string | null;
  documentPath: string;
  sourceDigest: string;
  logoUrl: string;
  mascotUrl: string;
  searchIndexUrl: string;
  searchLocalIndexUrl?: string;
  searchSiteIndexUrl?: string;
  tocMinDepth: number;
  tocMaxDepth: number;
  identity: PortalIdentity;
  showCredit?: boolean;
  releaseUrl?: string;
  releaseFallbackUrl?: string;
  portalUrl?: string;
  leftPane?: ReactNode;
  rightPane?: ReactNode;
  readerSettings: ReactNode;
  bookmarkCacheCapacity: string | number;
  bootHeartbeatScript: string;
  children?: ReactNode;
}

export default function AppShell({
  chapterTitle,
  collection,
  documentPath,
  sourceDigest,
  logoUrl,
  mascotUrl,
  searchIndexUrl,
  searchLocalIndexUrl,
  searchSiteIndexUrl,
  tocMinDepth,
  tocMaxDepth,
  identity,
  showCredit = true,
  releaseUrl,
  releaseFallbackUrl,
  portalUrl,
  leftPane,
  rightPane,
  readerSettings,
  bookmarkCacheCapacity,
  bootHeartbeatScript,
  children,
}: AppShellProps) {
  const collectionName = collection || "docs";
  const { showBreadcrumbTitle, searchOptions, outlineDepth } = presentation;
  const initialDepth = Math.min(tocMaxDepth, Math.max(tocMinDepth, outlineDepth ?? tocMaxDepth));
  const openCommand = `xdg-open ${JSON.stringify(documentPath)}`;
  const siteBase = portalUrl?.replace(/[^/]+$/u, "") || "./";
  return (
    <>
      <noscript>
        <style>{`.boot-screen { display: none !important; }`}</style>
      </noscript>
      <div className="progress" id="progress" />
      {/* 首屏提示必须由服务端直接输出：超长单文件仍在解析 HTML、或主线程正
          在装配交互时，客户端脚本还来不及自行创建任何反馈。 */}
      <TerminalThemeSheet id="boot-terminal" />
      <dialog className="boot-screen" id="boot-screen" aria-label="文档加载终端">
        <TerminalFrame
          id="boot-terminal"
          className="boot-terminal"
          label="文档加载终端"
          outputId="boot-output"
          outputLabel="文档装载日志"
          channel={<span>{documentPath}</span>}
          metrics={[
            {
              label: "APP",
              className: "header-activity",
              value: <span id="boot-header-stage">loader</span>,
            },
            {
              label: "THEME",
              value: <span data-terminal-theme-label="">linux</span>,
            },
            {
              label: "TIME",
              className: "header-clock",
              value: <time data-terminal-clock="">--:--:--.---</time>,
            },
          ]}
          footer={
            <label className="terminal-command boot-command-line" id="boot-cursor-line">
              <span className="terminal-prompt">
                <span className="prompt-user">{portalProfile.prompt}</span>
                <span className="prompt-colon">:</span>
                <span className="prompt-path">{portalProfile.docRoot}</span>
                <span className="prompt-mark">$</span>
              </span>
              <input
                id="boot-command-input"
                aria-label="当前文档加载命令"
                value={openCommand}
                size={terminalWidth(openCommand)}
                readOnly
                tabIndex={-1}
              />
              <span className="boot-command-cursor" aria-hidden="true">
                █
              </span>
            </label>
          }
        >
          <TerminalBrand />
          <code className="boot-output-line boot-runtime-title">
            AIRI DOCS-LOADER{" "}
            <span
              id="boot-version"
              data-release-url={releaseUrl}
              data-release-fallback-url={releaseFallbackUrl}
            />
          </code>
          <code className="boot-output-line">
            document <span className="boot-object">{documentPath}</span>
          </code>
          <code className="boot-output-line">
            title <span className="boot-object">{bootCopy.title || chapterTitle}</span>
          </code>
          <code className="boot-output-line">sha256 {sourceDigest.slice(0, 12)}</code>
          <span id="boot-live-message" hidden />
          <code className="boot-output-line boot-progress-line" id="boot-progress-line" aria-live="off">
            <span id="boot-progress-bar">…</span> <span id="boot-progress-stage">{bootCopy.parsing}</span>{" "}
            <time id="boot-elapsed">00:00.000</time>
          </code>
        </TerminalFrame>
      </dialog>
      <script dangerouslySetInnerHTML={{ __html: bootHeartbeatScript }} />
      <div className="zoom-hud" id="zoom-hud" role="status" aria-live="polite">
        100%
      </div>

      <header className="topbar" id="topbar">
        <div className="tb-brand">
          {ReaderBrand ? (
            <ReaderBrand siteBase={siteBase} />
          ) : (
            <a
              className="tb-brand-link"
              href={identity.brandUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={`${collectionName}：${identity.brandUrl}`}
            >
              <img className="logo" id="logo" src={logoUrl} alt="" />
              <span className="tb-wordmark">{identity.brandName || collectionName}</span>
            </a>
          )}
          <span
            className="reader-version tb-version"
            id="tb-version"
            data-release-url={releaseUrl}
            data-release-fallback-url={releaseFallbackUrl}
          />
          {!ReaderBrand && (
            <a
              className="reader-origin"
              href={identity.historyUrl || identity.brandUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="当前源码版本的提交历史"
              data-live-revision={identity.liveRevision ? "" : undefined}
            >
              {identity.originTag}
            </a>
          )}
        </div>

        <nav className="tb-crumb" id="tb-crumb" aria-label="当前位置">
          <span className="tb-crumb-track" id="tb-crumb-track">
            {showBreadcrumbTitle && <span className="crumb-ch">{chapterTitle}</span>}
            <span id="crumb-trail" />
          </span>
          <span className="tb-crumb-full" id="tb-crumb-full" role="tooltip" />
        </nav>

        {/* 页内搜索 */}
        <div
          className={searchOptions ? "tb-search" : "tb-search tb-search-compact"}
          id="search-box"
          data-search-state="closed"
        >
          <button
            className="ts-launcher"
            id="search-open"
            type="button"
            aria-expanded="false"
            aria-controls="search-input"
            title="搜索本章"
            aria-label="展开本章搜索"
          >
            <svg className="ts-icon" viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="8.6" cy="8.6" r="5.4" />
              <line x1="12.8" y1="12.8" x2="17" y2="17" />
            </svg>
          </button>
          <input
            id="search-input"
            type="search"
            placeholder="搜索本章…"
            autoComplete="off"
            spellCheck={false}
          />
          <div className="search-tools">
            {searchOptions && (
              <>
                <div id="page-search-options" />
                <button
                  className="ts-folded"
                  id="search-folded"
                  type="button"
                  aria-pressed="false"
                  aria-label="同时搜索折叠内容"
                  title="同时搜索代码上下文和其他已折叠的正文"
                >
                  <svg className="ts-folded-icon" viewBox="0 0 20 20" aria-hidden="true">
                    <path d="M3.5 5.2h10M3.5 9.8h7.2M3.5 14.4h10" />
                    <path d="m13 8 2.4 2.4L17.8 8" />
                  </svg>
                  <span className="ts-folded-label">折叠区</span>
                  <i className="ts-folded-state" aria-hidden="true" />
                </button>
              </>
            )}
            <span className="ts-count" id="search-count" />
            <button
              className="ts-btn ts-return"
              id="search-return"
              title="回到搜索前的位置"
              aria-label="回到搜索前的位置"
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M4 9h9a3.5 3.5 0 0 1 0 7H8" />
                <path d="M7 5.5 3.5 9 7 12.5" />
              </svg>
            </button>
            <button
              className="ts-btn"
              id="search-prev"
              title={`上一个 (${shortcutLabel(INPUT_KEYS.prev)} / ${shortcutLabel(INPUT_KEYS.prevLine)})`}
              aria-label="上一个结果"
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M5 12.5 10 7.5l5 5" />
              </svg>
            </button>
            <button
              className="ts-btn"
              id="search-next"
              title={`下一个 (${shortcutLabel(INPUT_KEYS.next)} / ${shortcutLabel(INPUT_KEYS.nextLine)})`}
              aria-label="下一个结果"
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M5 7.5 10 12.5l5-5" />
              </svg>
            </button>
          </div>
        </div>

        <div className="tb-actions">
          {portalUrl && (
            <a
              className="tb-btn"
              id="btn-cli"
              href={portalUrl}
              title="返回 CLI 入口"
              aria-label="返回 CLI 入口"
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
                <path d="m6 7 3 3-3 3M11 13h3" />
              </svg>
              <span className="tb-action-label">CLI</span>
            </a>
          )}
          <button
            className="tb-btn tb-search-mobile"
            id="btn-search-mobile"
            title="搜索本章"
            aria-label="打开页内搜索"
            aria-pressed="false"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="8.6" cy="8.6" r="5.4" />
              <line x1="12.8" y1="12.8" x2="17" y2="17" />
            </svg>
          </button>
          <button
            className="tb-btn"
            id="btn-left"
            title={`本章目录（${shortcutLabel(SHORTCUTS.toggleLeftPane)}）`}
            aria-label="切换左侧目录栏"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
              <line x1="7.6" y1="3.5" x2="7.6" y2="16.5" />
              <line x1="4.6" y1="6.6" x2="5.8" y2="6.6" />
              <line x1="4.6" y1="9.2" x2="5.8" y2="9.2" />
            </svg>
            <span className="tb-action-label">目录</span>
          </button>
          <button
            className="tb-btn"
            id="btn-bookmarks"
            type="button"
            aria-label="书签"
            aria-controls="bookmark-cache"
            aria-expanded="false"
            hidden
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M5.5 3h9v14L10 13.6 5.5 17z" />
            </svg>
            <span className="tb-action-label">书签</span>
          </button>
          <button
            className="tb-btn"
            id="btn-right"
            title={`全部文档（${shortcutLabel(SHORTCUTS.toggleRightPane)}）`}
            aria-label="切换右侧文档栏"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
              <line x1="12.4" y1="3.5" x2="12.4" y2="16.5" />
              <line x1="14.2" y1="6.6" x2="15.4" y2="6.6" />
              <line x1="14.2" y1="9.2" x2="15.4" y2="9.2" />
            </svg>
            <span className="tb-action-label">文档</span>
          </button>
          <button
            className="tb-btn"
            id="btn-theme"
            title={`切换深浅色（${shortcutLabel(SHORTCUTS.toggleTheme)}）`}
            aria-label="切换深浅色主题"
          >
            <svg className="icon-moon" viewBox="0 0 20 20" aria-hidden="true">
              <path d="M16.4 12.2A6.8 6.8 0 0 1 7.8 3.6a6.9 6.9 0 1 0 8.6 8.6Z" />
            </svg>
            <svg className="icon-sun" viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r="3.4" />
              <path d="M10 1.8v2M10 16.2v2M1.8 10h2M16.2 10h2M4.2 4.2l1.4 1.4M14.4 14.4l1.4 1.4M15.8 4.2l-1.4 1.4M5.6 14.4l-1.4 1.4" />
            </svg>
          </button>
          <div className="tb-display">
            <button
              className="tb-btn"
              id="btn-display"
              title="阅读设置"
              aria-label="阅读设置"
              aria-expanded="false"
              aria-controls="reader-settings"
              aria-haspopup="dialog"
            >
              <SettingsIcon />
              <span className="tb-action-label">设置</span>
            </button>
            {readerSettings}
          </div>
          {/* 快捷键速查：纯 CSS hover 弹出，无需脚本 */}
          <div className="tb-help">
            <button className="tb-btn" title="快捷键" aria-label="快捷键速查">
              <span className="reader-help-icon" aria-hidden="true" />
            </button>
            <div className="tb-help-pop reader-help-panel" role="tooltip">
              <div className="hp-title">快捷键</div>
              <dl>
                {SHORTCUT_HELP.filter((row) => presentation.sectionControls || !row.sectionControl).map(
                  (row) => (
                    <div key={row.desc} id={row.id}>
                      <dt>{row.plain ? row.keys : <kbd>{row.keys}</kbd>}</dt>
                      <dd>{row.desc}</dd>
                    </div>
                  ),
                )}
              </dl>
            </div>
          </div>{" "}
          <button className="tb-btn" id="btn-hide" title="收起标题栏" aria-label="收起标题栏">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M5 12.5 10 7.5l5 5" />
            </svg>
          </button>
        </div>
      </header>

      <button className="tb-restore" id="tb-restore" title="展开标题栏" aria-label="展开标题栏">
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M5 7.5 10 12.5l5-5" />
        </svg>
      </button>

      <div className="app" id="app">
        <aside className="pane left" id="pane-left" aria-label="本章目录">
          <div className="pane-head-group">
            <div className="pane-title pane-title-toc">
              {presentation.outlineSearch !== false && (
                <PaneSearch
                  side="left"
                  title={`${presentation.sectionControls ? "在本章目录中搜索章节与源码标记" : "搜索目录"}（${shortcutLabel(SHORTCUTS.tocTitleSearch)}）`}
                />
              )}
              <label
                className="toc-depth-control"
                htmlFor="toc-depth"
                hidden={tocMinDepth === tocMaxDepth}
                title={presentation.outlineControlsBody ? "折叠或展开章节及正文" : "折叠或展开目录层级"}
              >
                <svg
                  className="toc-depth-icon"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  aria-hidden="true"
                >
                  <path d="M2 3h12M4 7h10M6 11h8M2 5v7h2" />
                </svg>
                <input
                  id="toc-depth"
                  data-range-mode="discrete"
                  aria-label="章节展开深度"
                  type="range"
                  step="1"
                  min={tocMinDepth}
                  max={tocMaxDepth}
                  defaultValue={initialDepth}
                />
                <output id="toc-depth-value">H{initialDepth}</output>
              </label>
            </div>
            {presentation.outlineSearch !== false && (
              <div className="pane-search pane-search-options" data-pane="left" hidden />
            )}
          </div>
          {leftPane}
          <section className="bookmark-cache" id="bookmark-cache" hidden aria-label="书签缓存">
            <header className="bookmark-cache-head">
              <span className="bookmark-cache-title">
                <i aria-hidden="true" />
                书签缓存{" "}
                <output className="bookmark-count" id="bookmark-count">
                  0
                </output>
              </span>
              <span className="bookmark-capacity-label">
                容量 <output id="bookmark-capacity-value">{bookmarkCacheCapacity}</output>
              </span>
              <button
                id="bookmark-capacity-down"
                type="button"
                title="减少书签容量"
                aria-label="减少书签容量"
              >
                −
              </button>
              <button id="bookmark-capacity-up" type="button" title="增加书签容量" aria-label="增加书签容量">
                ＋
              </button>
              <button
                id="bookmark-clear"
                className="bookmark-clear"
                type="button"
                title="清空全部书签"
                aria-label="清空全部书签"
              >
                清空
              </button>
            </header>
            <div className="bookmark-cache-actions">
              <button
                className="bookmark-history-return"
                id="btn-bookmark-return"
                type="button"
                title={`逐级返回书签跳转前的位置（${shortcutLabel(SHORTCUTS.returnBookmark)}）`}
                aria-label="返回上一个书签跳转位置"
                disabled
              >
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M7.2 5 3.4 8.8l3.8 3.8" />
                  <path d="M4 8.8h7.2a4.4 4.4 0 0 1 0 8.8H9" />
                </svg>
                <span>返回上一个跳转位置</span>
                <output id="bookmark-return-count" aria-label="可返回层数">
                  0
                </output>
              </button>
            </div>
            <ol className="bookmark-list" id="bookmark-list" aria-live="polite" />
            <div className="bookmark-empty" id="bookmark-empty">
              <b>尚未保存书签</b>
              <small>在正文元素上点击鼠标中键即可锁定并保存</small>
            </div>
          </section>
          {showCredit && (
            <footer className="airis-credit">
              <a href={airisRepository} target="_blank" rel="noreferrer">
                Airis
              </a>
              <span>by</span>
              <a href={airisAuthor} target="_blank" rel="noreferrer">
                Airi
              </a>
            </footer>
          )}
        </aside>

        <div
          className="divider"
          id="div-left"
          data-side="left"
          role="separator"
          aria-orientation="vertical"
          title="拖动调整 · 点击折叠/展开"
        >
          <div className="handle reader-sash" data-sash-axis="vertical" aria-hidden="true">
            <span className="reader-sash-grip" />
          </div>
        </div>

        <main className="content-wrap" id="content-wrap" data-reader-surface="document">
          {/* 漏光与扫描线的宿主：必须是没有元素后代的独立层。栏宽已注册成
              inherits:false，伪元素不会从宿主继承它，所以这两层读的是写在
              本元素上的 --deco-left-w（app.ts 的 render()）。 */}
          <div className="wrap-deco" id="wrap-deco" aria-hidden="true" />
          <div className="mascot-backdrop" id="mascot-backdrop" aria-hidden="true">
            {ReaderBackdrop ? <ReaderBackdrop siteBase={siteBase} /> : <img src={mascotUrl} alt="" />}
          </div>
          <article className="content">{children}</article>
        </main>

        <div id="reading-map" className="reading-map" aria-label="周边正文概览">
          <canvas
            tabIndex={0}
            role="navigation"
            aria-label="正文微缩图；点击定位，方向键滚动"
            title="周边正文形态 · 细轨表示全篇位置"
          />
        </div>
        <button id="right-edge" className="right-edge" aria-label="展开全部文档与搜索" tabIndex={-1} />
        <div
          className="divider"
          id="div-right"
          data-side="right"
          role="separator"
          aria-orientation="vertical"
          title="拖动调整 · 点击折叠/展开"
        >
          <div className="handle reader-sash" data-sash-axis="vertical" aria-hidden="true">
            <span className="reader-sash-grip" />
          </div>
        </div>

        <aside
          className="pane right collapsed"
          id="pane-right"
          aria-label="全部文档"
          aria-hidden="true"
          inert={true}
        >
          <div className="pane-head-group">
            <div className="pane-title pane-title-right">
              <PaneSearch
                side="right"
                title={`搜索全部文档正文（${shortcutLabel(SHORTCUTS.globalSearch)}）`}
              />
            </div>
            <div className="gs-search-controls" data-gs-controls hidden>
              <span className="gs-count" id="gs-count" />
            </div>
          </div>
          <div
            className="gs-pane"
            data-gs-pane
            data-search-index-url={searchIndexUrl}
            data-search-local-index-url={searchLocalIndexUrl}
            data-search-site-index-url={searchSiteIndexUrl}
            hidden
          >
            <div
              data-reader-surface="right"
              className="gs-results"
              id="gs-results"
              role="listbox"
              aria-label="全局搜索结果"
            />
            <div className="gs-foot" id="gs-foot">
              输入关键词搜索文档
            </div>
          </div>
          {rightPane}
        </aside>
      </div>

      <button className="reader-touch-bookmark" id="btn-reticle-save-bookmark" type="button" hidden>
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M5 3h8v14l-4-3-4 3zM13 7h5m-2.5-2.5v5" />
        </svg>
        <span aria-live="polite">保存书签</span>
      </button>

      {/* 识别框四角到正文区域四角的轻量辅助连线（交互脚本控制端点） */}
      <svg className="reticle-links boot-held" id="reticle-links" aria-hidden="true">
        <path data-reticle-link-path="corners" />
      </svg>

      {/* 锁定目标完全离开正文可视区时，贴在正文上/下缘提示目标方向。 */}
      <div className="reticle-edge-indicator" id="reticle-edge-indicator" aria-hidden="true" />

      {/* CV 识别框（交互脚本控制） */}
      <div className="reticle boot-held" id="reticle" aria-hidden="true">
        <span className="cv-motion-skin" aria-hidden="true">
          <i className="rt-frame" />
          <i className="rt-c rt-tl" />
          <i className="rt-c rt-tr" />
          <i className="rt-c rt-bl" />
          <i className="rt-c rt-br" />
        </span>
        <span className="rt-label" id="rt-label" />
        <svg className="rt-callout" id="rt-callout" aria-hidden="true">
          <path id="rt-callout-top-path" />
          <path id="rt-callout-path" />
        </svg>
        <span className="rt-status" id="rt-status">
          AREA SCAN
        </span>
      </div>
    </>
  );
}
