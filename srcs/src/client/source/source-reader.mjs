import { activateReadingSurface } from "../reader/reader-surface.ts";
import {
  captureReaderLocation,
  restoreReaderLocation,
  readerHistory,
  readerHistoryEntryId,
} from "../reader/reader-workspace.ts";
import { readerGeometry } from "../reading/layout/reader-geometry.ts";
import { revealHistoryStep } from "../reader/navigation/peek-document-reveal.mjs";
import { isSourceViewState } from "./source-view-state.mjs";
import { SourceVisitHistory } from "./history/source-visit-history.mjs";
import { sourceReferenceViewKey } from "./history/source-reference-visits.mjs";
import { readingExperienceAction } from "../reading/reading-experience.ts";

const marker = "&airi-source=";
export function sourceFragment(binding, anchor = location.hash) {
  const {
    index,
    variant,
    location: { file, start, end },
  } = binding;
  return (
    (anchor.split(marker)[0] || "#") +
    marker +
    encodeURIComponent(JSON.stringify({ index, variant, location: { file, start, end } }))
  );
}
export function sourceFragmentBinding(hash = location.hash) {
  const at = hash.indexOf(marker);
  if (at < 0) return null;
  try {
    return JSON.parse(decodeURIComponent(hash.slice(at + marker.length)));
  } catch {
    return null;
  }
}

/** A standalone source route. Ordinary visits keep only the reading window;
 * full-model compatibility is an explicit advanced-feature request. */
