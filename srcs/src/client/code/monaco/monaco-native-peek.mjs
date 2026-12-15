import { readonlyEditorOptions, bindReadonlyEditor } from "../readonly-editor.mjs";
import { SourceWindowSelection } from "../../source/source-selection.mjs";
/** Pinned Monaco 0.56.0 adaptation boundary; UI/layout/tree remain the upstream components. */
import { ReferenceWidget } from "monaco-editor/editor/contrib/gotoSymbol/browser/peek/referencesWidget.js";
import { ReferencesModel } from "monaco-editor/editor/contrib/gotoSymbol/browser/referencesModel.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IInstantiationService } from "monaco-editor/platform/instantiation/common/instantiation.js";
import { Action } from "monaco-editor/base/common/actions.js";
import { Delayer } from "monaco-editor/base/common/async.js";
import { isCancellationError, onUnexpectedError } from "monaco-editor/base/common/errors.js";
import { positionByte } from "../../../shared/source/code-windows.mjs";
import { revealArticlePeek, revealHistoryStep } from "../../reader/navigation/peek-document-reveal.mjs";
import {
  captureSourceView,
  restoreSourceView,
  sourceViewCovers as coversView,
  sourceViewRange,
} from "../../source/source-view-state.mjs";

const cancelled = (error) => isCancellationError(error) || error?.name === "AbortError";

const referenceKey = (link) =>
  JSON.stringify([
    link.binding.index.hash,
    link.binding.variant ?? null,
    link.binding.location.file,
    link.binding.location.start,
    link.binding.location.end,
  ]);
class WindowedReferenceWidget extends ReferenceWidget {
  async openCompleteSource() {
    const reference = this.windowReadyReference;
    if (!reference || this.windowClosed || this.isClosing) return;
    const state = this._preview.getContribution("editor.contrib.findController").getState();
    await this.openSource({
      ...reference.link,
      completeSource: true,
      workspaceViewState: this.captureWindowView(),
      sourceFindState: {
        searchString: state.searchString,
        isRegex: state.isRegex,
        matchCase: state.matchCase,
        wholeWord: state.wholeWord,
        isRevealed: state.isRevealed,
      },
      sourceSearchScope: this.windowFind?.captureScope(),
      sourceNotice: [reference.link.sourceNotice, "此正则已在源码工作区的完整文件视图中打开。"]
        .filter(Boolean)
        .join(" "),
    });
  }
  captureWindowView(options) {
    if (this.windowReadyReference !== this._revealedReference) return null;
    const view = captureSourceView(
      this._preview,
      this.windowLease,
      this.windowDecoration?.getRanges() ?? [],
      options,
    );
    return view && this.sourceSelection.capture(view);
  }
  restoreWindowView(view) {
    const lease = this.windowLease,
      editor = this._preview;
    const projected = this.sourceSelection.project(lease, view);
    if (!coversView(lease, projected)) return false;
    this.sourceSelection.adopt(view);
    this.changingWindow = true;
    try {
      this.windowDecoration ??= editor.createDecorationsCollection();
      this.windowDecoration.set(
        projected.markers.map((range) => ({
          range: sourceViewRange(lease, range),
          options: { className: "reference-decoration" },
        })),
      );
      if (!restoreSourceView(editor, lease, projected, { padViewport: true })) return false;
      this.previousScrollTop = editor.getScrollTop();
      this.previousScrollLeft = editor.getScrollLeft();
    } finally {
      this.changingWindow = false;
    }
    return true;
  }
  _getResizeBounds() {
    if (!this.editor.getDomNode()?.closest(".airi-code-frame")) return super._getResizeBounds();
    const lineHeight = this.editor.getOption(75); // Pinned Monaco EditorOption.lineHeight.
    return { minLines: 6, maxLines: Math.max(7, Math.floor(Math.min(560, innerHeight * 0.65) / lineHeight)) };
  }
  _getMaximumHeightInLines() {
    return this.editor.getDomNode()?.closest(".airi-code-frame")
      ? this._getResizeBounds().maxLines
      : super._getMaximumHeightInLines();
  }

