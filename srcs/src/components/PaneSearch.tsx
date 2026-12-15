/** Shared static shell for directory filtering and global retrieval. */
export function PaneSearch({ side, title }: { side: "left" | "right"; title: string }) {
  const left = side === "left";
  return (
    <div className="pane-search-morph" data-pane-search-shell={side} data-search-state="closed">
      <svg className="pane-search-icon" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="8.6" cy="8.6" r="5.4" />
        <path d="m12.8 12.8 4.2 4.2" />
      </svg>
      <button
        type="button"
        className={`${left ? "pane-search-toggle" : "gs-toggle"} pane-search-launcher`}
        data-pane={left ? "left" : undefined}
        data-gs-toggle={left ? undefined : ""}
        aria-label={title}
        title={title}
        aria-expanded="false"
        aria-controls={`pane-search-editor-${side}`}
      >
        <span>搜索</span>
      </button>
      <div className="pane-search-editor" id={`pane-search-editor-${side}`} data-search-editor inert>
        <input
          type="search"
          id={left ? undefined : "gs-input"}
          data-pane-input={left ? "left" : undefined}
          aria-label={title}
          placeholder={left ? "搜索本章目录…" : "搜索文档正文…"}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="button" data-search-clear title="清空查询" aria-label="清空查询">
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="m6 6 8 8m0-8-8 8" />
          </svg>
        </button>
        <button type="button" data-search-close title="收起搜索（Esc）" aria-label="收起搜索">
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="m11 5-5 5 5 5m-5-5h10" />
          </svg>
        </button>
      </div>
    </div>
  );
}