export function createSourceReader({ monaco, query, bind, closePeek, acquireSource, loadWindow, readCopy }) {
  let shell,
    editor,
    bindings,
    workspace,
    mapContainer,
    version = 0,
    opened = false,
    disposed = false,
    returnFocus,
    returnLocation,
    returnHash;
  let release, title, trail, status, back, forward, presentationStyle, loading, session, completeButton;
  let restoreFocus, documentReturn;
  const history = new SourceVisitHistory(monaco);
  let travelling;
  const cancelTravel = () => {
    travelling?.controller.abort();
    travelling = undefined;
  };
  const cancelPendingOpen = () => {
    if (!loading && !travelling) return;
    cancelTravel();
    version++;
    loading?.abort();
    loading = null;
  };
  const documentNavigation = (event) => {
    if (event.detail.active) cancelPendingOpen();
  };
  // Navigation results may carry ranges/previews that the source URL does not
  // encode. Compare its immutable identity and file position, not those extras.
  const bindingKey = (binding) =>
    binding &&
    JSON.stringify([
      binding.index?.hash,
      binding.index?.data,
      binding.index?.bytes,
      binding.variant ?? null,
      binding.location?.file,
      binding.location?.start,
      binding.location?.end,
    ]);
  const sameBinding = (left, right) => Boolean(left && right && bindingKey(left) === bindingKey(right));
  let article,
    articleWasInert = false;
  const tabs = () => globalThis.__airiSourceWorkspace;
  const captureView = () => (opened ? session?.capture() : null);
  const captureBookmark = (target) => {
    const host = editor?.getDomNode();
    if (!opened || !session?.lease || !host?.contains(target)) return null;
    const rect = host.getBoundingClientRect(),
      targetRect = target.getBoundingClientRect(),
      layout = editor.getLayoutInfo(),
      left = Math.max(targetRect.left, rect.left + layout.contentLeft),
      right = Math.min(
        targetRect.right,
        rect.left + layout.contentLeft + layout.contentWidth,
        layout.minimap.minimapWidth ? rect.left + layout.minimap.minimapLeft : Infinity,
      ),
      top = Math.max(targetRect.top, rect.top),
      bottom = Math.min(targetRect.bottom, rect.bottom - layout.horizontalScrollbarHeight);
    if (right <= left || bottom <= top) return null;
    const position = editor.getTargetAtClientPoint((left + right) / 2, (top + bottom) / 2)?.position;
    if (!position) return null;
    const captured = session.capture({ anchorLine: position.lineNumber, preferVisibleCaret: false });
    if (!captured) return null;
    const {
      index,
      variant,
      location: { file },
    } = session.link.binding;
    return {
      binding: { index, variant, location: { file, start: captured.anchor, end: captured.anchor } },
      viewState: {
        ...captured,
        selections: [{ start: captured.anchor, end: captured.anchor }],
        sourceMatches: undefined,
        sourceMatchBounds: undefined,
      },
      file,
      line: session.lease.firstLine + position.lineNumber - 1,
    };
  };
  const report = (message) => {
    status.textContent = message || history.current?.link.sourceNotice || "";
    status.hidden = !status.textContent;
  };
  async function completeView() {
    if (!opened || !session || history.current?.link.completeSource) return;
    const state = editor.getContribution("editor.contrib.findController").getState();
    const findState = {
      searchString: state.searchString,
      isRegex: state.isRegex,
      matchCase: state.matchCase,
      wholeWord: state.wholeWord,
      isRevealed: state.isRevealed,
    };
    const link = {
      ...history.current.link,
      completeSource: true,
      workspaceViewState: captureView(),
      sourceFindState: findState,
      sourceSearchScope: session.find?.captureScope(),
    };
    await open(link, null, false, "replace");
  }
  function layout() {
    if (!opened || !shell) return;
    const geometry = tabs()?.geometry() ?? readerGeometry();
    const workspace = geometry.workspace ?? geometry.content;
    shell.style.inset = `${geometry.top}px 6px 0 ${workspace.left}px`;
    shell.style.width = "auto";
    shell.style.height = "auto";
    editor?.layout();
    const map = editor?.getLayoutInfo().minimap;
    const rect = editor?.getDomNode()?.getBoundingClientRect();
    if (map && rect)
      dispatchEvent(
        new CustomEvent("airi:source-minimap", {
          detail: {
            left: rect.left + map.minimapLeft,
            top: rect.top,
            width: map.minimapWidth,
            height: rect.height,
          },
        }),
      );
  }
  function button(label, icon, action) {
    const node = document.createElement("button");
    node.type = "button";
    node.title = label;
    node.setAttribute("aria-label", label);
    node.innerHTML = `<span class="codicon codicon-${icon}" aria-hidden="true"></span>`;
    node.addEventListener("click", action);
    return node;
  }
  function mount(record) {
    if (opened) return;
    globalThis.__airiWorkspace?.save();
    returnFocus = document.activeElement;
    returnLocation = captureReaderLocation();
    returnHash = location.hash.split(marker)[0];
    restoreFocus = record
      ? () => {
          if (record.returnFocus?.isConnected) record.returnFocus.focus({ preventScroll: true });
          else if (!record.disposed) record.editor.focus();
        }
      : () => {
          if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
        };
    release = record?.hold?.();
    // Keep one detached, model-free editor between visits. Rebuilding Monaco
    // contributions and shadow styles on every close dominates warm navigation.
    // Active source/model leases and document focus still belong to each visit.
    if (!shell) {
      shell = document.createElement("section");
      shell.className = "airi-source-reader";
      shell.setAttribute("role", "tabpanel");
      shell.dataset.readerSurface = "source";
      shell.dataset.readerCodeExclude = "";
      shell.setAttribute("aria-label", "源码工作区");
      shell.setAttribute("aria-keyshortcuts", "Escape");
      const style = document.createElement("style");
      presentationStyle = style;
      style.dataset.airiSourceReaderStyle = "";
      style.textContent = `.airi-source-reader{position:fixed;inset:0;z-index:var(--layer-source-reader,32);display:flex;flex-direction:column;background:var(--bg-code,#1f1f1f);color:var(--text,#d5d9dc);font:13px/1.5 var(--reader-mono,monospace);text-align:left}.airi-source-reader > header{display:flex;align-items:center;gap:8px;padding:8px 16px;border-bottom:1px solid var(--border-light,#343c43);background:var(--bg-surface,#181b1e)}.airi-source-reader > header button{display:inline-flex;align-items:center;justify-content:center;min-width:32px;min-height:32px;border:1px solid transparent;border-radius:0;background:transparent;color:inherit;cursor:pointer}.airi-source-reader > header button:hover{background:var(--accent-soft,#4a2433)}.airi-source-reader > header button:focus-visible{outline:2px solid var(--accent,#fb7299)}.airi-source-reader > header button:disabled{opacity:.35;cursor:default}.airi-source-heading{display:flex;flex:1;min-width:0;align-items:center;gap:12px}.airi-source-reader .airi-source-title{flex:0 1 auto;min-width:80px;max-width:38%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.airi-source-trail{display:flex;flex:1;min-width:0;gap:4px;margin:0;padding:0;overflow-x:auto;list-style:none;scrollbar-width:none}.airi-source-trail li{display:flex;flex:none;align-items:center}.airi-source-trail li+li:before{content:"›";opacity:.5;margin-right:4px}.airi-source-trail button{min-width:0;max-width:220px;min-height:26px;padding:2px 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-secondary,#a3aeb7)}.airi-source-trail button[aria-current=step]{background:var(--accent-soft,#4a2433);color:inherit}.airi-source-editor{flex:1;min-height:0}.airi-source-status{padding:8px 16px;color:var(--text-secondary,#a3aeb7)}@media(max-width:760px){.airi-source-reader > header{gap:2px;padding:6px}.airi-source-heading{display:block}.airi-source-reader .airi-source-title{display:none}.airi-source-trail button{max-width:140px;font-size:11px}}`;
      style.textContent += `
      .airi-source-reader > header{box-sizing:border-box;min-height:48px;padding:6px 12px;gap:4px}
      .airi-source-reader > header button{flex:none;min-width:32px;height:32px;padding:0 6px;border:0;line-height:1}
      .airi-source-reader > header button .codicon{display:block;width:16px;height:16px;font-size:16px;line-height:16px}
      .airi-source-reader .airi-source-heading{gap:16px;align-self:stretch;align-items:center;overflow:hidden}
      .airi-source-reader .airi-source-title{font-weight:600;line-height:24px}
      .airi-source-reader .airi-source-trail{align-items:center;align-self:stretch;border:0;scrollbar-width:none;overscroll-behavior-x:contain}
      .airi-source-trail::-webkit-scrollbar{display:none;width:0;height:0}
      .airi-source-reader .airi-source-trail button{padding:0 8px;height:32px;max-width:240px;line-height:24px}
      .airi-source-status[hidden]{display:none}
    `;
      const bar = document.createElement("header");
      style.textContent +=
        "\n.airi-source-reader{margin:0;padding:0;border:0;max-width:none;max-height:none;width:100vw;height:100dvh;box-sizing:border-box}";
      style.textContent += "\n.airi-source-suppressed{visibility:hidden!important;opacity:0!important}";
      back = button("返回上一处源码（Alt+←）", "arrow-left", () => travel(-1));
      forward = button("前进到下一处源码（Alt+→）", "arrow-right", () => travel(1));
      const heading = document.createElement("div");
      heading.className = "airi-source-heading";
      title = document.createElement("div");
      title.className = "airi-source-title";
      trail = document.createElement("ol");
      trail.className = "airi-source-trail";
      trail.setAttribute("aria-label", "源码跳转历史");
      heading.append(title, trail);
      completeButton = button("完整文件视图（正则）", "file-code", () => {
        void completeView();
      });
      bar.append(
        button("返回文档（Escape）", "close", () => close()),
        back,
        forward,
        button("查找完整源码", "search", () => {
          editor.focus();
          void editor.getAction("actions.find")?.run();
        }),
        button("转到源码行/列（Ctrl+G）", "go-to-file", () => {
          editor.focus();
          void editor.getAction("airi.gotoSourcePosition")?.run();
        }),
        completeButton,
        heading,
      );
      const host = document.createElement("div");
      host.className = "airi-source-editor";
      status = document.createElement("div");
      status.className = "airi-source-status";
      status.setAttribute("role", "status");
      workspace = document.createElement("div");
      workspace.className = "airi-source-workspace";
      workspace.style.cssText = "display:flex;flex:1;min-height:0;min-width:0";
      mapContainer = document.createElement("div");
      mapContainer.style.cssText = "position:relative;display:flex;flex:1;min-height:0;min-width:0";
      mapContainer.append(host);
      workspace.append(mapContainer);
      host.style.minWidth = "0";
      // A stylesheet added/removed with the dialog invalidates styles throughout
      // a long document. Keep this owned sheet attached across reader visits.
      document.head.append(style);
      shell.append(bar, status, workspace);
      document.body.append(shell);
      editor = monaco.editor.create(host, {
        ...globalThis.__AIRI_READONLY_EDITOR_OPTIONS__("source"),
        model: null,
        readOnly: true,
        domReadOnly: true,
        automaticLayout: true,
        minimap: {
          enabled: true,
          renderCharacters: true,
          side: "right",
          size: "proportional",
          showSlider: "mouseover",
        },
        fontSize: 14,
        lineHeight: 22,
        scrollBeyondLastLine: false,
        fixedOverflowWidgets: true,
        useShadowDOM: true,
        overflowWidgetsDomNode: globalThis.__AIRI_MONACO_OVERLAYS__,
        hover: { above: true, sticky: true },
        scrollbar: {
          vertical: "auto",
          horizontal: "auto",
          handleMouseWheel: true,
          alwaysConsumeMouseWheel: true,
        },
      });
      const sourceTabs = tabs();
      if (sourceTabs) {
        sourceTabs.captureView = captureView;
        sourceTabs.captureVisits = () => history.checkpoint();
        sourceTabs.captureBookmark = captureBookmark;
      }
      const presentation = globalThis.__AIRI_BIND_READONLY_EDITOR__(editor, "source");
      let snapshotFrame = 0;
      const snapshot = () => {
        if (snapshotFrame || !opened) return;
        snapshotFrame = requestAnimationFrame(() => {
          snapshotFrame = 0;
          if (!opened || !session?.lease) return;
          // Monaco scroll/cursor events do not bubble as document scroll or
          // DOM selection changes. Join the existing debounced state writer;
          // capture source state after the burst, rather than on every frame.
          dispatchEvent(new Event("airi:workspace-changed"));
        });
      };
      const snapshots = [
        editor.onDidScrollChange((event) => {
          if (event.scrollTopChanged || event.scrollLeftChanged) snapshot();
        }),
        editor.onDidChangeCursorSelection(snapshot),
        editor.onDidChangeModel(snapshot),
      ];
      const onDispose = editor.onDidDispose(() => {
        cancelAnimationFrame(snapshotFrame);
        for (const event of snapshots) event.dispose();
        presentation.dispose();
        onDispose.dispose();
      });
      shell.addEventListener(
        "wheel",
        (event) => {
          if (!(event.target instanceof Element)) return;
          if (event.target.closest(".airi-source-trail")) {
            trail.scrollLeft += Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
            event.preventDefault();
          } else if (!event.target.closest(".airi-source-editor,.airi-reader-feature-pane"))
            event.preventDefault();
        },
        { passive: false },
      );
      shell.addEventListener("keydown", (event) => {
        if (
          event
            .composedPath()
            .some((node) => node instanceof Element && node.classList.contains("reference-zone-widget"))
        )
          return;
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          !shell.querySelector(".find-widget.visible")
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (bindings?.escape?.()) return;
          close();
        }
        if (
          event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          ["ArrowLeft", "ArrowRight"].includes(event.key)
        ) {
          event.preventDefault();
          event.stopPropagation();
          travel(event.key === "ArrowLeft" ? -1 : 1);
        }
      });
      shell.addEventListener("cancel", (event) => {
        event.preventDefault();
        if (!bindings?.escape?.()) close();
      });
    }
    document.body.append(shell);
    opened = true;
    article = document.querySelector(".content");
    articleWasInert = article?.inert ?? false;
    if (article) article.inert = true;
    activateReadingSurface("source");
    layout();
  }
  function renderTrail() {
    if (!trail) return;
    back.disabled = history.cursor <= 0;
    forward.disabled = history.cursor >= history.total - 1;
    trail.replaceChildren(
      ...history.trail.map((entry) => {
        const item = document.createElement("li");
        const target = document.createElement("button");
        target.type = "button";
        target.textContent = entry.label;
        target.title = entry.title;
        target.setAttribute("aria-label", `跳转到第 ${entry.index + 1} 层：${entry.label}`);
        if (entry.index === history.cursor) target.setAttribute("aria-current", "step");
        target.addEventListener("click", () => go(entry.index));
        item.append(target);
        return item;
      }),
    );
    revealHistoryStep(trail);
  }
  async function open(request, record, remember = true, route = "push", targetVisit) {
    // Closing a workspace tab leaves focus in the surviving tab strip. This
    // request's focus intent is transient, not part of a saved source visit.
    const { workspaceFocus, ...requestedLink } = request;
    let link = requestedLink;
    documentReturn?.abort();
    const observation = readingExperienceAction(
      "source-open",
      `${link.binding.location.file}:${link.binding.location.start}-${link.binding.location.end}`,
    );
    let outcome = "cancelled";
    if (disposed) {
      observation?.finish(outcome);
      return false;
    }
    if (!targetVisit?.task) cancelTravel();
    loading?.abort();
    const operation = (loading = new AbortController()),
      signal = targetVisit?.task
        ? AbortSignal.any([operation.signal, targetVisit.task.controller.signal])
        : operation.signal,
      ticket = ++version,
      originalRemember = remember,
      originalRoute = route,
      originRelease = record?.hold?.(),
      current = () =>
        !disposed &&
        ticket === version &&
        !signal.aborted &&
        (!targetVisit?.task || targetVisit.task.target === targetVisit.entry.index);
    let historyCommitted = false,
      retirePreparation;
    try {
      if (route === false) {
        const binding = sourceFragmentBinding();
        if (link.restore && binding && !sameBinding(binding, link.binding)) return false;
      }
      let visit = targetVisit?.entry ?? history.current;
      let resumed;
      if (route === false && remember) {
        const browserId = readerHistoryEntryId();
        // An evicted or unavailable local history must not block the source
        // address carried by the URL. The live trail wins on Back/Forward.
        if (!history.total && tabs()?.restoredVisits) {
          try {
            resumed = await history.resume(tabs().restoredVisits, browserId, signal);
          } catch (error) {
            signal.throwIfAborted();
            console.warn("[reader] 源码跳转历史已不可用", error);
          }
        }
        const previous = resumed?.entry ?? (await history.browser(browserId, signal));
        if (!current()) return false;
        if (previous && sameBinding(previous.link.binding, link.binding)) {
          // A route contains byte coordinates only. Keep this visit's
          // resolved line range and mode across browser Back / Forward.
          link = { ...previous.link, ...link };
          visit = previous;
          remember = false;
        } else resumed = undefined;
      }
      if (remember || !visit) {
        visit = history.visit(link);
        remember = true;
      } else visit = { ...visit, link };
      if (resumed) {
        resumed.commit();
        history.current.link = link;
      } else if (history.total) {
        for (;;) {
          if (!current()) return false;
          const view = captureView() ?? history.current.viewState;
          history.current.viewState = view;
          if (visit.id === history.current.id) visit.viewState = view;
          const identity = sourceReferenceViewKey({ view }),
            prepared = await history.prepare(visit, remember, signal);
          if (!current()) return false;
          if (identity !== sourceReferenceViewKey({ view: captureView() ?? history.current.viewState }))
            continue;
          prepared.commit();
          break;
        }
      } else history.start(visit);
      historyCommitted = true;
      const previousView = captureView();
      if (previousView) tabs()?.saveView(previousView);
      if (route === "push") readerHistory("push", sourceFragment(link.binding));
      else if (route === "replace") readerHistory("replace", sourceFragment(link.binding));
      mount(record);
      history.browserId = readerHistoryEntryId();
      const tab = tabs()?.select(link.binding);
      if (tab) tab.originLine = link.range?.startLineNumber ?? link.originLine;
      layout();
      closePeek();
      title.textContent =
        link.binding.location.file +
        (link.binding.variant ? ` · ${link.binding.variant}` : "") +
        ` · 索引 ${link.binding.index.hash.slice(0, 8)}`;
      title.title = title.textContent;
      renderTrail();
      status.hidden = false;
      status.textContent = link.completeSource ? "正在准备完整文件视图…" : "正在读取源码…";
      // The history and URL own this identity before the projection loads.
      session?.dispose();
      session = null;
      editor.setModel(null);
      bindings = null;
      globalThis.__airiWorkspace?.save();
      const target = link.binding.location;
      const visitView = !remember && history.current?.viewState;
      const saved = link.workspaceViewState ?? visitView;
      const next = new globalThis.__AIRI_SOURCE_RANGE_SESSION__(editor, {
        container: shell,
        mapContainer,
        link,
        query,
        readCopy,
        complete: completeView,
        report,
        onLease(_value, integration) {
          bindings = integration;
        },
        loadWindow: async (link, offset, signal) => {
          if (!link.completeSource) return loadWindow(link, offset, signal);
          const acquired = await acquireSource(link, signal),
            view = acquired.view,
            from = acquired.positions(target.start),
            to = acquired.positions(target.end);
          return {
            ...view,
            model: acquired.model,
            positions: acquired.positions,
            firstColumn: 1,
            bytes: view.end,
            language: acquired.language,
            selection: new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column),
            binding: {
              index: link.binding.index,
              variant: link.binding.variant,
              file: target.file,
              start: view.start,
              text: view.text,
              byteLength: view.end - view.start,
              positions: acquired.positions,
              capabilities: acquired.capabilities,
            },
            dispose: () => acquired.dispose(),
          };
        },
        bindWindow: (value) =>
          bind({
            editor,
            model: value.model,
            language: value.language,
            binding: value.binding,
            featureContainer: shell,
            featureBefore: workspace,
            onEscape: () => {
              if (!bindings?.escape?.()) close();
            },
            onVariantChanged: (selected) =>
              open({ ...link, binding: { ...link.binding, variant: selected } }, null, true),
          }),
      });
      session = next;
      retirePreparation = () => next.dispose();
      signal.addEventListener("abort", retirePreparation, { once: true });
      await next.open(target.start, isSourceViewState(saved) ? saved : undefined);
      if (!current() || !opened || session !== next) {
        next.dispose();
        return;
      }
      if (history.locate(next.lease)) {
        if (tab) tab.originLine = link.originLine;
        renderTrail();
      }
      // Advanced mode is the same visit and history address, with a different
      // projection strategy. Persist it only after the requested file is ready.
      if (history.current)
        history.current.link = {
          ...link,
          workspaceViewState: undefined,
          sourceFindState: undefined,
          sourceSearchScope: undefined,
        };
      completeButton.disabled = Boolean(link.completeSource);
      completeButton.setAttribute("aria-pressed", String(Boolean(link.completeSource)));
      if (link.sourceFindState) {
        const controller = editor.getContribution("editor.contrib.findController");
        const searchScope = await next.searchScope(link.sourceSearchScope);
        if (!current() || !opened || session !== next) return;
        const findState = { ...link.sourceFindState, searchScope };
        if (link.sourceFindState.isRevealed)
          // start creates the native widget before changing isRevealed. A
          // first visit has no widget to receive an earlier reveal event.
          await controller.start(
            {
              forceRevealReplace: false,
              seedSearchStringFromSelection: "none",
              seedSearchStringFromNonEmptySelection: false,
              seedSearchStringFromGlobalClipboard: false,
              shouldFocus: 1,
              shouldAnimate: true,
              updateSearchScope: false,
              loop: editor.getOption(monaco.editor.EditorOption.find).loop,
            },
            findState,
          );
        else controller.getState().change(findState, false);
      }
      if (!current() || !opened || session !== next) return false;
      status.textContent = link.sourceNotice ?? "";
      status.hidden = !link.sourceNotice;
      if (!link.sourceFindState?.isRevealed && workspaceFocus !== "tab") editor.focus();
      layout();
      release?.();
      release = null;
      dispatchEvent(new Event("airi:workspace-changed"));
      outcome = "ready";
      return true;
    } catch (error) {
      if (!current()) return false;
      outcome = error?.name === "AbortError" ? "cancelled" : "failed";
      if (!opened) {
        mount(record);
        tabs()?.select(link.binding);
        title.textContent = link.binding.location.file;
        title.title = title.textContent;
        renderTrail();
      }
      release?.();
      release = null;
      status.textContent = `读取失败：${error.message} `;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "reader-notice-action";
      retry.textContent = "重试";
      retry.addEventListener("click", () =>
        open(
          link,
          record,
          historyCommitted ? false : originalRemember,
          historyCommitted ? false : originalRoute,
        ),
      );
      status.append(retry);
      return false;
    } finally {
      observation?.finish(outcome);
      originRelease?.();
      if (retirePreparation) signal.removeEventListener("abort", retirePreparation);
      operation.abort();
      if (loading === operation) loading = null;
    }
  }
  function go(next) {
    if (next < 0 || next >= history.total) return;
    if (travelling) {
      if (travelling.target !== next) {
        travelling.observation?.finish("cancelled");
        travelling.observation = readingExperienceAction("source-history", String(next + 1));
      }
      travelling.target = next;
      return travelling.done;
    }
    if (next === history.cursor) return;
    const task = (travelling = {
        target: next,
        controller: new AbortController(),
        observation: readingExperienceAction("source-history", String(next + 1)),
      }),
      signal = task.controller.signal;
    let outcome = "cancelled";
    task.done = (async () => {
      while (!signal.aborted && task.target !== history.cursor) {
        const index = task.target,
          entry = await history.read(index, signal);
        signal.throwIfAborted();
        if (task.target !== index) continue;
        const committed = await open(entry.link, null, false, "replace", { entry, task });
        if (!committed && task.target === index) {
          outcome = signal.aborted ? "cancelled" : "not-opened";
          return;
        }
      }
      if (!signal.aborted && task.target === history.cursor) outcome = "ready";
    })()
      .catch((error) => {
        if (!signal.aborted) {
          outcome = error?.name === "AbortError" ? "cancelled" : "failed";
          report(`源码历史读取失败：${error.message}`);
        }
      })
      .finally(() => {
        task.observation?.finish(outcome);
        task.controller.abort();
        if (travelling === task) travelling = undefined;
      });
    return task.done;
  }
  function travel(delta) {
    const origin = travelling?.target ?? history.cursor;
    return go(Math.max(0, Math.min(history.total - 1, origin + delta)));
  }
  function restoreArticleInteraction() {
    if (article && article.inert !== articleWasInert) article.inert = articleWasInert;
  }
  function close(returnToDocument = true) {
    documentReturn?.abort();
    // Capture the displayed point before cancellation can retire a preparing
    // projection. Closing still cancels work that has not mounted a shell.
    const view = captureView();
    if (view) {
      tabs()?.saveView(view);
      if (history.current) history.current.viewState = view;
    }
    cancelTravel();
    version++;
    loading?.abort();
    loading = null;
    if (!opened) return;
    opened = false;
    session?.dispose();
    session = null;
    bindings = null;
    restoreArticleInteraction();
    activateReadingSurface("document");
    tabs()?.showDocument();
    closePeek();
    editor.getContribution("editor.contrib.findController")?.closeFindWidget();
    editor.setModel(null);
    shell.remove();
    if (returnToDocument) readerHistory("replace", location.pathname + location.search + returnHash);
    if (returnToDocument) restoreFocus?.();
    release?.();
    release = null;
    if (returnToDocument) {
      const lifetime = (documentReturn = new AbortController());
      for (const type of [
        "pointerdown",
        "keydown",
        "touchstart",
        "wheel",
        "pagehide",
        "compiler:patch-committed",
        "airi:workspace-restoring",
        "airi:reader-route-committed",
      ])
        addEventListener(type, () => lifetime.abort(), {
          capture: true,
          passive: true,
          signal: lifetime.signal,
        });
      void restoreReaderLocation(returnLocation, lifetime.signal)
        .catch((error) => {
          if (!lifetime.signal.aborted) console.error("源码返回正文失败", error);
        })
        .finally(() => {
          lifetime.abort();
          if (documentReturn === lifetime) documentReturn = undefined;
        });
    }
  }
  const pop = () => {
    if (disposed || globalThis.__airiWorkspace?.restoring) return;
    const binding = sourceFragmentBinding();
    if (
      binding &&
      opened &&
      sameBinding(history.current?.link.binding, binding) &&
      history.browserId === readerHistoryEntryId()
    )
      return;
    if (binding) {
      const saved = tabs()
        ?.snapshot()
        .tabs.find((tab) => sameBinding(tab.binding, binding));
      void open(
        { binding, originLine: saved?.originLine, workspaceViewState: saved?.viewState },
        null,
        true,
        false,
      );
    } else close(false);
  };
  const surfaceChanged = (event) => {
    if (event.detail.main === "document" && opened) {
      const navigating = event.detail.intent === "navigation",
        restoring = globalThis.__airiWorkspace?.restoring;
      close(!navigating && !restoring);
      // History restores the underlying article before its source tab. The
      // destination URL already belongs to that tab during this transition.
      if (navigating && !restoring && location.hash.includes(marker))
        readerHistory("replace", location.pathname + location.search + location.hash.split(marker)[0]);
    }
  };
  const workspaceRestored = () => {
    // Older entries may contain document-active tab snapshots under a source
    // route. Recheck the current URL after tab restoration's queued request;
    // an intervening close, replacement restore or disposal still wins.
    if (sourceFragmentBinding())
      queueMicrotask(() => {
        if (sourceFragmentBinding()) pop();
      });
  };
  const surfaceWillChange = (event) => {
    if (event.detail.main === "document" && opened) restoreArticleInteraction();
  };
  addEventListener("airi:reader-surface-will-change", surfaceWillChange);
  addEventListener("airi:reader-surface", surfaceChanged);
  addEventListener("airi:reader-layout", layout);
  addEventListener("airi:source-request-cancel", cancelPendingOpen);
  addEventListener("airi:reader-navigation", documentNavigation);
  addEventListener("resize", layout);
  addEventListener("popstate", pop);
  addEventListener("hashchange", pop);
  addEventListener("airi:workspace-restored", workspaceRestored);
  return {
    open,
    close,
    restore: pop,
    get active() {
      return opened;
    },
    dispose() {
      disposed = true;
      close(false);
      editor?.dispose();
      editor = null;
      shell?.remove();
      shell = null;
      presentationStyle?.remove();
      presentationStyle = null;
      removeEventListener("popstate", pop);
      removeEventListener("hashchange", pop);
      removeEventListener("airi:workspace-restored", workspaceRestored);
      removeEventListener("airi:reader-surface-will-change", surfaceWillChange);
      removeEventListener("airi:reader-surface", surfaceChanged);
      removeEventListener("airi:reader-layout", layout);
      removeEventListener("airi:source-request-cancel", cancelPendingOpen);
      removeEventListener("airi:reader-navigation", documentNavigation);
      removeEventListener("resize", layout);
    },
  };
}