  _fillHead(container, noCloseAction) {
    super._fillHead(container, noCloseAction);
    this.historyTrail = document.createElement("nav");
    this.historyTrail.className = "airi-peek-trail";
    this.historyTrail.setAttribute("aria-label", "定义跳转历史");
    this.sourceCopyStatus = document.createElement("span");
    this.sourceCopyStatus.setAttribute("role", "status");
    this.sourceCopyStatus.setAttribute("aria-label", "源码复制状态");
    this.sourceCopyStatus.setAttribute("aria-live", "polite");
    this.sourceCopyStatus.style.cssText =
      "font-size:11px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
    this.sourceCopyStatus.hidden = true;
    this.sourceFindStatus = this.sourceCopyStatus.cloneNode(false);
    this.sourceFindStatus.setAttribute("aria-label", "源码查找状态");
    this.sourceNavigationStatus = this.sourceCopyStatus.cloneNode(false);
    this.sourceNavigationStatus.setAttribute("aria-label", "源码导航状态");
    this.referencePageStatus = this.sourceCopyStatus.cloneNode(false);
    this.referencePageStatus.setAttribute("aria-label", "引用翻页状态");
    this.peekHistoryStatus = this.sourceCopyStatus.cloneNode(false);
    this.peekHistoryStatus.setAttribute("aria-label", "速览历史状态");
    this._titleElement.append(
      this.historyTrail,
      this.sourceCopyStatus,
      this.sourceFindStatus,
      this.sourceNavigationStatus,
      this.referencePageStatus,
      this.peekHistoryStatus,
    );
  }
  setHistoryTrail(entries, cursor, jump) {
    this.historyTrail?.replaceChildren(
      ...entries.map((entry) => {
        const index = entry.index;
        const target = document.createElement("button");
        target.type = "button";
        target.textContent = entry.label;
        target.title = entry.title ?? entry.label;
        target.setAttribute("aria-label", `跳转到第 ${index + 1} 层：${entry.label}`);
        if (index === cursor) target.setAttribute("aria-current", "step");
        target.addEventListener("click", (event) => {
          event.stopPropagation();
          jump(index);
        });
        return target;
      }),
    );
    revealHistoryStep(this.historyTrail);
  }
  _fillBody(container) {
    super._fillBody(container);
    // EmbeddedCodeEditorWidget inherits the document surface options. Its own overrides
    // survive parent configuration changes: SplitView, never ResizeObserver, owns this size.
    this._preview.updateOptions({
      automaticLayout: false,
      scrollBeyondLastLine: false,
      scrollbar: {
        vertical: "auto",
        horizontal: "auto",
        handleMouseWheel: true,
        alwaysConsumeMouseWheel: true,
        verticalScrollbarSize: 10,
        horizontalScrollbarSize: 10,
      },
    });
    // 0.56 starts this observer while inheriting the parent constructor options;
    // updateOptions(false) cannot stop it. Disconnect before the first delivery,
    // so hidden/shrink-wrapped preview measurements cannot overwrite SplitView.
    this._preview._configuration._containerObserver.stopObserving();
    this.windowStatus = document.createElement("div");
    this.windowStatus.setAttribute("role", "status");
    this.windowStatus.setAttribute("aria-live", "polite");
    this.windowStatus.style.cssText =
      "position:absolute;inset:0;z-index:5;display:none;place-items:center;padding:16px;box-sizing:border-box;background:var(--bg-code,#1f1f1f);color:var(--text-secondary,#a3aeb7);white-space:normal;text-align:center";
    this._previewContainer.append(this.windowStatus);
    // Optional neighbour arrival must not replace the model under an active
    // selection, hover, context menu, find operation or semantic result request.
    this.windowInteraction = 0;
    const touch = () => {
      this.windowInteraction++;
    };
    this._disposables.add(this._preview.onMouseMove(touch));
    this._disposables.add(this._preview.onMouseDown(touch));
    this._disposables.add(this._preview.onKeyDown(touch));
    this._disposables.add(this._preview.onDidFocusEditorWidget(touch));
    this.sourceSelection = new SourceWindowSelection(this._preview, {
      container: this._previewContainer,
      lease: () => this.windowLease,
      changing: () => this.changingWindow,
      link: () => this.windowReadyReference?.link,
      readCopy: (link, ranges, signal) => this.readCopy(link, ranges, signal),
      readSource: (link, address, signal) =>
        this.query(
          {
            op: "source",
            textOnly: true,
            index: link.binding.index,
            variant: link.binding.variant,
            file: link.binding.location.file,
            ...address,
          },
          signal,
        ),
      prepareRange: (range, signal) => this.prepareSourceRange(range, signal),
      onNavigate: () => this.windowFind?.cancelNavigation(),
      reportNavigationState: (message) => {
        this.sourceNavigationStatus.textContent = message;
        this.sourceNavigationStatus.hidden = !message;
      },
      reportCopyState: (message) => {
        this.sourceCopyStatus.textContent = message;
        this.sourceCopyStatus.hidden = !message;
      },
    });
    this._disposables.add(this.sourceSelection);
  }
  setWindowStatus(message = "") {
    this.windowStatus.textContent = message;
    this.windowStatus.style.display = message ? "grid" : "none";
    this._previewContainer.setAttribute("aria-busy", String(Boolean(message && !this.windowError)));
  }
  _doLayoutBody(height, width) {
    if (width >= 560 && this.domNode.classList.contains("airi-peek-narrow")) {
      for (const container of [this._previewContainer, this._treeContainer]) {
        container.parentElement.style.removeProperty("top");
        container.parentElement.style.removeProperty("height");
      }
    }
    this.domNode.classList.toggle("airi-peek-narrow", width < 560);
    super._doLayoutBody(height, width);
    if (width < 560) {
      const previewHeight = Math.max(80, Math.round(height * 0.6));
      const slots = [this._previewContainer.parentElement, this._treeContainer.parentElement];
      slots[0].style.cssText = `top:0;left:0;width:${width}px;height:${previewHeight}px`;
      slots[1].style.cssText = `top:${previewHeight}px;left:0;width:${width}px;height:${height - previewHeight}px`;
      this._preview.layout({ width, height: previewHeight });
      this._treeContainer.style.width = `${width}px`;
      this._treeContainer.style.height = `${height - previewHeight}px`;
      this._tree.layout(height - previewHeight, width);
    }
  }
  _onNewModel() {
    const result = super._onNewModel();
    // Real-file ranges cannot be applied to a window model. Window decorations are supplied below.
    this._decorationsManager?.dispose();
    return result;
  }
  async setSelection(reference) {
    // The upstream continuation checks only that *some* model remains. A nested
    // jump/history change may replace it while this reference's source is loading.
    // Never select an old node in the new tree.
    const model = this._model,
      generation = this.windowGeneration + (this._revealedReference === reference ? 0 : 1);
    await this._revealReference(reference, true);
    if (
      this.windowClosed ||
      this.isClosing ||
      this._model !== model ||
      this.windowGeneration !== generation ||
      this.windowReadyReference !== reference ||
      !model?.references.includes(reference)
    )
      return;
    this._tree.setSelection([reference]);
    this._tree.setFocus([reference]);
  }
  async _revealReference(reference, revealParent) {
    const generation = this.windowGeneration + (this._revealedReference === reference ? 0 : 1);
    try {
      await this._revealWindowReference(reference, revealParent);
    } catch (error) {
      if (this.windowClosed || this.isClosing || generation !== this.windowGeneration || cancelled(error))
        return;
      this.windowError = error;
      this.setMetaTitle("源码读取失败；请重试");
      this._preview.setModel(null);
      this.setWindowStatus("源码读取失败，请使用右上角“重新读取源码”重试。");
    }
  }
  async _revealWindowReference(reference, revealParent) {
    if (this._revealedReference === reference) return;
    this.windowFind?.dispose();
    this.windowFind = null;
    this.sourceSelection.cancelNavigation();
    this.sourceSelection.setRanges(null);
    this.sourceFindStatus.textContent = "";
    this.sourceFindStatus.hidden = true;
    this._revealedReference = reference;
    const saved =
      this.windowRestore?.reference === referenceKey(reference.link) ? this.windowRestore : undefined;
    this.windowRestore = saved;
    this.windowLoad?.abort();
    const task = (this.windowLoad = new AbortController()),
      signal = task.signal;
    const generation = ++this.windowGeneration;
    const current = () =>
      !this.windowClosed && !this.isClosing && this._model && generation === this.windowGeneration;
    const retained = this.windowLease && this._preview.getModel() === this.windowLease.model;
    if (!retained) this.setTitle(reference.uri.path.split("/").pop(), reference.uri.path);
    this.windowError = null;
    this.windowErrorReference = undefined;
    this.setMetaTitle(`正在读取 ${reference.uri.path.split("/").pop()}…`);
    this.setWindowStatus(retained ? "" : "正在读取源码…");
    this._previewContainer.setAttribute("aria-busy", "true");
    this._previewContainer.inert = true;
    // Expanding the tree must not delay the first source request or its paint.
    const tree = (async () => {
      if (this._tree.getInput() !== reference.parent) {
        if (revealParent) this._tree.reveal(reference.parent);
        await this._tree.expand(reference.parent);
      }
      if (!current()) return;
      this._tree.reveal(reference);
      if (revealParent) {
        this._tree.setSelection([reference]);
        this._tree.setFocus([reference]);
      }
    })();
    void tree.catch(() => {});
    let lease;
    try {
      lease = await this.loadWindow(reference.link, saved?.view?.loadOffset, signal);
      if (!current()) return;
      // Restore the same bounded source window before mapping absolute UTF-8 selections.
      let restoreError;
      if (
        saved?.view &&
        !coversView(lease, this.sourceSelection.project(lease, saved.view)) &&
        lease.extend
      ) {
        const center = lease;
        try {
          lease = await center.extend();
          center.dispose();
        } catch (error) {
          // A failed optional neighbour must not discard successfully read source.
          restoreError = error;
        }
        if (!current()) return;
      }
      await this.sourceSelection.prepareMatches(lease, saved?.view, signal);
      if (!current()) return;
      this.installWindow(lease);
      this.setTitle(reference.uri.path.split("/").pop(), reference.uri.path);
      this.setMetaTitle("");
      this.setWindowStatus();
      const restored = saved?.view && this.restoreWindowView(saved.view);
      if (!restored) {
        this.changingWindow = true;
        try {
          this._preview.setSelection(lease.selection);
          this._preview.revealRangeInCenter(lease.selection, 1);
          this.previousScrollTop = this._preview.getScrollTop();
          this.previousScrollLeft = this._preview.getScrollLeft();
          this.windowDecoration ??= this._preview.createDecorationsCollection();
          const location = reference.link.binding.location;
          this.windowDecoration.set(
            location.start >= lease.start && location.end <= lease.end
              ? [{ range: lease.selection, options: { className: "reference-decoration" } }]
              : [],
          );
        } finally {
          this.changingWindow = false;
        }
      }
      if (!restored) this.sourceSelection.reset();
      this.windowRestore = restoreError ? saved : undefined;
      this.windowRestoreInteraction = this.windowInteraction;
      if (restoreError) {
        this.windowError = restoreError;
        this.setMetaTitle("历史读点邻窗恢复失败；可重新读取源码");
      }
      this._preview.render(true);
      if (!restoreError) void this.extendWindow(lease, generation);
      await tree;
    } catch (error) {
      if (!current() || cancelled(error)) return;
      this.windowError = error;
      this.windowErrorReference = reference;
      const ready = this.windowReadyReference;
      if (
        this.windowLease &&
        this._preview.getModel() === this.windowLease.model &&
        this._model.references.includes(ready)
      ) {
        this._revealedReference = ready;
        this.setTitle(ready.uri.path.split("/").pop(), ready.uri.path);
        this.setWindowStatus();
        this.setMetaTitle(`读取 ${reference.uri.path.split("/").pop()} 失败；已保留原位置，可重试`);
        this._tree.setSelection([ready]);
        this._tree.setFocus([ready]);
      } else {
        this._preview.setModel(null);
        this.setTitle(reference.uri.path.split("/").pop(), reference.uri.path);
        this.setMetaTitle("源码读取失败；请重试");
        this.setWindowStatus("源码读取失败，请使用右上角“重新读取源码”重试。");
      }
    } finally {
      if (lease && this.windowLease !== lease) lease.dispose();
      if (current()) this._previewContainer.inert = false;
    }
  }
  async extendWindow(current, generation) {
    if (!current.extend) return;
    const interaction = this.windowInteraction;
    try {
      const lease = await current.extend();
      if (
        this.windowClosed ||
        this.isClosing ||
        generation !== this.windowGeneration ||
        this.windowLease !== current
      ) {
        lease.dispose();
        return;
      }
      if (interaction !== this.windowInteraction || this._preview.hasWidgetFocus()) {
        // The payloads stay in the bounded navigation cache for a user-driven
        // page turn; keep this user's already-bound editor model stable.
        lease.dispose();
        return;
      }
      await this.replaceWindow(lease);
    } catch (error) {
      if (
        this.windowClosed ||
        this.isClosing ||
        generation !== this.windowGeneration ||
        this.windowLease !== current ||
        cancelled(error)
      )
        return;
      // The requested window remains usable if an optional neighbour fails.
      this.setMetaTitle("相邻源码读取失败；可重新读取源码");
      this.windowError = error;
    }
  }
  async replaceWindow(lease) {
    const view = this.captureWindowView();
    if (!view || !coversView(lease, this.sourceSelection.project(lease, view))) {
      lease.dispose();
      return;
    }
    const current = this.windowLease,
      interaction = this.windowInteraction;
    try {
      await this.sourceSelection.prepareMatches(lease, view, this.sourceSelection.input.signal);
      await this.windowFind?.prepareProjection(lease, this.sourceSelection.input.signal);
    } catch (error) {
      lease.dispose();
      throw error;
    }
    if (this.windowClosed || this.windowLease !== current || interaction !== this.windowInteraction) {
      lease.dispose();
      return;
    }
    this.installWindow(lease);
    this.restoreWindowView(view);
  }
  installWindow(lease) {
    const previous = this.windowLease,
      view = previous ? captureSourceView(this._preview, previous) : null,
      find = this._preview.getContribution("editor.contrib.findController"),
      findFocused = find?.getState().isRevealed && find.isFindInputFocused(),
      focused = this._preview.hasTextFocus();
    const restoreFocus = () => {
      if (findFocused) find._widget?.focusFindInput();
      else if (focused) this._preview.focus();
    };
    this.changingWindow = true;
    const findSession = this.windowFind;
    findSession?.beginProjection();
    this.windowBindings?.dispose();
    this.windowBindings = null;
    try {
      this.windowLease = lease;
      this._preview.setModel(lease.model);
      this._preview.updateOptions({
        ...readonlyEditorOptions("peek"),
        readOnly: true,
        domReadOnly: true,
        padding: { top: 0, bottom: 0 },
        lineNumbers: (n) => String(n + lease.firstLine - 1),
      });
      if (!this.presentation) {
        this.presentation = bindReadonlyEditor(this._preview, "peek");
        this._disposables.add(this.presentation);
      }
      this.windowBindings = this.bindPreview?.(this._preview, lease);
      restoreFocus();
    } catch (error) {
      this.windowLease = previous;
      this._preview.setModel(previous?.model ?? null);
      if (previous) {
        this._preview.updateOptions({ lineNumbers: (n) => String(n + previous.firstLine - 1) });
        this.windowBindings = this.bindPreview?.(this._preview, previous);
        restoreFocus();
        if (view) restoreSourceView(this._preview, previous, view, { padViewport: true });
      }
      throw error;
    } finally {
      findSession?.endProjection();
      this.changingWindow = false;
    }
    this.windowLease = lease;
    this.windowReadyReference = this._revealedReference;
    if (!this.windowFind) {
      this.windowFind = globalThis.__AIRI_SOURCE_FIND__(this._preview, {
        query: this.query,
        binding: this.windowReadyReference.link.binding,
        getLease: () => this.windowLease,
        selections: () => this.sourceSelection.ranges,
        selectionResult: () => this.sourceSelection.matches,
        scopeProjection: (result) =>
          this.sourceSelection
            .projectedMatches(this.windowLease, result)
            .map(({ start, end }) => [start, end]),
        prepareProjection: (lease, result, signal) =>
          this.sourceSelection.prepareMatches(lease, { sourceMatches: result }, signal),
        selectMatches: (ready, signal) => this.sourceSelection.selectMatches(ready, signal),
        selectRanges: (ranges) => {
          this.sourceSelection.setRanges(
            ranges.map(([start, end]) => ({ start, end })),
            true,
          );
          this.sourceSelection.paint();
        },
        reveal: (range, signal) => this.prepareSourceRange(range, signal),
        requireComplete: this.openSource ? () => this.openCompleteSource() : undefined,
        reportError: (error) => {
          this.sourceFindStatus.textContent = error ? `源码查找失败：${error.message}` : "";
          this.sourceFindStatus.hidden = !error;
        },
      });
    }
    this._previewContainer.inert = false;
    previous?.dispose();
  }
  async prepareSourceRange([start, end], signal) {
    const current = this.windowLease,
      reference = this.windowReadyReference;
    if (start >= current.start && end <= current.end) return;
    this.windowLoad?.abort();
    const task = (this.windowLoad = new AbortController()),
      lifetime = AbortSignal.any([signal, task.signal]),
      generation = ++this.windowGeneration;
    let lease;
    try {
      lease = await this.loadWindow(reference.link, start, lifetime);
      if (end > lease.end && lease.extend) {
        const center = lease;
        lease = await center.extend();
        center.dispose();
      }
      lifetime.throwIfAborted();
      await this.windowFind?.prepareProjection(lease, lifetime);
      lifetime.throwIfAborted();
      if (
        this.windowClosed ||
        this.isClosing ||
        generation !== this.windowGeneration ||
        this.windowReadyReference !== reference
      )
        return;
      this.installWindow(lease);
      this.previousScrollTop = this._preview.getScrollTop();
      this.previousScrollLeft = this._preview.getScrollLeft();
    } finally {
      if (lease && lease !== this.windowLease) lease.dispose();
    }
  }
  async scrollWindow() {
    const current = this.windowLease,
      reference = this._revealedReference;
    if (
      !current ||
      !reference ||
      this.windowReadyReference !== reference ||
      this.changingWindow ||
      this.isClosing
    )
      return;
    const editor = this._preview,
      top = editor.getScrollTop(),
      left = editor.getScrollLeft(),
      layout = editor.getLayoutInfo(),
      height = layout.height;
    const range = editor.getVisibleRanges()[0];
    if (!range) return;
    let offset, anchorLine;
    if (current.start > 0 && top < height && top < this.previousScrollTop) offset = current.start - 1;
    else if (
      current.end < current.bytes &&
      top + height * 2 > editor.getScrollHeight() &&
      top > this.previousScrollTop
    )
      offset = current.end;
    // A single logical line can span many delivery windows without producing
    // vertical scrolling. Follow the visible first/last line's horizontal edge
    // as well; the same authenticated neighbour transaction owns both axes.
    if (offset === undefined && left < this.previousScrollLeft) {
      if (
        current.start > 0 &&
        current.firstColumn > 1 &&
        range.startLineNumber === 1 &&
        left < layout.contentWidth
      ) {
        offset = current.start - 1;
        anchorLine = 1;
      }
    } else if (offset === undefined && left > this.previousScrollLeft) {
      const last = current.model.getLineCount(),
        end = editor.getScrolledVisiblePosition({
          lineNumber: last,
          column: current.model.getLineMaxColumn(last),
        });
      if (
        current.end < current.bytes &&
        !/[\r\n]$/u.test(current.text) &&
        range.endLineNumber === last &&
        end &&
        end.left < layout.contentLeft + layout.contentWidth * 2
      ) {
        offset = current.end;
        anchorLine = last;
      }
    }
    this.previousScrollTop = top;
    this.previousScrollLeft = left;
    if (offset === undefined) return;
    const initial = this.captureWindowView({ preferVisibleCaret: false, anchorLine });
    if (!initial) return;
    const generation = ++this.windowGeneration;
    this.windowLoad?.abort();
    const task = (this.windowLoad = new AbortController()),
      signal = task.signal;
    this.changingWindow = true;
    let lease;
    try {
      lease = await this.loadWindow(reference.link, offset, signal);
      if (lease.extend && !coversView(lease, this.sourceSelection.project(lease, initial))) {
        const center = lease;
        lease = await center.extend();
        center.dispose();
      }
      if (!this._model || this.isClosing || generation !== this.windowGeneration) return;
      // Read the latest viewport after preparation: input can keep scrolling
      // the retained model while its neighbour is in flight.
      const latest = this.captureWindowView({ preferVisibleCaret: false, anchorLine });
      if (!latest) return;
      let view = latest;
      if (!coversView(lease, this.sourceSelection.project(lease, view))) return;
      await this.sourceSelection.prepareMatches(lease, view, signal);
      await this.windowFind?.prepareProjection(lease, signal);
      if (!this._model || this.isClosing || generation !== this.windowGeneration) return;
      const prepared = view.sourceMatches;
      view = this.captureWindowView({ preferVisibleCaret: false, anchorLine });
      if (
        !view ||
        view.sourceMatches !== prepared ||
        !coversView(lease, this.sourceSelection.project(lease, view))
      )
        return;
      this.installWindow(lease);
      this.restoreWindowView(view);
      void this.extendWindow(lease, generation);
    } finally {
      if (lease && lease !== this.windowLease) lease.dispose();
      if (generation === this.windowGeneration) this.changingWindow = false;
    }
  }
  dispose() {
    if (this.windowClosed) return;
    this.windowClosed = true;
    this.windowGeneration++;
    this.windowLoad?.abort();
    this.windowBindings?.dispose();
    this.windowFind?.dispose();
    this.windowFind = null;
    this.windowScroll?.dispose();
    cancelAnimationFrame(this.windowScrollFrame);
    cancelAnimationFrame(this.presentationFrame);
    // 0.56 AbstractTree.setupModel ignores the promise returned by its active-node
    // Delayer. Disposing during that zero-delay tick otherwise emits an unhandled
    // CancellationError. Observe only these tree-owned promises, not global errors.
    for (const item of this._tree.tree.modelDisposables._toDispose) {
      if (item instanceof Delayer)
        item.completionPromise?.catch((error) => {
          if (!cancelled(error)) onUnexpectedError(error);
        });
    }
    super.dispose();
    this.windowLease?.dispose();
    this.windowLease = null;
  }
}

