import { isMacintosh } from "monaco-editor/base/common/platform.js";
import { EditorOptions } from "monaco-editor/editor/common/config/editorOptions.js";
import { createReaderTaskBudget } from "../virtual/cooperative-yield.ts";
import { sourceLineRange, sourceLineEdge } from "./source-line-ranges.mjs";
import { sourceWindowPoint, sourceWindowNewlines } from "../../shared/source/source-window-geometry.mjs";
import { sourceFindRow, sourceFindRange, sourceFindRows } from "./find/source-find-results.mjs";
import { createSourceWindowAccess } from "./source-window-access.mjs";
import { sourceHorizontalLeavesWindow, sourceHorizontalStep } from "./source-horizontal-move.mjs";
import { copyReaderText } from "../clipboard.ts";

/** Source selections use immutable UTF-8 addresses. The editor paints only
 * their intersection with its current model; copying reads the complete range. */
export class SourceWindowSelection {
  constructor(
    editor,
    {
      container,
      lease,
      changing,
      link,
      readCopy,
      readSource,
      prepareRange,
      onNavigate,
      reportCopyState,
      reportNavigationState,
    },
  ) {
    Object.assign(this, {
      editor,
      lease,
      changing,
      link,
      readCopy,
      readSource,
      prepareRange,
      onNavigate,
      reportCopyState,
      reportNavigationState,
    });
    this.ranges = null;
    this.matchWindows = new WeakMap();
    this.applying = false;
    this.input = new AbortController();
    const host = container,
      signal = this.input.signal;
    host.addEventListener(
      "keydown",
      (event) => {
        this.extending = event.shiftKey;
        if (["Control", "Meta", "Shift", "Alt"].includes(event.key)) return;
        this.findIntent?.abort();
        const copying = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "c";
        if (editor.hasTextFocus() && !event.altKey) {
          if (
            !(event.ctrlKey || event.metaKey) &&
            (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
            this.needsHorizontalMove(event.key === "ArrowRight", event.shiftKey)
          ) {
            event.preventDefault();
            event.stopPropagation();
            this.navigateHorizontal(event.key === "ArrowRight", event.shiftKey);
            return;
          }
          const lineKey =
            isMacintosh && event.metaKey
              ? event.key === "ArrowLeft"
                ? "Home"
                : event.key === "ArrowRight"
                  ? "End"
                  : undefined
              : !(event.ctrlKey || event.metaKey)
                ? event.key
                : undefined;
          if ((lineKey === "Home" || lineKey === "End") && this.needsLineEdge(lineKey === "End")) {
            event.preventDefault();
            event.stopPropagation();
            this.navigateLineEdge(lineKey === "End", event.shiftKey);
            return;
          }
        }
        if (!editor.hasTextFocus() || event.altKey || !(event.ctrlKey || event.metaKey)) {
          if (!copying) this.cancelNavigation();
          return;
        }
        const key =
          isMacintosh && event.metaKey
            ? event.key === "ArrowUp"
              ? "Home"
              : event.key === "ArrowDown"
                ? "End"
                : event.key
            : event.key;
        if (key === "Home" || key === "End") {
          event.preventDefault();
          event.stopPropagation();
          this.navigateEdge(key === "End", event.shiftKey);
        } else if (event.key.toLowerCase() === "a") {
          this.cancelNavigation();
          const current = lease();
          if (!current) return;
          event.preventDefault();
          event.stopPropagation();
          this.setRanges([{ start: 0, end: current.bytes }]);
          this.paint();
        } else if (event.key.toLowerCase() === "c" && this.copy()) {
          event.preventDefault();
          event.stopPropagation();
        } else if (!copying) this.cancelNavigation();
      },
      { capture: true, signal },
    );
    host.addEventListener(
      "airi:code-find",
      (event) => {
        this.findIntent?.abort();
        if (!this.navigation) return;
        event.stopImmediatePropagation();
        const intent = (this.findIntent = new AbortController()),
          signal = AbortSignal.any([this.input.signal, intent.signal]),
          link = this.link();
        void (async () => {
          // Open/focus the upstream widget immediately. Input remains native;
          // only an untouched seed is refreshed after the destination commits.
          await this.editor.getAction("actions.find")?.run();
          signal.throwIfAborted();
          const controller = this.editor.getContribution("editor.contrib.findController"),
            state = controller.getState(),
            initial = [state.searchString, state.matchCase, state.wholeWord, state.isRegex];
          // Seeding Find is an input operation on the logical destination.
          // Wait for its model commit, rather than sampling the retained view.
          while (this.navigation) {
            const pending = this.navigation;
            await pending.settled;
            signal.throwIfAborted();
            if (pending.signal.aborted) return;
            if (pending.error) throw pending.error;
          }
          if (this.link() !== link || !this.lease()) return;
          if (
            !state.isRevealed ||
            !controller.isFindInputFocused() ||
            initial.some(
              (value, i) =>
                value !== [state.searchString, state.matchCase, state.wholeWord, state.isRegex][i],
            )
          )
            return;
          await this.editor.getAction("actions.find")?.run();
        })()
          .catch((error) => {
            if (!signal.aborted) this.reportNavigationState(`源码查找准备失败：${error.message}`);
          })
          .finally(() => {
            if (this.findIntent === intent) this.findIntent = undefined;
          });
      },
      { capture: true, signal },
    );
    for (const name of ["input", "compositionstart", "paste"])
      host.addEventListener(
        name,
        () => {
          if (!this.findIntent) return;
          this.findIntent.abort();
          this.cancelNavigation();
        },
        { capture: true, signal },
      );
    host.addEventListener(
      "keyup",
      (event) => {
        this.extending = event.shiftKey;
      },
      { capture: true, signal },
    );
    host.addEventListener(
      "pointerdown",
      (event) => {
        this.findIntent?.abort();
        this.cancelNavigation();
        this.extending = event.shiftKey;
        this.dragging = true;
        this.resetAnchor = !event.shiftKey;
      },
      { capture: true, signal },
    );
    addEventListener(
      "pointerdown",
      () => {
        this.findIntent?.abort();
        this.cancelNavigation();
      },
      { capture: true, signal },
    );
    addEventListener(
      "pointerup",
      () => {
        this.dragging = false;
        this.resetAnchor = false;
      },
      { capture: true, signal },
    );
    host.addEventListener(
      "copy",
      (event) => {
        if (!editor.hasTextFocus() || !this.copy()) return;
        event.preventDefault();
        event.stopPropagation();
      },
      { capture: true, signal },
    );
    this.selection = editor.onDidChangeCursorSelection((event) => {
      const current = lease();
      if (!current || this.applying || changing() || editor.getModel() !== current.model) return;
      const next = this.native();
      const keepAnchor = event.source !== "api" && !this.resetAnchor && (this.extending || this.dragging);
      if (keepAnchor && this.ranges?.length === next.length)
        next.forEach((range, index) => {
          range.start = this.ranges[index].start;
        });
      this.setRanges(next, event.source === "api");
      this.resetAnchor = false;
    });
  }
  native() {
    const lease = this.lease();
    return (this.editor.getSelections() ?? []).map((range) => ({
      start:
        lease.start +
        lease.positions.byteOffset({
          lineNumber: range.selectionStartLineNumber,
          column: range.selectionStartColumn,
        }),
      end:
        lease.start +
        lease.positions.byteOffset({ lineNumber: range.positionLineNumber, column: range.positionColumn }),
    }));
  }
  reset() {
    this.setRanges(this.native());
    this.extending = this.dragging = this.resetAnchor = false;
  }
  capture(view) {
    return this.ranges
      ? {
          ...view,
          selections: this.ranges.map((range) => ({ ...range })),
          sourceMatches: this.matches,
          sourceMatchBounds: this.matchBounds,
        }
      : view;
  }
  setRanges(ranges, preserveIntent = false) {
    if (!preserveIntent) this.matchIntent = undefined;
    this.matches = undefined;
    this.matchBounds = undefined;
    this.ranges = ranges;
  }
  async selectMatches(ready, signal) {
    const intent = {},
      previous = this.matches;
    this.matchIntent = intent;
    // This promise is also the copy source while Find is preparing its result
    // or finishing the preceding requested navigation.
    intent.result = ready().then((result) => (result?.count ? result : previous));
    try {
      const result = await intent.result;
      signal.throwIfAborted();
      if (this.matchIntent !== intent || !result?.count) return;
      const first = await sourceFindRow(result, 0, signal),
        last = await sourceFindRow(result, result.count - 1, signal);
      signal.throwIfAborted();
      if (this.matchIntent !== intent) return;
      this.matches = result;
      this.matchBounds = { first: first.value, last: last.value };
      this.ranges = [{ start: first.value[0], end: first.value[1] }];
      await this.prepareMatches(this.lease(), this.capture({}), signal);
      signal.throwIfAborted();
      if (this.matchIntent === intent) this.paint();
    } finally {
      if (this.matchIntent === intent) this.matchIntent = undefined;
    }
  }
  async prepareMatches(lease, view, signal) {
    const result = view?.sourceMatches;
    if (!result || this.matchWindows.get(lease)?.has(result)) return;
    const ranges = [],
      budget = createReaderTaskBudget(signal);
    for await (const row of sourceFindRange(result, lease.start, lease.end + 1, signal)) {
      const [start, end] = row.value;
      if (start < lease.end && end > lease.start) {
        // Monaco merges touching native selections after applying its cursor
        // cap. Union the visual projection first; the root still retains each
        // occurrence separately for copying and Find-in-Selection semantics.
        const previous = ranges[ranges.length - 1];
        if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
        else ranges.push({ start, end });
      }
      const pending = budget();
      if (pending) await pending;
    }
    signal.throwIfAborted();
    let prepared = this.matchWindows.get(lease);
    if (!prepared) this.matchWindows.set(lease, (prepared = new Map()));
    prepared.set(result, ranges);
    if (prepared.size > 2) prepared.delete(prepared.keys().next().value);
  }
  projectedMatches(lease = this.lease(), result = this.matches) {
    return this.matchWindows.get(lease)?.get(result) ?? this.ranges ?? [];
  }
  visibleRanges(lease, ranges, fallback = this.ranges ?? []) {
    const visible = ranges.filter((range) => {
      const start = Math.min(range.start, range.end),
        end = Math.max(range.start, range.end);
      return start === end
        ? start >= lease.start && start <= lease.end
        : start < lease.end && end > lease.start;
    });
    // Keep an input caret if all logical selections are elsewhere. Do not
    // create one collapsed native cursor for every off-window occurrence.
    return visible.length ? visible : (ranges.length ? ranges : fallback).slice(0, 1);
  }
  project(lease, view) {
    const clamp = (offset) => Math.max(lease.start, Math.min(lease.end, offset));
    return {
      ...view,
      selections: this.visibleRanges(
        lease,
        view.sourceMatches && this.matchWindows.get(lease)?.has(view.sourceMatches)
          ? this.matchWindows.get(lease).get(view.sourceMatches)
          : (view.selections ?? []),
        view.selections ?? [],
      ).map((range) => ({
        start: clamp(range.start),
        end: clamp(range.end),
      })),
      markers: (view.markers ?? []).filter((range) => range.start >= lease.start && range.end <= lease.end),
    };
  }
  adopt(view) {
    const lease = this.lease(),
      canonical = (offset) =>
        offset >= lease.start && offset <= lease.end
          ? lease.start + lease.positions.byteOffset(lease.positions(offset - lease.start))
          : offset;
    this.setRanges(
      // A model ending in CR temporarily represents the following row at the
      // byte before a not-yet-loaded LF. Once both halves are present, keep
      // the native caret's canonical address after the complete CRLF. Otherwise
      // Shift+Left preserves an anchor inside the pair and copies only CR.
      (view.selections ?? []).map((range) => ({ start: canonical(range.start), end: canonical(range.end) })),
      true,
    );
    this.matches = view.sourceMatches;
    this.matchBounds = view.sourceMatchBounds;
  }
  paint() {
    const lease = this.lease(),
      point = (offset) =>
        lease.positions(Math.max(0, Math.min(lease.end - lease.start, offset - lease.start)));
    this.applying = true;
    try {
      this.editor.setSelections(
        this.visibleRanges(lease, this.matches ? this.projectedMatches(lease) : this.ranges).map((range) => {
          const start = point(range.start),
            end = point(range.end);
          return {
            selectionStartLineNumber: start.lineNumber,
            selectionStartColumn: start.column,
            positionLineNumber: end.lineNumber,
            positionColumn: end.column,
          };
        }),
      );
    } finally {
      this.applying = false;
    }
  }
  cancelNavigation() {
    if (!this.navigation) return;
    this.navigation.abort();
    this.navigation.commit?.abort();
    this.navigation = undefined;
    this.reportNavigationState("");
  }
  cancelPendingInput() {
    this.cancelNavigation();
    this.findIntent?.abort();
    this.matchIntent = undefined;
  }
  needsLineEdge(atEnd) {
    if (this.navigation) return true;
    if (this.matches || this.editor.getOption(EditorOptions.wrappingInfo.id).isViewportWrapping) return false;
    const lease = this.lease();
    if (!lease) return false;
    return (this.ranges ?? this.native()).some(({ end }) => {
      if (end < lease.start || end > lease.end) return true;
      const point = lease.positions(end - lease.start);
      return atEnd
        ? point.lineNumber === lease.model.getLineCount() &&
            lease.end < lease.bytes &&
            !/[\r\n]$/u.test(lease.text)
        : point.lineNumber === 1 && lease.start > 0 && lease.firstColumn > 1;
    });
  }
  needsHorizontalMove(right, extend) {
    if (this.editor.getOption(EditorOptions.stickyTabStops.id)) return false;
    if (this.navigation) return true;
    if (this.matches) return false;
    const lease = this.lease();
    if (!lease) return false;
    return (this.ranges ?? this.native()).some(
      ({ start, end }) =>
        (!extend &&
          start !== end &&
          (Math.min(start, end) < lease.start || Math.max(start, end) > lease.end)) ||
        sourceHorizontalLeavesWindow(lease, end, right),
    );
  }
  navigationRanges() {
    const lease = this.lease();
    if (!lease) return [];
    return this.matches && this.matchBounds
      ? [this.matchBounds.first, this.matchBounds.last].map(([start, end]) => ({ start, end }))
      : this.ranges?.length
        ? this.ranges
        : this.native();
  }
  navigateEdge(atEnd, extend) {
    const lease = this.lease();
    if (!lease) return;
    const target = atEnd ? lease.bytes : 0,
      resolve = (current) => {
        const anchor = extend
          ? current.reduce(
              (value, range) => (atEnd ? Math.min(value, range.start) : Math.max(value, range.start)),
              atEnd ? lease.bytes : 0,
            )
          : target;
        return [{ start: anchor, end: target }];
      };
    this.enqueueNavigation(resolve, {
      synchronous: true,
      independent: !extend,
      message: atEnd ? "正在定位文件末尾…" : "正在定位文件开头…",
    });
  }
  navigateLineEdge(atEnd, extend) {
    const link = this.link();
    if (!link) return;
    this.enqueueNavigation(
      async (current, signal, task) => {
        const source = this.navigationSource(task, link, signal),
          ranges = [];
        for (const range of current) {
          const origin = await source.read({ offset: range.end }),
            end = await sourceLineEdge(source, origin, range.end, atEnd, signal);
          ranges.push({ start: extend ? range.start : end, end });
        }
        return ranges;
      },
      { message: atEnd ? "正在定位行尾…" : "正在定位行首…" },
    );
  }
  navigationSource(task, link, signal) {
    if (task.sourceAccess?.link !== link)
      task.sourceAccess = {
        link,
        source: createSourceWindowAccess((address) => this.readSource(link, address, signal), signal),
      };
    return task.sourceAccess.source;
  }
  navigateHorizontal(right, extend) {
    const link = this.link();
    if (!link) return;
    this.enqueueNavigation(
      async (current, signal, task) => {
        const source = this.navigationSource(task, link, signal),
          ranges = [];
        for (const range of current) {
          const end =
            !extend && range.start !== range.end
              ? right
                ? Math.max(range.start, range.end)
                : Math.min(range.start, range.end)
              : await sourceHorizontalStep(source, range.end, right, signal);
          ranges.push({ start: extend ? range.start : end, end });
        }
        return ranges;
      },
      { halo: true, message: "正在准备相邻源码…" },
    );
  }
  enqueueNavigation(resolve, { synchronous = false, independent = false, halo = false, message }) {
    this.onNavigate();
    let task = this.navigation;
    if (!task) {
      task = this.navigation = new AbortController();
      task.ranges = this.navigationRanges();
      task.tail = Promise.resolve(task.ranges);
      task.revision = 0;
    }
    task.commit?.abort();
    if (independent) {
      task.resolveAbort?.abort();
      task.sourceAccess = undefined;
    }
    if (!task.resolveAbort || independent) task.resolveAbort = new AbortController();
    const prior = independent ? [] : (task.ranges ?? task.tail),
      reading = AbortSignal.any([task.signal, task.resolveAbort.signal]),
      known = synchronous && Array.isArray(prior) ? resolve(prior, reading, task) : undefined,
      work = known
        ? Promise.resolve(known)
        : Promise.resolve(prior).then((ranges) => {
            reading.throwIfAborted();
            return resolve(ranges, reading, task);
          }),
      revision = ++task.revision,
      commit = (task.commit = new AbortController()),
      signal = AbortSignal.any([task.signal, commit.signal]);
    task.ranges = known;
    task.tail = work;
    this.reportNavigationState(message);
    task.settled = work
      .then(async (ranges) => {
        signal.throwIfAborted();
        if (task.revision !== revision) return;
        task.ranges = ranges;
        const target = ranges[0].end,
          context = halo
            ? [Math.max(0, target - 4), Math.min(this.lease().bytes, target + 4)]
            : [target, target];
        await this.prepareRange(context, signal);
        signal.throwIfAborted();
        if (task.revision !== revision || this.navigation !== task) return;
        this.setRanges(ranges);
        this.paint();
        const point = this.lease().positions(target - this.lease().start);
        this.editor.revealPositionInCenterIfOutsideViewport(point, 0);
        this.reportNavigationState("");
        this.navigation = undefined;
      })
      .catch((error) => {
        if (!signal.aborted) {
          task.error = error;
          this.reportNavigationState(`源码定位失败：${error.message}`);
          if (this.navigation === task) this.navigation = undefined;
        }
      });
  }
  copy() {
    this.copyTask?.abort();
    this.copyTask = undefined;
    this.reportCopyState("");
    const lease = this.lease(),
      link = this.link();
    const matches = this.matchIntent?.result ?? this.matches,
      pendingRanges = this.navigation && (this.navigation.ranges ?? this.navigation.tail),
      logical = pendingRanges ?? this.ranges;
    if (!lease || !link || (!pendingRanges && !matches && !logical?.length)) return false;
    const emptySelectionClipboard = this.editor.getOption(EditorOptions.emptySelectionClipboard.id),
      ranges =
        pendingRanges ??
        (logical ?? [])
          .filter((range) => emptySelectionClipboard || range.start !== range.end)
          .map((range) => ({ ...range })),
      outside = (offset) => offset < lease.start || offset > lease.end,
      partialLine = (range) => {
        if (range.start !== range.end) return false;
        if (outside(range.start)) return true;
        const point = lease.positions(range.start - lease.start);
        return (
          (point.lineNumber === 1 && lease.start > 0 && lease.firstColumn > 1) ||
          (point.lineNumber === lease.model.getLineCount() && lease.end < lease.bytes)
        );
      };
    if (
      !matches &&
      !pendingRanges &&
      !ranges.some((range) => outside(range.start) || outside(range.end) || partialLine(range)) &&
      // A complete projected model still normalizes mixed/bare-CR endings.
      // Only newline-sensitive copies need the frozen path; keep ordinary
      // single-line native selections synchronous.
      !(
        ranges.some((range) =>
          range.start === range.end
            ? true
            : lease.positions(range.start - lease.start).lineNumber !==
              lease.positions(range.end - lease.start).lineNumber,
        ) &&
        (lease.sourceGeometry?.newlines ?? sourceWindowNewlines(lease.text)) &
          ~(lease.model.getEOL() === "\n" ? 1 : 2)
      )
    )
      return false;
    const task = (this.copyTask = new AbortController());
    this.reportCopyState("正在复制源码…");
    const data = this.readCopy(
      link,
      {
        ranges,
        matches: pendingRanges ? undefined : matches,
        emptySelectionClipboard,
        eol: lease.model.getEOL(),
      },
      task.signal,
    );
    // A promised ClipboardItem starts inside the user gesture, including on
    // Safari; the source can then arrive asynchronously without losing activation.
    const promisedItems = typeof ClipboardItem !== "undefined" && navigator.clipboard?.write,
      itemData = promisedItems
        ? data.then(async (value) => {
            const prefix = new Uint8Array(await value.slice(0, 3).arrayBuffer());
            // Text Blob writers remove an initial UTF-8 encoding BOM. Supply
            // that transport marker when the content itself begins with FEFF,
            // so their decoding removes the marker and preserves the content.
            return prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf
              ? new Blob([new Uint8Array([0xef, 0xbb, 0xbf]), value], { type: "text/plain" })
              : value;
          })
        : data;
    void itemData.catch(() => {});
    let copied;
    try {
      copied = promisedItems
        ? navigator.clipboard.write([
            new ClipboardItem({
              "text/plain": itemData,
            }),
          ])
        : data.then(async (value) => {
            const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
              await value.arrayBuffer(),
            );
            task.signal.throwIfAborted();
            await copyReaderText(text);
          });
    } catch (error) {
      copied = Promise.reject(error);
    }
    void data.catch(() => {});
    void copied.then(
      () => {
        if (!task.signal.aborted) this.reportCopyState("");
      },
      (error) => {
        if (!task.signal.aborted) this.reportCopyState(`源码复制失败：${error.message}`);
      },
    );
    return true;
  }
  dispose() {
    this.input.abort();
    this.cancelNavigation();
    this.copyTask?.abort();
    this.selection.dispose();
    this.reportCopyState("");
    this.ranges = null;
    this.matches = this.matchIntent = this.matchBounds = undefined;
  }
}

