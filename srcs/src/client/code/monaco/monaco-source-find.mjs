import { sourceWindowPoint } from "../../../shared/source/source-window-geometry.mjs";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield.ts";
import { Range } from "monaco-editor/editor/common/core/range.js";
import { FindModelBoundToEditorModel } from "monaco-editor/editor/contrib/find/browser/findModel.js";
import { FindDecorations } from "monaco-editor/editor/contrib/find/browser/findDecorations.js";
import { EditorOptions } from "monaco-editor/editor/common/config/editorOptions.js";
import {
  NextMatchFindAction,
  PreviousMatchFindAction,
} from "monaco-editor/editor/contrib/find/browser/findController.js";
import { alert as announce } from "monaco-editor/base/browser/ui/aria/aria.js";
import {
  sourceFindRow,
  sourceFindNear,
  sourceFindRange,
  sourceFindRows,
} from "../../source/find/source-find-results.mjs";
import { sourceRegexPlan } from "../../source/find/source-regex-plan.mjs";

// Complete results contain only immutable CAS root references. Share this
// small LRU across Peek and source visits so changing surfaces does not rescan
// the same frozen file. In-flight scans retain their independent lifetimes.
const completed = new Map();
let completedBytes = 0;
addEventListener("pagehide", () => {
  completed.clear();
  completedBytes = 0;
});

/** Keep the upstream Find widget, commands, focus and animation. Only the
 * literal-search model is replaced for this source editor and this lease. */