export function createNativePeek(
  editor,
  {
    query,
    loadWindow,
    bindPreview,
    readCopy,
    openSource,
    onClose,
    back,
    forward,
    jump,
    previousPage,
    nextPage,
  },
) {
  const widget = StandaloneServices.get(IInstantiationService).createInstance(
    WindowedReferenceWidget,
    editor,
    true,
    { ratio: 0.7, heightInLines: 18 },
  );
  widget.query = query;
  widget.loadWindow = loadWindow;
  widget.readCopy = readCopy;
  widget.openSource = openSource;
  widget.bindPreview = bindPreview;
  widget.windowGeneration = 0;
  widget._disposables.add(
    widget.onDidSelectReference((event) => {
      if (event.kind === "goto" || event.kind === "side") void openSource?.(event.element.link);
      else if (event.kind === "open" && widget.windowLease && widget.windowReadyReference) {
        const lease = widget.windowLease,
          link = widget.windowReadyReference.link,
          point = {
            lineNumber: event.element.range.startLineNumber,
            column: event.element.range.startColumn,
          };
        const start = lease.start + (lease.positions?.byteOffset(point) ?? positionByte(lease.text, point));
        void openSource?.({
          ...link,
          binding: { ...link.binding, location: { ...link.binding.location, start, end: start } },
        });
      }
    }),
  );
  const publishPresentation = () => {
    if (!globalThis.__airiMinimapHost || widget.presentationFrame) return;
    widget.presentationFrame = requestAnimationFrame(() => {
      widget.presentationFrame = 0;
      if (widget.domNode.isConnected)
        dispatchEvent(new CustomEvent("airi:presentation-commit", { detail: { root: widget.domNode } }));
    });
  };
  widget.previousScrollTop = 0;
  widget.previousScrollLeft = 0;
  widget.windowScroll = widget._preview.onDidScrollChange((event) => {
    publishPresentation();
    const find = widget._preview.getContribution("editor.contrib.findController");
    if (
      event.scrollWidthChanged ||
      event.scrollHeightChanged ||
      (find?.getState().isRevealed && find.isFindInputFocused())
    ) {
      // Layout clamping and Find's own reveal do not mean the reader asked
      // to leave this model. In particular, do not page away the match that
      // native Find is still selecting inside its current bounded window.
      widget.previousScrollTop = widget._preview.getScrollTop();
      widget.previousScrollLeft = widget._preview.getScrollLeft();
      return;
    }
    // Native scroll notifications can arrive during Monaco's own render.
    // Geometry reads and model commits must run after that stack completes,
    // otherwise a nested render can observe a retired view context.
    if (widget.windowScrollFrame) return;
    widget.windowScrollFrame = requestAnimationFrame(() => {
      widget.windowScrollFrame = 0;
      void widget.scrollWindow().catch((error) => {
        if (cancelled(error) || widget.windowClosed || widget.isClosing) return;
        console.error("Source window unavailable", error);
      });
    });
  });
  const escape = (event) => {
    if (event.key === "Escape") {
      if (widget._preview.getContribution("editor.contrib.contextmenu")?._contextMenuIsBeingShownCount > 0)
        return;
      const find = widget._preview.getContribution("editor.contrib.findController");
      if (find?.getState().isRevealed) {
        // Close the native widget before an outer source reader can interpret
        // the same Escape after Find's state has already become hidden.
        event.preventDefault();
        event.stopPropagation();
        find.closeFindWidget();
        return;
      }
      if (widget._preview.getContribution("editor.contrib.contentHover")?.isHoverVisible) return;
      event.preventDefault();
      event.stopPropagation();
      // This capture listener precedes the preview editor's key handlers.
      // Its semantic pane owns the first Escape, just as on other surfaces.
      if (widget.windowBindings?.escape?.()) return;
      onClose();
    }
  };
  widget.domNode.setAttribute("aria-keyshortcuts", "Escape");
  const closeButton = widget.domNode
    .querySelector(".peekview-actions .codicon-close")
    ?.closest("[role=button],a");
  if (closeButton) {
    closeButton.title = "退出速览（Escape）";
    closeButton.setAttribute("aria-label", "退出速览（Escape）");
  }
  const actions = [
    new Action("airi.peek.back", "返回上一层（Alt+←）", "codicon codicon-arrow-left", true, back),
    new Action("airi.peek.forward", "前进到下一层（Alt+→）", "codicon codicon-arrow-right", true, forward),
  ];
  const keyboard = (event) => {
    if (event.key === "Escape") return escape(event);
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      ((event.key === "ArrowLeft" && actions[0].enabled) ||
        (event.key === "ArrowRight" && actions[1].enabled))
    ) {
      event.preventDefault();
      event.stopPropagation();
      void (event.key === "ArrowLeft" ? back : forward)();
    }
  };
  widget.domNode.addEventListener("keydown", keyboard, true);
  const paging = [
    new Action("airi.peek.previousPage", "上一页引用", "codicon codicon-chevron-up", false, previousPage),
    new Action("airi.peek.nextPage", "下一页引用", "codicon codicon-chevron-down", false, nextPage),
  ];
  actions.push(...paging);
  actions.push(
    new Action("airi.peek.open", "在源码阅读器中打开", "codicon codicon-go-to-file", true, () => {
      const reference = widget.windowReadyReference ?? widget._revealedReference;
      if (reference) return openSource?.(reference.link);
    }),
  );
  actions.push(
    new Action("airi.peek.retry", "重新读取源码", "codicon codicon-refresh", true, () => {
      const reference = widget.windowErrorReference ?? widget._revealedReference;
      widget.windowErrorReference = undefined;
      widget._revealedReference = undefined;
      if (reference) return widget._revealReference(reference, false);
    }),
  );
  widget._actionbarWidget.push(actions, { icon: true, label: false, index: 0 });
  widget.onDidClose(onClose);
  let model,
    showGeneration = 0,
    disposed = false,
    shown = false;
  return {
    history(entries, cursor, total) {
      actions[0].enabled = cursor > 0;
      actions[1].enabled = cursor < total - 1;
      widget.setHistoryTrail(entries, cursor, jump);
    },
    historyState(message) {
      widget.peekHistoryStatus.textContent = message;
      widget.peekHistoryStatus.title = message;
      widget.peekHistoryStatus.hidden = !message;
    },
    pagination(previous, next) {
      paging[0].enabled = previous;
      paging[1].enabled = next;
    },
    pageState(message) {
      widget.referencePageStatus.textContent = message;
      widget.referencePageStatus.title = message;
      widget.referencePageStatus.hidden = !message;
    },
    captureState() {
      if (disposed) return undefined;
      const reference = widget._revealedReference;
      if (!reference) return widget.windowRestore;
      const key = referenceKey(reference.link),
        pending = widget.windowRestore?.reference === key ? widget.windowRestore : undefined;
      return {
        reference: key,
        view:
          pending && widget.windowRestoreInteraction === widget.windowInteraction
            ? pending.view
            : (widget.captureWindowView() ?? pending?.view),
      };
    },
    get completionStatus() {
      if (disposed || widget.windowClosed || widget.isClosing) return "cancelled";
      if (widget.windowError) return "failed";
      return widget.windowReadyReference === widget._revealedReference &&
        widget.windowLease &&
        widget._preview.getModel() === widget.windowLease.model
        ? "ready"
        : "cancelled";
    },
    async show(position, links, title, state) {
      if (disposed) return;
      const ticket = ++showGeneration;
      widget.windowGeneration++;
      widget.windowRestore = state;
      const previous = model;
      model = new ReferencesModel([...links], title);
      // Tree expansion must not materialize every file/window. Relation records carry their own preview.
      for (const group of model.groups) {
        group.resolve = async () => group;
        group.getPreview = (child) => ({
          preview: () => ({
            value:
              child.link.preview ?? `${title} · ${child.range.startLineNumber}:${child.range.startColumn}`,
            highlight: child.link.highlight ?? { start: 0, end: title.length },
          }),
        });
      }
      widget._revealedReference = undefined;
      // One session keeps its original anchor. Re-adding the same zone on a
      // warm history/page switch temporarily detaches the action bar and can
      // swallow the next click, besides invalidating document geometry.
      if (!shown) {
        widget.show(position);
        shown = true;
      }
      widget.domNode.querySelector(".reference-zone-widget")?.setAttribute("aria-keyshortcuts", "Escape");
      await widget.setModel(model);
      previous?.dispose();
      if (disposed || ticket !== showGeneration) return;
      const selected = model.references.find(
        (reference) => referenceKey(reference.link) === state?.reference,
      );
      if (selected ?? model.references[0]) await widget.setSelection(selected ?? model.references[0]);
      if (disposed || ticket !== showGeneration) return;
      const view = widget.captureWindowView();
      if (widget._dim) widget._doLayoutBody(widget._dim.height, widget._dim.width);
      if (view) widget.restoreWindowView(view);
      widget._preview.render(true);
      revealHistoryStep(widget.historyTrail);
      revealArticlePeek(widget.domNode, widget._preview);
      publishPresentation();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      showGeneration++;
      widget.domNode.removeEventListener("keydown", keyboard, true);
      widget.dispose();
      model?.dispose();
      for (const action of actions) action.dispose();
    },
  };
}