/** Only the requested frozen bytes are read. Clipboard storage necessarily
 * follows output size; byte parts avoid another complete UTF-16 text/model. */
export async function readSourceSelection(
  query,
  binding,
  { ranges, matches, eol, emptySelectionClipboard },
  signal,
) {
  const result = await matches;
  ranges = await ranges;
  signal.throwIfAborted();
  let current,
    parts = [],
    pendingBytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }),
    encoder = new TextEncoder(),
    encoded = new WeakMap(),
    budget = createReaderTaskBudget(signal),
    output = [],
    flush = () => {
      if (parts.length) output.push(new Blob(parts, { type: "text/plain" }));
      parts = [];
      pendingBytes = 0;
    },
    append = (value) => {
      const bytes = typeof value === "string" ? value.length : value.byteLength;
      if (parts.length >= 2048 || pendingBytes + bytes > 65536) flush();
      parts.push(value);
      pendingBytes += bytes;
    },
    utf8 = (part) => {
      let bytes = encoded.get(part);
      if (!bytes) {
        bytes = encoder.encode(part.text);
        encoded.set(part, bytes);
      }
      return bytes;
    },
    source = async (address) => {
      signal.throwIfAborted();
      if (
        address.offset !== undefined &&
        current &&
        address.offset >= current.start &&
        (address.offset < current.end || (address.offset === current.end && current.end === current.bytes))
      )
        return current;
      const part = await query(
        {
          op: "source",
          textOnly: true,
          index: binding.index,
          variant: binding.variant,
          file: binding.location.file,
          ...address,
        },
        signal,
      );
      signal.throwIfAborted();
      // Blob copies the selected bytes at this boundary. Sparse selections do
      // not retain a complete backing window for every tiny output fragment.
      flush();
      current = part;
      return part;
    },
    sorted = result
      ? (async function* () {
          for await (const row of sourceFindRows(result, signal))
            yield { start: row.value[0], end: row.value[1] };
        })()
      : ranges
          .map(({ start, end }) => ({ start: Math.min(start, end), end: Math.max(start, end) }))
          .sort((left, right) => left.start - right.start || left.end - right.end);
  // Native column one skips the initial file BOM, whereas a logical file-edge
  // intention can address byte zero. They are the same visible caret. Resolve
  // that alias before deciding whether a selection is empty; internal FEFF
  // stays an ordinary, selectable source character.
  if (!result && sorted.some((range) => range.start === 3 || range.end === 3)) {
    const first = await source({ offset: 0 });
    if (first.start === 0 && first.text.startsWith("\uFEFF"))
      for (const range of sorted) {
        if (range.start === 3) range.start = 0;
        if (range.end === 3) range.end = 0;
      }
  }
  const hasEmpty = !result && sorted.some((range) => range.start === range.end);
  // A fragment entirely inside one logical line has no EOL of its own;
  // Monaco then chooses its platform default. Resolve the frozen file's first
  // line ending by indexed position rather than making copy depend on the view.
  if (hasEmpty || (result ? result.count : sorted.length) > 1) {
    const first = await source({ offset: 0 });
    if (first.sourceGeometry.lines > 1) {
      const next = await source({ position: { lineNumber: 2, column: 1 } }),
        byte = async (offset) => {
          const part = await source({ offset });
          return utf8(part)[offset - part.start];
        },
        last = await byte(next.offset - 1);
      eol =
        last === 10 && next.offset > 1 && (await byte(next.offset - 2)) === 13
          ? "\r\n"
          : last === 13
            ? "\r"
            : "\n";
    }
  }
  let previousLine = 0,
    count = 0;
  for await (const range of sorted) {
    let { start, end } = range;
    const empty = start === end;
    if (empty && !emptySelectionClipboard) continue;
    if (hasEmpty && emptySelectionClipboard) {
      const origin = await source({ offset: start }),
        line = sourceWindowPoint(origin, start).lineNumber,
        duplicate = empty && line === previousLine;
      previousLine = line;
      if (duplicate) continue;
      if (empty) {
        const bounds = await sourceLineRange(source, origin, line, signal, utf8);
        start = bounds.start;
        end = bounds.end;
      }
    }
    if (count++) append(eol);
    while (start < end) {
      const part = await source({ offset: start }),
        finish = Math.min(end, part.end);
      if (start < part.start || finish <= start) throw Error("源码复制范围没有前进");
      let bytes = utf8(part).subarray(start - part.start, finish - part.start);
      // Keep the existing strict character-boundary validation and preserve
      // content U+FEFF. Only the actual initial file BOM is omitted.
      decoder.decode(bytes);
      if (start === 0 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
        bytes = bytes.subarray(3);
      if (bytes.length) append(bytes);
      start = finish;
    }
    // Native empty-selection copy appends an EOL even on the last line.
    if (empty) append(eol);
    const pending = budget();
    if (pending) await pending;
  }
  signal.throwIfAborted();
  flush();
  return new Blob(output, { type: "text/plain" });
}