export function bindSourceFind(
  editor,
  {
    query,
    binding,
    lease,
    getLease,
    reveal,
    selections,
    selectionResult,
    selectRanges,
    selectMatches,
    scopeProjection,
    prepareProjection,
    requireComplete,
    nativeRegex = false,
    reportError,
  },
) {
  const controller = editor.getContribution("editor.contrib.findController"),
    state = controller.getState(),
    changeState = state.change,
    disposeModel = controller.disposeModel,
    canNavigateInLoop = state.canNavigateInLoop,
    canNavigateForward = state.canNavigateForward,
    start = controller._start;
  let active = true,
    widget,
    updateCount,
    getAriaLabel;
  let projectionDepth = 0,
    projectionState;
  const currentLease = () => getLease?.() ?? lease,
    view = () => currentLease().view ?? currentLease(),
    owns = () => active && editor.getModel() === currentLease()?.model,
    offset = (point) => view().start + currentLease().positions.byteOffset(point),
    selected = () => {
      const value = selections?.()?.[0];
      if (value) return [Math.min(value.start, value.end), Math.max(value.start, value.end)];
      const native = editor.getSelection();
      return [offset(native.getStartPosition()), offset(native.getEndPosition())];
    },
    range = ([start, end]) => {
      const current = view(),
        point = (value) =>
          currentLease().positions(Math.max(current.start, Math.min(current.end, value)) - current.start),
        first = point(start),
        last = point(end);
      return new Range(first.lineNumber, first.column, last.lineNumber, last.column);
    };
  const sourcePoint = async (offset, signal) => {
    const current = currentLease(),
      projected = current.view ?? current;
    if (offset >= projected.start && offset <= projected.end) {
      const point = current.positions(offset - projected.start);
      return {
        lineNumber: projected.firstLine + point.lineNumber - 1,
        column: point.column + (point.lineNumber === 1 ? (current.firstColumn ?? 1) - 1 : 0),
      };
    }
    const part = await query(
      {
        op: "source",
        textOnly: true,
        index: binding.index,
        variant: binding.variant,
        file: binding.location.file,
        offset,
      },
      signal,
    );
    signal.throwIfAborted();
    return sourceWindowPoint(part, offset);
  };

  const sourceMode = () =>
    !state.isRegex ||
    sourceRegexPlan(state.searchString).kind !== "full" ||
    (!nativeRegex && !!requireComplete);
  function createModel() {
    return sourceMode() ? new SourceFindModel() : new FindModelBoundToEditorModel(editor, state);
  }
  function presentation() {
    if (!state.isRevealed || !controller._widget) return;
    if (!widget) {
      widget = controller._widget;
      updateCount = widget._updateMatchesCount;
      getAriaLabel = widget._getAriaLabel;
      widget._getAriaLabel = function (label, currentMatch, searchString) {
        const summary = getAriaLabel.call(this, label, null, searchString),
          model = editor.getModel();
        if (
          !owns() ||
          !state.matchesCount ||
          !currentMatch ||
          currentMatch.startLineNumber < 1 ||
          currentMatch.startLineNumber > model.getLineCount()
        )
          return summary;
        const lineNumber = currentMatch.startLineNumber,
          first = model.validatePosition({
            lineNumber,
            column: Math.max(1, currentMatch.startColumn - 80),
          }),
          last = model.validatePosition({ lineNumber, column: currentMatch.startColumn + 160 }),
          preview = model.getValueInRange(new Range(lineNumber, first.column, lineNumber, last.column)),
          before = first.column > 1 ? "…" : "",
          after = last.column < model.getLineMaxColumn(lineNumber) ? "…" : "";
        // Native formatting reads an entire line before aria.alert truncates it.
        // Keep the actual match address and only read its nearby text instead.
        return `${before}${preview}${after}，${summary}，第 ${lineNumber} 行，第 ${currentMatch.startColumn} 列`;
      };
      widget._updateMatchesCount = function () {
        if (!owns() || !sourceMode()) {
          this._matchesCount.removeAttribute("aria-label");
          return updateCount.call(this);
        }
        const actual = controller._model?.airiSourceFind ? controller._model : null,
          identity = actual?.queryIdentity,
          current =
            identity &&
            identity.text === state.searchString &&
            identity.isRegex === state.isRegex &&
            identity.matchCase === state.matchCase &&
            identity.wholeWord === state.wholeWord &&
            (projectionDepth || identity.scope === state.searchScope),
          model = current ? actual : { pending: !!state.searchString },
          count = current ? state.matchesCount : 0,
          label = model.error
            ? "查找失败"
            : model.pending
              ? `${count.toLocaleString()} · 正在查找…`
              : count
                ? `${state.matchesPosition || "?"} / ${count.toLocaleString()}`
                : state.searchString
                  ? "没有结果"
                  : "";
        this._matchesCount.textContent = label;
        this._matchesCount.title = model.error?.message ?? (model.pending ? "正在读取完整源码" : "");
        this._matchesCount.setAttribute("aria-label", label);
        const announcement = JSON.stringify([state.searchString, state.matchCase, state.wholeWord, label]);
        if (!projectionDepth && !model.pending && announcement !== this._airiSourceAnnouncement) {
          const point = model.currentOrdinal === state.matchesPosition ? model.currentPoint : null;
          // A logical primary selection can be outside the current model.
          // Never turn its clipped native range into a fictitious source address.
          const address = point ? `，第 ${point.lineNumber} 行，第 ${point.column} 列` : "";
          if (label || state.searchString) announce(`${label}，查找 ${state.searchString}${address}`);
          this._airiSourceAnnouncement = announcement;
        }
        this._domNode.classList.toggle(
          "no-results",
          !model.pending && !model.error && !!state.searchString && !count,
        );
      };
    }
    widget._updateMatchesCount();
    widget._updateButtons();
  }

  class SourceFindModel {
    airiSourceFind = true;
    pending = false;
    constructor() {
      this.waiters = new Set();
      this.captureScopes();
      this.decorations = editor.createDecorationsCollection();
      this.listeners = [
        state.onFindReplaceStateChange((event) => {
          // Closing the widget also clears its scope. An already accepted
          // select-all still owns the old query/scope until its logical root
          // is handed off; this UI cleanup must not restart that query.
          if (this.selectionClosing && event.isRevealed) {
            if (!state.isRevealed) return;
            this.selectionClosing = false;
            this.captureScopes();
            this.restart(event.moveCursor);
            return;
          }
          if (
            !this.disposed &&
            !projectionDepth &&
            (event.searchString || event.isRegex || event.matchCase || event.wholeWord || event.searchScope)
          ) {
            if (event.searchScope) this.captureScopes();
            this.restart(event.moveCursor);
          }
        }),
        editor.onDidScrollChange(() => this.paint()),
        editor.onDidLayoutChange(() => this.paint()),
        editor.onMouseDown(() => this.cancelNavigation()),
        editor.onDidChangeCursorSelection((event) => {
          if (!this.moving && (!this.selecting || event.source !== "api") && !projectionDepth) {
            this.selectionRead?.abort();
            this.current();
          }
        }),
      ];
      this.restart(false);
    }
    captureScopes() {
      const logical = selections?.();
      this.logicalScopes = undefined;
      this.scopeResult = state.searchScope ? selectionResult?.() : undefined;
      if (this.scopeResult) {
        this.scopes = undefined;
        return;
      }
      const current = view();
      if (
        state.searchScope &&
        logical?.some(
          (range) =>
            Math.min(range.start, range.end) < current.start ||
            Math.max(range.start, range.end) > current.end,
        )
      ) {
        this.logicalScopes = logical
          .filter((range) => range.start !== range.end)
          .map((range) => [Math.min(range.start, range.end), Math.max(range.start, range.end)]);
        this.scopes = undefined;
        return;
      }
      const model = editor.getModel();
      this.scopes = state.searchScope
        ?.map((scope) => {
          let endLine = scope.endLineNumber,
            startColumn = scope.startColumn,
            endColumn = scope.endColumn;
          if (scope.startLineNumber !== endLine) {
            if (endColumn === 1) endLine--;
            startColumn = 1;
            endColumn = model.getLineMaxColumn(endLine);
          }
          return [
            offset({ lineNumber: scope.startLineNumber, column: startColumn }),
            offset({ lineNumber: endLine, column: endColumn }),
          ];
        })
        .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
      if (this.scopes) {
        let write = 0;
        for (const scope of this.scopes) {
          const previous = this.scopes[write - 1];
          if (previous && scope[0] < previous[1]) previous[1] = Math.max(previous[1], scope[1]);
          else this.scopes[write++] = scope;
        }
        this.scopes.length = write;
      }
    }
    restart(moveCursor) {
      this.currentPoint = undefined;
      this.currentOrdinal = 0;
      this.queryIdentity = {
        text: state.searchString,
        isRegex: state.isRegex,
        matchCase: state.matchCase,
        wholeWord: state.wholeWord,
        scope: state.searchScope,
      };
      this.abort?.abort();
      this.abort = new AbortController();
      this.result = null;
      this.error = null;
      reportError(null);
      this.commands = moveCursor ? [{ initial: true }] : [];
      this.pending = !!state.searchString;
      this.decorations.clear();
      state.changeMatchInfo(0, 0, null);
      const signal = this.abort.signal;
      queueMicrotask(() => {
        if (signal.aborted) return;
        presentation();
        if (state.isRegex && requireComplete && sourceRegexPlan(state.searchString).kind === "full") {
          this.pending = true;
          presentation();
          void requireComplete().catch((error) => {
            if (signal.aborted) return;
            this.pending = false;
            this.error = error;
            reportError(error);
            presentation();
          });
          return;
        }
        if (!state.searchString) return;
        const scopes = this.scopes;
        const progress = (result) => {
          if (signal.aborted) return;
          this.result = result;
          this.pending = !result.complete;
          if (!this.pending) for (const finished of this.waiters) finished();
          if (!this.selectionClosing) {
            state.changeMatchInfo(state.matchesPosition, result.count, state.currentMatch);
            presentation();
            this.current();
            this.paint();
          }
          this.drain();
        };
        const request = {
            op: "source-find",
            index: binding.index,
            variant: binding.variant,
            file: binding.location.file,
            text: state.searchString,
            isRegex: state.isRegex,
            matchCase: state.matchCase,
            wholeWord: state.wholeWord,
            wordSeparators: editor.getOption(EditorOptions.wordSeparators.id),
            ...(this.scopeResult
              ? { scopeResult: this.scopeResult }
              : this.logicalScopes
                ? { logicalScopes: this.logicalScopes }
                : scopes
                  ? { scopes }
                  : {}),
          },
          key = JSON.stringify(request),
          known = completed.get(key);
        if (known) {
          completed.delete(key);
          completed.set(key, known);
          progress(known);
          return;
        }
        void query(request, signal, progress).then(
          (result) => {
            if (signal.aborted) return;
            if (key.length * 2 < 32768) {
              if (completed.has(key)) completedBytes -= key.length * 2;
              completed.delete(key);
              completed.set(key, result);
              completedBytes += key.length * 2;
              while (completed.size > 8 || completedBytes > 32768) {
                const oldest = completed.keys().next().value;
                completedBytes -= oldest.length * 2;
                completed.delete(oldest);
              }
            }
            progress(result);
          },
          (error) => {
            if (signal.aborted) return;
            this.error = error;
            this.pending = false;
            for (const finished of this.waiters) finished();
            state.changeMatchInfo(0, 0, null);
            presentation();
            reportError(error);
          },
        );
      });
    }
    row(result, ordinal, signal = this.abort.signal) {
      return sourceFindRow(result, ordinal, signal);
    }
    near(result, point, signal = this.abort.signal) {
      return sourceFindNear(result, point, signal);
    }
    current() {
      this.currentRead?.abort();
      if (!state.isRevealed) return;
      this.currentRead = new AbortController();
      const result = this.result,
        signal = AbortSignal.any([this.abort.signal, this.currentRead.signal]),
        revision = (this.currentRevision = (this.currentRevision ?? 0) + 1);
      if (!result?.count || !owns()) return;
      const [from, to] = selected();
      void (async () => {
        const row = await this.near(result, from, signal);
        if (signal.aborted || revision !== this.currentRevision) return;
        const selected = row && row.value[0] <= from && row.value[1] >= to,
          point = selected ? await sourcePoint(row.value[0], signal) : undefined;
        if (signal.aborted || revision !== this.currentRevision) return;
        this.currentPoint = point;
        this.currentOrdinal = selected ? row.ordinal + 1 : 0;
        state.changeMatchInfo(this.currentOrdinal, this.result.count, selected ? range(row.value) : null);
        presentation();
        this.paint();
      })().catch((error) => this.failed(error, signal));
    }
    paint() {
      this.paintRead?.abort();
      if (this.paintFrame || this.disposed) return;
      this.paintFrame = requestAnimationFrame(() => {
        this.paintFrame = 0;
        this.paintVisible();
      });
    }
    paintVisible() {
      if (!state.isRevealed) {
        this.decorations.clear();
        return;
      }
      this.paintRead = new AbortController();
      const result = this.result,
        signal = AbortSignal.any([this.abort.signal, this.paintRead.signal]),
        revision = (this.paintRevision = (this.paintRevision ?? 0) + 1);
      if (!result?.count || !owns()) return;
      const rect = editor.getDomNode().getBoundingClientRect(),
        layout = editor.getLayoutInfo(),
        selections = editor.getSelections(),
        intervals = [];
      // Horizontal clipping matters too: one visible line may be enormous.
      for (const visible of editor.getVisibleRanges())
        for (let line = visible.startLineNumber; line <= visible.endLineNumber; line++) {
          const y =
              rect.top +
              editor.getTopForLineNumber(line) -
              editor.getScrollTop() +
              editor.getOption(EditorOptions.lineHeight.id) / 2,
            left = editor.getTargetAtClientPoint(rect.left + layout.contentLeft + 1, y)?.position,
            right = editor.getTargetAtClientPoint(
              rect.left +
                Math.min(
                  layout.contentLeft + layout.contentWidth,
                  layout.minimap.minimapWidth ? layout.minimap.minimapLeft : Infinity,
                ) -
                2,
              y,
            )?.position,
            first = left?.lineNumber === line ? left : null,
            last = right?.lineNumber === line ? right : null;
          // A folded/unrendered row has no hit-testable horizontal viewport.
          // Falling back to its full line would enumerate arbitrary contents.
          if (first && last) intervals.push([offset(first), offset(last)]);
        }
      void (async () => {
        const decorations = [],
          seen = new Set();
        for (const [from, to] of intervals)
          for await (const row of sourceFindRange(result, from, to + 1, signal)) {
            if (row.value[1] < from || row.value[0] > to || seen.has(row.ordinal)) continue;
            seen.add(row.ordinal);
            const match = range(row.value),
              selected = selections.some((selection) => Range.equalsRange(selection, match));
            decorations.push({
              range: match,
              options: selected
                ? FindDecorations._CURRENT_FIND_MATCH_DECORATION
                : FindDecorations._FIND_MATCH_DECORATION,
            });
          }
        if (!signal.aborted && revision === this.paintRevision) this.decorations.set(decorations);
      })().catch((error) => this.failed(error, signal));
    }
    failed(error, signal) {
      if (!signal.aborted) reportError(error);
    }
    async drain() {
      const querySignal = this.abort.signal;
      if (this.draining === querySignal || !this.result) return;
      const began = this.result,
        move = (this.moveRead = new AbortController()),
        signal = AbortSignal.any([querySignal, move.signal]);
      this.draining = querySignal;
      let settle;
      const work = new Promise((resolve) => {
        settle = resolve;
      });
      this.navigationSettled = work;
      try {
        while (this.commands.length && !signal.aborted) {
          const command = this.commands[0],
            result = this.result,
            selection = selected();
          let ordinal = command.ordinal;
          if (ordinal === undefined) {
            const point = selection[command.back || command.initial ? 0 : 1];
            if (point >= result.searched && !result.complete) break;
            const near = await this.near(result, point, signal);
            ordinal = near
              ? near.ordinal +
                (command.back ? (near.value[0] >= point ? -1 : 0) : near.value[0] < point ? 1 : 0)
              : 0;
          }
          if (ordinal >= result.count || ordinal < 0) {
            if (!result.complete) break;
            if (!state._loop || !result.count) {
              this.commands.shift();
              continue;
            }
            ordinal = ordinal < 0 ? result.count - 1 : 0;
          }
          const row = await this.row(result, ordinal, signal);
          if (signal.aborted) break;
          this.commands.shift();
          if (!row) continue;
          this.currentRead?.abort();
          this.moving = move;
          let match;
          try {
            const previousModel = editor.getModel();
            await reveal?.(row.value, signal);
            if (signal.aborted || !owns()) break;
            this.currentRead?.abort();
            const point = await sourcePoint(row.value[0], signal);
            if (signal.aborted || !owns()) break;
            this.currentPoint = point;
            this.currentOrdinal = ordinal + 1;
            match = range(row.value);
            if (selectRanges) selectRanges([row.value]);
            else editor.setSelection(match);
            // A newly mounted window has no continuous scroll path from the
            // old one. Place the match after projecting the logical selection.
            editor.revealRangeInCenterIfOutsideViewport(match, previousModel === editor.getModel() ? 0 : 1);
          } finally {
            if (this.moving === move) this.moving = false;
          }
          if (state.isRevealed) state.changeMatchInfo(ordinal + 1, this.result.count, match);
          editor.pushUndoStop();
          this.paint();
          presentation();
          if (editor.getOption(EditorOptions.find.id).closeOnResult && controller.isFindInputFocused())
            controller.closeFindWidget();
        }
      } catch (error) {
        this.failed(error, signal);
      } finally {
        settle();
        if (this.navigationSettled === work) this.navigationSettled = undefined;
        if (this.draining === querySignal) {
          this.draining = null;
          if (!querySignal.aborted && (this.result !== began || move.signal.aborted) && this.commands.length)
            void this.drain();
        }
      }
    }
    cancelNavigation() {
      this.commands.length = 0;
      this.moveRead?.abort();
      this.currentRead?.abort();
      this.selectionRead?.abort();
      this.moving = false;
    }
    moveToNextMatch() {
      this.selectionRead?.abort();
      this.commands.push({});
      void this.drain();
    }
    moveToPrevMatch() {
      this.selectionRead?.abort();
      this.commands.push({ back: true });
      void this.drain();
    }
    moveToMatch(index) {
      this.selectionRead?.abort();
      this.commands.push({ ordinal: index });
      void this.drain();
    }
    selectAllMatches() {
      if (!this.pending && !this.result?.count) return;
      this.selectionRead?.abort();
      const task = (this.selectionRead = new AbortController()),
        signal = AbortSignal.any([this.abort.signal, task.signal]);
      const ready = async () => {
        if (this.pending) await this.finished(signal);
        // Keep the preceding user navigation's viewport, then apply all ranges
        // once. A fast result scan must not race its destination model commit.
        while (this.navigationSettled) {
          await this.navigationSettled;
          signal.throwIfAborted();
        }
        signal.throwIfAborted();
        if (this.error) throw this.error;
        return this.result;
      };
      if (selectMatches) {
        this.selecting = task;
        // Install the logical intent synchronously so Copy in the next input
        // event can await this result without reading an older native selection.
        void selectMatches(ready, signal)
          .then(() => {
            if (!signal.aborted) {
              this.current();
              this.paint();
            }
          })
          .catch((error) => this.failed(error, signal))
          .finally(() => {
            if (this.selecting === task) {
              this.selecting = null;
              if (this.selectionClosing && !state.isRevealed && controller._model === this)
                disposeModel.call(controller);
            }
          });
        return;
      }
      void (async () => {
        const result = await ready();
        if (!result?.count) return;
        const ranges = [],
          budget = createReaderTaskBudget(signal);
        for await (const row of sourceFindRows(result, signal)) {
          ranges.push(selectRanges ? row.value : range(row.value));
          const pending = budget();
          if (pending) await pending;
        }
        if (!signal.aborted) {
          this.selecting = task;
          try {
            if (selectRanges) selectRanges(ranges);
            else editor.setSelections(ranges);
          } finally {
            if (this.selecting === task) this.selecting = null;
          }
          this.current();
          this.paint();
        }
      })().catch((error) => this.failed(error, signal));
    }
    finished(signal) {
      return new Promise((resolve, reject) => {
        const complete = () => {
          cleanup();
          resolve();
        };
        const abort = () => {
          cleanup();
          reject(signal.reason);
        };
        const cleanup = () => {
          this.waiters.delete(complete);
          signal.removeEventListener("abort", abort);
        };
        signal.addEventListener("abort", abort, { once: true });
        this.waiters.add(complete);
        if (!this.pending) complete();
        if (signal.aborted) abort();
      });
    }
    replace() {}
    replaceAll() {}
    dispose() {
      this.disposed = true;
      this.abort.abort();
      this.currentRead?.abort();
      this.paintRead?.abort();
      if (this.paintFrame) cancelAnimationFrame(this.paintFrame);
      for (const listener of this.listeners) listener.dispose();
      this.decorations.clear();
      this.result = null;
    }
  }

  controller.disposeModel = function () {
    if (projectionDepth) return;
    if (owns() && !state.isRevealed && this._model?.airiSourceFind && this._model.selecting) {
      // Keep only this bounded transaction alive while the native widget
      // closes normally. Completion releases it; cursor/new query/session
      // cancellation still follows the existing model lifetime.
      this._model.selectionClosing = true;
      this._model.decorations.clear();
      return;
    }
    presentation();
    disposeModel.call(this);
    state.changeMatchInfo(state.matchesPosition, state.matchesCount, null);
    if (owns() && state.isRevealed) this._model = createModel();
  };
  if (getLease)
    controller._start = function (...args) {
      if (projectionDepth) return Promise.resolve();
      return start.apply(this, args);
    };
  // Native Find treats its capped count as a reason to keep looping. These
  // counts are exact; the user's loop option still applies beyond that cap.
  state.canNavigateInLoop = function () {
    return owns() && controller._model?.airiSourceFind ? this._loop : canNavigateInLoop.call(this);
  };
  state.canNavigateForward = function () {
    return owns() && controller._model?.airiSourceFind && controller._model.pending
      ? true
      : canNavigateForward.call(this);
  };
  // The upstream keyboard action expects a synchronous cursor change and
  // otherwise recreates its model. Claim only this editor's asynchronous Find
  // navigation; all other editors and native regex actions retain that path.
  const actions = [
    [NextMatchFindAction, "moveToNextMatch"],
    [PreviousMatchFindAction, "moveToPrevMatch"],
  ].map(([action, method]) =>
    action.addImplementation(1000, (_accessor, target) => {
      if (target !== editor || !owns() || !sourceMode()) return false;
      return (async () => {
        if (!controller._model?.airiSourceFind)
          await controller.start({
            forceRevealReplace: false,
            seedSearchStringFromSelection: state.searchString ? "none" : "single",
            seedSearchStringFromNonEmptySelection: false,
            seedSearchStringFromGlobalClipboard: true,
            shouldFocus: 0,
            shouldAnimate: true,
            updateSearchScope: false,
            loop: editor.getOption(EditorOptions.find.id).loop,
          });
        if (owns() && controller._model?.airiSourceFind) controller._model[method]();
        return true;
      })();
    }),
  );
  const queryFields = ["searchString", "isRegex", "matchCase", "wholeWord", "searchScope"];
  state.change = function (next, ...args) {
    const changed =
      !projectionDepth &&
      owns() &&
      queryFields.some((key) => next[key] !== undefined && next[key] !== this[key]);
    // The native widget formats the query event before native research runs.
    // Retire its old query range before dispatch, including equal-count cases.
    if (changed) this.changeMatchInfo(this.matchesPosition, this.matchesCount, null);
    const result = changeState.call(this, next, ...args);
    if (changed) presentation();
    return result;
  };
  const listener = state.onFindReplaceStateChange((event) => {
    if (
      event.currentMatch &&
      !event.searchString &&
      !event.matchesCount &&
      !event.matchesPosition &&
      !projectionDepth &&
      owns() &&
      state.isRevealed &&
      controller._model &&
      !controller._model.airiSourceFind
    )
      presentation();
    if (
      projectionDepth ||
      !owns() ||
      !state.isRevealed ||
      !(event.searchString || event.isRegex || event.isRevealed)
    )
      return;
    if (controller._model && !!controller._model.airiSourceFind === sourceMode()) return;
    disposeModel.call(controller);
    controller._model = createModel();
  });
  disposeModel.call(controller);
  if (state.isRevealed) controller._model = createModel();
  return {
    snapshot() {
      const model = controller._model;
      return model?.airiSourceFind ? { result: model.result, current: model.currentOrdinal } : null;
    },
    captureScope() {
      const model = controller._model;
      return model?.scopeResult
        ? { result: model.scopeResult }
        : model?.logicalScopes || model?.scopes
          ? { ranges: model.logicalScopes ?? model.scopes }
          : null;
    },
    cancelNavigation() {
      if (controller._model?.airiSourceFind) controller._model.cancelNavigation();
    },
    prepareProjection(lease, signal) {
      return prepareProjection?.(lease, controller._model?.scopeResult, signal);
    },
    beginProjection() {
      if (!sourceMode()) return;
      if (projectionDepth++ || !controller._model?.airiSourceFind) return;
      projectionState = {
        searchScope: state.searchScope,
        matchCase: state.matchCase,
        wholeWord: state.wholeWord,
        isRegex: state.isRegex,
        preserveCase: state.preserveCase,
      };
    },
    endProjection() {
      if (!projectionDepth) return;
      if (projectionDepth !== 1) {
        projectionDepth--;
        return;
      }
      if (projectionState) {
        const model = controller._model,
          scopes = model?.scopeResult ? scopeProjection?.(model.scopeResult) : undefined;
        state.change(
          {
            ...projectionState,
            searchScope: model?.scopeResult
              ? (scopes?.length ? scopes : [[view().start, view().start]]).map(range)
              : ((model?.logicalScopes ?? model?.scopes)?.map(range) ?? null),
          },
          false,
        );
        if (model?.queryIdentity) model.queryIdentity.scope = state.searchScope;
        projectionState = undefined;
      }
      projectionDepth = 0;
      controller._model?.current?.();
      controller._model?.paint?.();
    },
    dispose() {
      active = false;
      listener.dispose();
      for (const action of actions) action.dispose();
      controller.disposeModel = disposeModel;
      controller._start = start;
      state.change = changeState;
      state.canNavigateInLoop = canNavigateInLoop;
      state.canNavigateForward = canNavigateForward;
      disposeModel.call(controller);
      // Native research intentionally retains an undefined currentMatch.
      // Retire the old projection's local range before another model takes
      // over; its own research will publish the new count and position.
      state.changeMatchInfo(state.matchesPosition, state.matchesCount, null);
      if (widget) {
        widget._updateMatchesCount = updateCount;
        widget._getAriaLabel = getAriaLabel;
        widget._matchesCount.removeAttribute("aria-label");
        delete widget._airiSourceAnnouncement;
      }
    },
  };
}
