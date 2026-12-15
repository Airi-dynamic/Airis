import { SourceWindowSelection } from "./source-selection.mjs";
import { captureSourceView, restoreSourceView, sourceViewCovers } from "./source-view-state.mjs";
import { sourceFindRows } from "./find/source-find-results.mjs";
import { createReaderTaskBudget } from "../virtual/cooperative-yield.ts";
import { SourceNativeMap } from "../code/monaco/monaco-source-map.mjs";
import { requestSourcePosition } from "../code/monaco/monaco-source-position.mjs";
import { KeyCode, KeyMod } from "monaco-editor/editor/editor.api.js";
import { EditorOptions } from "monaco-editor/editor/common/config/editorOptions.js";
import { isMacintosh } from "monaco-editor/base/common/platform.js";

/** A file session owns logical addresses; Monaco owns only its current projection.
 * The loader and query use the ordinary authenticated source delivery path. */
export class SourceRangeSession {
  constructor(
    editor,
    { container, mapContainer, link, query, loadWindow, bindWindow, readCopy, report, onLease, complete },
  ) {
    Object.assign(this, {
      editor,
      container,
      mapContainer,
      link,
      query,
      loadWindow,
      bindWindow,
      report,
      onLease,
    });
    this.input = new AbortController();
    this.selection = new SourceWindowSelection(editor, {
      container,
      lease: () => this.lease,
      changing: () => this.changing,
      link: () => link,
      readCopy,
      readSource: (_link, address, signal) =>
        query(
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
      prepareRange: (range, signal) => this.prepareRange(range, signal),
      onNavigate: () => this.find?.cancelNavigation(),
      reportNavigationState: report,
      reportCopyState: report,
    });
    this.complete = complete;
    this.goto = editor.addAction({
      id: "airi.gotoSourcePosition",
      label: "转到源码行/列",
      keybindings: [(isMacintosh ? KeyMod.WinCtrl : KeyMod.CtrlCmd) | KeyCode.KeyG],
      precondition: "editorTextFocus",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 0.5,
      run: () => this.choosePosition(),
    });
    this.scroll = editor.onDidScrollChange((event) => {
      const find = editor.getContribution("editor.contrib.findController");
      if (
        this.changing ||
        event.scrollWidthChanged ||
        event.scrollHeightChanged ||
        (find?.getState().isRevealed && find.isFindInputFocused())
      ) {
        this.rememberScroll();
        return;
      }
      if (this.scrollFrame) return;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = 0;
        void this.scrollWindow().catch((error) => {
          if (!this.input.signal.aborted && error.name !== "AbortError")
            report(`相邻源码读取失败：${error.message}`);
        });
      });
    });
  }
  capture(options) {
    const state = captureSourceView(this.editor, this.lease, [], options);
    return state && this.selection.capture(state);
  }
  async searchScope(scope) {
    if (!scope) return null;
    const ranges = [],
      signal = this.input.signal,
      budget = createReaderTaskBudget(signal);
    const rows = scope.result
      ? sourceFindRows(scope.result, signal)
      : scope.ranges.map((value) => ({ value }));
    for await (const {
      value: [start, end],
    } of rows) {
      const first = this.lease.positions(start - this.lease.start),
        last = this.lease.positions(end - this.lease.start);
      ranges.push({
        startLineNumber: first.lineNumber,
        startColumn: first.column,
        endLineNumber: last.lineNumber,
        endColumn: last.column,
      });
      const pending = budget();
      if (pending) await pending;
    }
    signal.throwIfAborted();
    return ranges;
  }
  restore(state) {
    const restored = restoreSourceView(this.editor, this.lease, this.selection.project(this.lease, state), {
      padViewport: true,
    });
    if (!restored) return false;
    this.selection.adopt(state);
    this.selection.paint();
    this.rememberScroll();
    return true;
  }
  rememberScroll() {
    this.top = this.editor.getScrollTop();
    this.left = this.editor.getScrollLeft();
  }
  async choosePosition() {
    if (this.positionPicker || !this.lease) return;
    this.selection.cancelPendingInput();
    this.find?.cancelNavigation();
    const primary = this.selection.ranges?.[0]?.end,
      local =
        primary === undefined
          ? this.editor.getPosition()
          : primary >= this.lease.start && primary <= this.lease.end
            ? this.lease.positions(primary - this.lease.start)
            : undefined,
      current = local && {
        lineNumber: this.lease.firstLine + local.lineNumber - 1,
        column: local.column + (local.lineNumber === 1 ? this.lease.firstColumn - 1 : 0),
      },
      pending = requestSourcePosition(
        this.editor,
        current,
        this.lease.sourceGeometry?.lines ?? this.lease.model.getLineCount(),
        this.input.signal,
      );
    this.positionPicker = pending;
    let point;
    try {
      point = await pending;
    } catch (error) {
      if (!this.input.signal.aborted) this.report(`源码定位失败：${error.message}`);
    } finally {
      if (this.positionPicker === pending) this.positionPicker = undefined;
    }
    if (point && !this.input.signal.aborted)
      try {
        await this.goToPosition(point);
      } catch (error) {
        if (!this.input.signal.aborted && error.name !== "AbortError")
          this.report(`源码定位失败：${error.message}`);
      }
  }
  async goToPosition(point) {
    this.loading?.abort();
    this.changing = false;
    this.selection.cancelPendingInput();
    this.find?.cancelNavigation();
    if (this.link.completeSource) {
      const target = this.editor.getModel().validatePosition(point);
      this.editor.setPosition(target);
      this.editor.revealPositionInCenterIfOutsideViewport(target, 1);
      this.selection.reset();
      this.editor.focus();
      this.rememberScroll();
      return;
    }
    const task = (this.loading = new AbortController()),
      signal = AbortSignal.any([task.signal, this.input.signal]);
    for (const name of ["pointerdown", "keydown", "wheel", "touchstart", "input", "compositionstart"])
      this.container.addEventListener(name, () => task.abort(), { capture: true, passive: true, signal });
    let next;
    try {
      const file = this.lease,
        target = await this.query(
          {
            op: "source",
            textOnly: true,
            index: this.link.binding.index,
            variant: this.link.binding.variant,
            file: this.link.binding.location.file,
            // The authenticated position path ends in the last delivery
            // window before this logical point. That window also contains
            // the actual EOL when the requested column is beyond the row.
            position: { ...point, clamp: "line", affinity: "before" },
          },
          signal,
        ),
        offset = target.offset,
        height = this.editor.getLayoutInfo().height,
        lineHeight = this.editor.getOption(EditorOptions.lineHeight.id),
        globalTop = (point.lineNumber - 1) * lineHeight,
        scrollTop = Math.min(
          Math.max(0, globalTop - height / 2),
          Math.max(0, file.sourceGeometry.lines * lineHeight - height),
        ),
        state = {
          ...this.capture(),
          loadOffset: offset,
          anchor: offset,
          horizontalAnchor: offset,
          anchorTop: globalTop - scrollTop,
          anchorLeft: this.editor.getLayoutInfo().contentLeft,
          scrollLeft: 0,
          selections: [{ start: offset, end: offset }],
          sourceMatches: undefined,
          sourceMatchBounds: undefined,
          markers: [],
        };
      if (offset >= file.start && offset <= file.end) {
        this.changing = true;
        try {
          this.restore(state);
        } finally {
          this.changing = false;
        }
      } else {
        next = await this.loadWindow(this.link, offset, signal);
        await this.selection.prepareMatches(next, state, signal);
        await this.find?.prepareProjection(next, signal);
        signal.throwIfAborted();
        this.install(next);
        this.restore(state);
      }
      this.editor.focus();
      this.map?.schedule();
    } finally {
      if (next && next !== this.lease) next.dispose();
      if (this.loading === task) this.loading = undefined;
      task.abort();
    }
  }
  async open(offset, state) {
    const signal = this.input.signal;
    let next;
    try {
      next = await this.loadWindow(this.link, state?.loadOffset ?? state?.anchor ?? offset, signal);
      if (state && !sourceViewCovers(next, this.selection.project(next, state)) && next.extend) {
        const center = next;
        next = await center.extend();
        center.dispose();
      }
      signal.throwIfAborted();
      await this.selection.prepareMatches(next, state, signal);
      signal.throwIfAborted();
      this.install(next);
      if (!state || !this.restore(state)) {
        this.changing = true;
        try {
          this.editor.setSelection(next.selection);
          this.editor.revealRangeInCenter(next.selection, 1);
          this.selection.reset();
        } finally {
          this.changing = false;
        }
      }
      this.rememberScroll();
    } finally {
      if (next && next !== this.lease) next.dispose();
    }
  }
  install(next) {
    const previous = this.lease,
      editor = this.editor,
      view = this.capture(),
      controller = editor.getContribution("editor.contrib.findController"),
      findFocused = controller?.getState().isRevealed && controller.isFindInputFocused(),
      focused = editor.hasTextFocus();
    const focus = () => {
      if (findFocused) controller._widget?.focusFindInput();
      else if (focused) editor.focus();
    };
    this.changing = true;
    this.find?.beginProjection();
    this.bindings?.dispose();
    this.bindings = null;
    try {
      this.lease = next;
      editor.setModel(next.model);
      editor.updateOptions({
        padding: { top: 0, bottom: 0 },
        lineNumbers: (n) => String(n + next.firstLine - 1),
        lineNumbersMinChars: Math.max(
          5,
          String(next.sourceGeometry?.lines ?? next.model.getLineCount()).length,
        ),
        minimap: { enabled: true },
        folding: false,
        scrollbar: { vertical: this.link.completeSource ? "auto" : "hidden" },
      });
      this.bindings = this.bindWindow(next);
      focus();
    } catch (error) {
      this.lease = previous;
      editor.setModel(previous?.model ?? null);
      if (previous) {
        editor.updateOptions({ lineNumbers: (n) => String(n + previous.firstLine - 1) });
        this.bindings = this.bindWindow(previous);
        if (view) this.restore(view);
        focus();
      }
      throw error;
    } finally {
      this.find?.endProjection();
      this.changing = false;
    }
    this.onLease(next, this.bindings);
    if (!this.find)
      this.find = globalThis.__AIRI_SOURCE_FIND__(editor, {
        query: this.query,
        binding: this.link.binding,
        getLease: () => this.lease,
        selections: () => this.selection.ranges,
        selectionResult: () => this.selection.matches,
        scopeProjection: (result) =>
          this.selection.projectedMatches(this.lease, result).map(({ start, end }) => [start, end]),
        prepareProjection: (lease, result, signal) =>
          this.selection.prepareMatches(lease, { sourceMatches: result }, signal),
        selectMatches: (ready, signal) => this.selection.selectMatches(ready, signal),
        selectRanges: (ranges) => {
          this.selection.setRanges(
            ranges.map(([start, end]) => ({ start, end })),
            true,
          );
          this.selection.paint();
        },
        reveal: (range, signal) => this.prepareRange(range, signal),
        requireComplete: this.link.completeSource ? undefined : this.complete,
        nativeRegex: Boolean(this.link.completeSource),
        reportError: (error) => this.report(error ? `源码查找失败：${error.message}` : ""),
      });
    previous?.dispose();
    if (!this.link.completeSource && next.sourceGeometry && this.mapContainer) {
      this.map ??= new SourceNativeMap(this, this.mapContainer);
      this.map.schedule();
    }
  }
  /** Source-map navigation moves the camera; explicit columns use goToPosition. */
  async scrollToLine(line, top) {
    this.loading?.abort();
    const task = (this.loading = new AbortController()),
      signal = AbortSignal.any([task.signal, this.input.signal]);
    let next;
    try {
      const target = await this.query(
          {
            op: "source",
            textOnly: true,
            index: this.link.binding.index,
            variant: this.link.binding.variant,
            file: this.link.binding.location.file,
            position: { lineNumber: line, column: 1 },
          },
          signal,
        ),
        offset = target.offset,
        state = this.capture();
      signal.throwIfAborted();
      const view = {
        ...state,
        loadOffset: offset,
        anchor: offset,
        horizontalAnchor: offset,
        anchorTop: top,
        // The new row is a vertical anchor, not a request to reveal column 1.
        // Retain the captured horizontal camera through native scroll clamping.
        anchorLeft: undefined,
      };
      if (offset >= this.lease.start && offset <= this.lease.end) {
        this.changing = true;
        try {
          this.restore(view);
        } finally {
          this.changing = false;
        }
      } else {
        next = await this.loadWindow(this.link, offset, signal);
        await this.selection.prepareMatches(next, view, signal);
        await this.find?.prepareProjection(next, signal);
        signal.throwIfAborted();
        this.install(next);
        this.restore(view);
      }
      this.map?.schedule();
    } finally {
      if (next && next !== this.lease) next.dispose();
    }
  }
  async prepareRange([start, end], signal) {
    const current = this.lease;
    if (start >= current.start && end <= current.end) return;
    this.loading?.abort();
    const task = (this.loading = new AbortController()),
      lifetime = AbortSignal.any([signal, task.signal, this.input.signal]);
    let next;
    try {
      next = await this.loadWindow(this.link, start, lifetime);
      if (end > next.end && next.extend) {
        const center = next;
        next = await center.extend();
        center.dispose();
      }
      await this.find?.prepareProjection(next, lifetime);
      lifetime.throwIfAborted();
      this.install(next);
      this.rememberScroll();
    } finally {
      if (next && next !== this.lease) next.dispose();
    }
  }
  async scrollWindow() {
    const current = this.lease,
      editor = this.editor;
    if (!current || this.changing || this.input.signal.aborted) return;
    const top = editor.getScrollTop(),
      left = editor.getScrollLeft(),
      layout = editor.getLayoutInfo(),
      visible = editor.getVisibleRanges()[0];
    if (!visible) return;
    let offset, anchorLine;
    if (current.start && top < layout.height && top < this.top) offset = current.start - 1;
    else if (
      current.end < current.bytes &&
      top > this.top &&
      top + layout.height * 2 > editor.getScrollHeight()
    )
      offset = current.end;
    if (
      offset === undefined &&
      left < this.left &&
      current.start &&
      current.firstColumn > 1 &&
      visible.startLineNumber === 1 &&
      left < layout.contentWidth
    ) {
      offset = current.start - 1;
      anchorLine = 1;
    } else if (offset === undefined && left > this.left) {
      const last = current.model.getLineCount(),
        end = editor.getScrolledVisiblePosition({
          lineNumber: last,
          column: current.model.getLineMaxColumn(last),
        });
      if (
        current.end < current.bytes &&
        !/[\r\n]$/u.test(current.text) &&
        visible.endLineNumber === last &&
        end &&
        end.left < layout.contentLeft + layout.contentWidth * 2
      ) {
        offset = current.end;
        anchorLine = last;
      }
    }
    this.rememberScroll();
    if (offset === undefined) return;
    const options = { preferVisibleCaret: false, anchorLine },
      initial = this.capture(options);
    if (!initial) return;
    this.loading?.abort();
    const task = (this.loading = new AbortController()),
      signal = AbortSignal.any([task.signal, this.input.signal]);
    this.changing = true;
    let next;
    try {
      next = await this.loadWindow(this.link, offset, signal);
      if (next.extend && !sourceViewCovers(next, this.selection.project(next, initial))) {
        const center = next;
        next = await center.extend();
        center.dispose();
      }
      signal.throwIfAborted();
      let state = this.capture(options);
      if (!state || !sourceViewCovers(next, this.selection.project(next, state))) return;
      await this.selection.prepareMatches(next, state, signal);
      await this.find?.prepareProjection(next, signal);
      signal.throwIfAborted();
      const matches = state.sourceMatches;
      state = this.capture(options);
      if (
        !state ||
        state.sourceMatches !== matches ||
        !sourceViewCovers(next, this.selection.project(next, state))
      )
        return;
      this.install(next);
      this.restore(state);
    } finally {
      if (next && next !== this.lease) next.dispose();
      if (this.loading === task) this.changing = false;
    }
  }
  dispose() {
    if (this.input.signal.aborted) return;
    this.input.abort();
    this.loading?.abort();
    cancelAnimationFrame(this.scrollFrame);
    this.scroll.dispose();
    this.goto.dispose();
    this.map?.dispose();
    this.selection.dispose();
    this.find?.dispose();
    this.bindings?.dispose();
    if (this.editor.getModel() === this.lease?.model) this.editor.setModel(null);
    this.lease?.dispose();
    this.lease = this.bindings = this.find = null;
  }
}
