import { Minimap } from "monaco-editor/editor/browser/viewParts/minimap/minimap.js";
import { EditorLayoutInfoComputer, EditorOptions } from "monaco-editor/editor/common/config/editorOptions.js";
import { EditorTheme } from "monaco-editor/editor/common/editorTheme.js";
import { Range } from "monaco-editor/editor/common/core/range.js";
import { Selection } from "monaco-editor/editor/common/core/selection.js";
import { FindDecorations } from "monaco-editor/editor/contrib/find/browser/findDecorations.js";
import { SourceMapRows } from "../../source/source-map-rows.mjs";
import { sourceFindNear, sourceFindRow, sourceFindRange } from "../../source/find/source-find-results.mjs";
import { createSourceWindowAccess } from "../../source/source-window-access.mjs";
import { SmoothScrollableElement } from "monaco-editor/base/browser/ui/scrollbar/scrollableElement.js";
import { Scrollable } from "monaco-editor/base/common/scrollable.js";
import { ownPointer } from "../../overlay/pointer-ownership.ts";
import { scrollTargetId } from "../../reading/layout/scroll-target-id.ts";

/** Pinned Monaco proportional map. Native glyphs, pixel buffers, layout and
 * gestures are retained; its synchronous model is a prepared source interval. */
export class SourceNativeMap {
  constructor(session, container) {
    this.session = session;
    this.editor = session.editor;
    this.container = container;
    this.input = new AbortController();
    const { editor } = this,
      signal = this.input.signal;
    this.rows = new SourceMapRows((address, signal) =>
      session.query(
        {
          op: "source",
          index: session.link.binding.index,
          variant: session.link.binding.variant,
          file: session.link.binding.location.file,
          ...address,
        },
        signal,
      ),
    );
    this.host = document.createElement("div");
    this.host.className = "monaco-editor airi-source-range-map";
    this.host.style.cssText = "position:absolute;inset:0;pointer-events:none;background:transparent";
    // Reserve Monaco's own minimap slot. The range-backed renderer occupies
    // that slot instead of narrowing the editor into a separate pane.
    const root = editor.getDomNode().getRootNode();
    this.presentation = document.createElement("style");
    this.presentation.textContent = `
      .airi-source-window .minimap,
      .airi-source-window .decorationsOverviewRuler { visibility: hidden; }
    `;
    (root instanceof ShadowRoot ? root : document.head).append(this.presentation);
    editor.getDomNode().classList.add("airi-source-window");
    this.terminal = document.createElement("div");
    this.terminal.setAttribute("role", "status");
    this.terminal.setAttribute("aria-label", "源码地图准备状态");
    this.terminal.style.cssText =
      "position:absolute;right:0;top:0;bottom:0;display:grid;place-items:center;padding:8px;box-sizing:border-box;background:var(--bg-code,#1f1f1f);font:11px/1.5 var(--reader-mono,monospace);white-space:normal;overflow-wrap:anywhere;text-align:center;pointer-events:auto";
    container.style.position = "relative";
    container.append(this.host, this.terminal);
    const theme = new EditorTheme(editor._themeService.getColorTheme()),
      options = {
        get: (id) => {
          if (id === EditorOptions.layoutInfo.id) return this.layout;
          if (id === EditorOptions.padding.id) return { top: 0, bottom: 0 };
          if (id === EditorOptions.minimap.id)
            return {
              ...editor.getOption(id),
              enabled: true,
              size: "proportional",
              showSlider: "mouseover",
              autohide: "none",
            };
          return editor.getOption(id);
        },
      };
    this.options = options;
    this.layout = this.computeLayout();
    const context = {
      configuration: { options },
      theme,
      addEventHandler() {},
      removeEventHandler() {},
      viewModel: {
        getLineCount: () => session.lease.sourceGeometry.lines,
        getLineContent: (line) => this.prepared.rows.get(line).text,
        getLineMaxColumn: (line) => this.prepared.rows.get(line).text.length + 1,
        getMinimapLinesRenderingData: (from, to, needed) => ({
          data: Array.from({ length: to - from + 1 }, (_, i) => (needed[i] ? this.lineData(from + i) : null)),
        }),
        getMinimapDecorationsInRange: () => this.prepared.decorations,
        model: { getOptions: () => editor.getModel().getOptions() },
        revealRange: (_source, _minimal, range) => this.jump(range.startLineNumber, this.layout.height / 2),
        viewLayout: {
          setScrollPosition: ({ scrollTop }) =>
            this.jump(
              Math.floor(scrollTop / editor.getOption(EditorOptions.lineHeight.id)) + 1,
              -(scrollTop % editor.getOption(EditorOptions.lineHeight.id)),
            ),
        },
      },
    };
    this.map = new Minimap(context);
    const node = this.map.getDomNode().domNode;
    node.style.pointerEvents = "auto";
    this.host.append(node);
    // Logical dimensions never become a DOM height. Disable 32-bit rounding.
    this.scrollable = new Scrollable({
      forceIntegerValues: false,
      smoothScrollDuration: 0,
      scheduleAtNextAnimationFrame: (callback) => {
        const frame = requestAnimationFrame(callback);
        return { dispose: () => cancelAnimationFrame(frame) };
      },
    });
    this.rail = new SmoothScrollableElement(
      document.createElement("div"),
      {
        vertical: "visible",
        horizontal: "hidden",
        useShadows: false,
        verticalScrollbarSize: editor.getLayoutInfo().verticalScrollbarWidth,
        verticalSliderSize: editor.getLayoutInfo().verticalScrollbarWidth,
        handleMouseWheel: true,
        scrollByPage: true,
      },
      this.scrollable,
    );
    const rail = this.rail.getDomNode();
    rail.style.cssText = "position:absolute;right:0;top:0;bottom:0;width:10px;pointer-events:auto";
    rail.setAttribute("role", "scrollbar");
    rail.setAttribute("aria-label", "滚动完整源码");
    rail.setAttribute("aria-orientation", "vertical");
    rail.setAttribute("aria-valuemin", "0");
    rail.setAttribute("aria-controls", scrollTargetId(editor.getContainerDomNode()));
    rail.tabIndex = 0;
    container.append(rail);
    const bindDirectNavigation = (target, relativeToThumb) => {
      let cancel;
      target.addEventListener(
        "pointerdown",
        (event) => {
          if (
            (event.pointerType !== "touch" && event.pointerType !== "pen") ||
            event.button !== 0 ||
            !event.isPrimary ||
            cancel
          )
            return;
          const bounds = target.getBoundingClientRect();
          const dimensions = this.scrollable.getScrollDimensions();
          const maximum = dimensions.scrollHeight - dimensions.height;
          if (!(maximum > 0 && bounds.height > 0)) return;
          const thumb =
            relativeToThumb && event.target instanceof Element ? event.target.closest(".slider") : null;
          const thumbHeight = thumb?.getBoundingClientRect().height ?? 0;
          const travel = Math.max(1, bounds.height - thumbHeight);
          let position = this.scrollable.getCurrentScrollPosition().scrollTop;
          let lastY = event.clientY;
          let frame = 0;
          let moved = false;
          const absolute = (y) => ((y - bounds.top) / bounds.height) * maximum;
          cancel = ownPointer(event, target, {
            kind: "control",
            capture: true,
            move: (next) => {
              if (!moved && Math.abs(next.clientY - event.clientY) < 6) return;
              position = Math.max(
                0,
                Math.min(
                  maximum,
                  thumb || moved
                    ? position + ((next.clientY - lastY) / travel) * maximum
                    : absolute(next.clientY),
                ),
              );
              moved = true;
              lastY = next.clientY;
              if (!frame)
                frame = requestAnimationFrame(() => {
                  frame = 0;
                  this.jumpPosition(position);
                });
            },
            end: (release) => {
              cancelAnimationFrame(frame);
              if (release && moved && frame) this.jumpPosition(position);
              else if (release && !moved && !thumb) this.jumpPosition(absolute(release.clientY));
              cancel = undefined;
            },
          });
          if (cancel) event.stopImmediatePropagation();
        },
        { capture: true, signal },
      );
      signal.addEventListener("abort", () => cancel?.(), { once: true });
    };
    for (const surface of [rail, node]) surface.style.touchAction = "none";
    bindDirectNavigation(rail, true);
    bindDirectNavigation(node, false);
    this.railEvent = this.scrollable.onScroll((event) => {
      if (!this.syncRail && event.scrollTopChanged) this.jumpPosition(event.scrollTop);
    });
    rail.addEventListener(
      "keydown",
      (event) => {
        const dimensions = this.scrollable.getScrollDimensions(),
          line = editor.getOption(EditorOptions.lineHeight.id),
          delta =
            event.key === "ArrowDown"
              ? line
              : event.key === "ArrowUp"
                ? -line
                : event.key === "PageDown"
                  ? dimensions.height
                  : event.key === "PageUp"
                    ? -dimensions.height
                    : 0;
        if (!delta && event.key !== "Home" && event.key !== "End") return;
        event.preventDefault();
        event.stopPropagation();
        this.jumpPosition(
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? dimensions.scrollHeight - dimensions.height
              : this.scrollable.getCurrentScrollPosition().scrollTop + delta,
        );
      },
      { signal },
    );
    const nativeDecorations = this.map._actual.renderDecorations;
    this.map._actual.renderDecorations = (layout) => {
      const key = this.identity();
      if (
        !this.prepared ||
        this.prepared.key !== key ||
        layout.startLineNumber < this.prepared.from ||
        layout.endLineNumber > this.prepared.to
      ) {
        throw { sourceMapRange: [layout.startLineNumber, layout.endLineNumber], key };
      }
      return nativeDecorations.call(this.map._actual, layout);
    };
    this.map.getSelections = () => this.prepared.selections;
    this.events = [
      editor.onDidScrollChange(() => this.schedule()),
      editor.onDidLayoutChange(() => this.schedule()),
      editor.onDidChangeCursorSelection(() => this.schedule()),
      editor.onDidChangeConfiguration(() => this.schedule()),
      editor
        .getContribution("editor.contrib.findController")
        .getState()
        .onFindReplaceStateChange(() => this.schedule()),
      editor._themeService.onDidColorThemeChange((value) => {
        theme.update(value);
        this.map.onThemeChanged();
        this.map.onTokensColorsChanged();
        this.schedule();
      }),
    ];
    this.resize = new ResizeObserver(() => this.schedule());
    this.resize.observe(container);
    for (const event of ["airi:reader-layout", "resize"])
      addEventListener(event, () => this.schedule(), { signal });
    this.schedule();
  }
  computeLayout() {
    const editor = this.editor,
      font = editor.getOption(EditorOptions.fontInfo.id);
    return EditorLayoutInfoComputer.computeLayout(
      this.options ?? {
        get: (id) =>
          id === EditorOptions.minimap.id
            ? {
                ...editor.getOption(id),
                enabled: true,
                size: "proportional",
                showSlider: "mouseover",
                autohide: "none",
              }
            : id === EditorOptions.padding.id
              ? { top: 0, bottom: 0 }
              : editor.getOption(id),
      },
      {
        outerWidth: this.container.clientWidth,
        outerHeight: this.container.clientHeight,
        lineHeight: editor.getOption(EditorOptions.lineHeight.id),
        viewLineCount: this.session.lease.sourceGeometry.lines,
        lineNumbersDigitCount: String(this.session.lease.sourceGeometry.lines).length,
        typicalHalfwidthCharacterWidth: font.typicalHalfwidthCharacterWidth,
        maxDigitWidth: font.maxDigitWidth,
        pixelRatio: editor.getOption(EditorOptions.pixelRatio.id),
        glyphMarginDecorationLaneCount: 0,
        isDominatedByLongLines: false,
      },
    );
  }
  identity() {
    const selection = this.session.selection,
      snapshot = this.session.find?.snapshot();
    const state = this.editor.getContribution("editor.contrib.findController").getState();
    return JSON.stringify([
      this.limit,
      selection.ranges,
      selection.matches?.root,
      state.isRevealed ? snapshot?.result?.root : null,
      snapshot?.current,
    ]);
  }
  lineData(line) {
    const { text, tokens } = this.prepared.rows.get(line),
      ends = tokens.map(([_at, style, palette], index) => [
        tokens[index + 1]?.[0] ?? text.length,
        globalThis.__AIRI_CODE_TOKENS__.foreground({ palette }, style),
      ]);
    return {
      content: text,
      tokens: {
        getCount: () => ends.length,
        getEndOffset: (index) => ends[index][0],
        getForeground: (index) => ends[index][1],
      },
    };
  }
  schedule() {
    if (this.frame || this.input.signal.aborted) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }
  render() {
    if (this.input.signal.aborted || this.session.changing || !this.editor.getModel()) return;
    const editor = this.editor,
      visible = editor.getVisibleRanges()[0];
    if (!visible) return;
    this.layout = this.computeLayout();
    this.map._onOptionsMaybeChanged();
    const width = this.layout.minimap.minimapWidth + this.layout.verticalScrollbarWidth;
    const railWidth = this.layout.verticalScrollbarWidth;
    this.rail.getDomNode().style.width = `${railWidth}px`;
    this.rail.updateOptions({ verticalScrollbarSize: railWidth, verticalSliderSize: railWidth });
    this.terminal.style.width = `${width}px`;
    this.limit = Math.ceil(this.map.options.canvasInnerWidth / this.map.options.minimapCharWidth) + 2;
    const lineHeight = editor.getOption(EditorOptions.lineHeight.id),
      first = this.session.lease.firstLine + visible.startLineNumber - 1,
      last = this.session.lease.firstLine + visible.endLineNumber - 1,
      pixel = editor.getScrolledVisiblePosition({ lineNumber: visible.startLineNumber, column: 1 }),
      total = Math.max(this.layout.height, this.session.lease.sourceGeometry.lines * lineHeight),
      top = Math.max(0, Math.min(total - this.layout.height, (first - 1) * lineHeight - (pixel?.top ?? 0)));
    this.syncRail = true;
    try {
      this.scrollable.setScrollDimensions(
        { height: this.layout.height, scrollHeight: total, width: railWidth, scrollWidth: railWidth },
        false,
      );
      this.scrollable.setScrollPositionNow({ scrollTop: top });
      const rail = this.rail.getDomNode();
      rail.setAttribute("aria-valuemax", String(total - this.layout.height));
      rail.setAttribute("aria-valuenow", String(top));
    } finally {
      this.syncRail = false;
    }
    this.map.onScrollChanged({ scrollTopChanged: true });
    this.map._actual.onSelectionChanged();
    const previousLayout = this.map._actual._lastRenderData?.renderedLayout;
    try {
      this.map.render({
        visibleRange: { startLineNumber: first, endLineNumber: last },
        viewportData: { whitespaceViewportData: [] },
        scrollWidth: editor.getScrollWidth(),
        scrollHeight: total,
        scrollTop: top,
        scrollLeft: editor.getScrollLeft(),
        viewportWidth: this.layout.width,
        viewportHeight: this.layout.height,
        getVerticalOffsetForLineNumber: (line) => (line - 1) * lineHeight,
      });
      this.painted = true;
      this.host.removeAttribute("aria-busy");
      this.host.style.visibility = "visible";
      this.host.inert = false;
      this.terminal.hidden = true;
      this.terminal.style.display = "none";
    } catch (error) {
      // Monaco has updated the slider, but has not changed the code canvas:
      // renderDecorations checks the range before renderLines draws any pixels.
      // Keep the last painted interval during same-file preparation instead of
      // flashing the whole map into a loading panel on every scroll/selection.
      if (!this.painted || !error.sourceMapRange) {
        this.host.style.visibility = "hidden";
        this.host.inert = true;
        this.terminal.hidden = false;
        this.terminal.style.display = "grid";
      }
      if (error.sourceMapRange) {
        if (previousLayout) {
          // Keep hit testing and the displayed slider on the same painted band
          // until its successor is ready; native drag gestures retain this layout.
          const actual = this.map._actual;
          actual._slider.setTop(previousLayout.sliderTop);
          actual._slider.setHeight(previousLayout.sliderHeight);
          actual._sliderHorizontal.setHeight(previousLayout.sliderHeight);
        }
        this.host.setAttribute("aria-busy", "true");
        this.prepare(error.sourceMapRange, error.key);
      } else this.terminal.textContent = `地图读取失败：${error.message}`;
    }
  }
  prepare([from, to], key) {
    const buffer = Math.ceil((to - from + 1) / 2);
    from = Math.max(1, from - buffer);
    to = Math.min(this.session.lease.sourceGeometry.lines, to + buffer);
    const request = JSON.stringify([from, to, key]);
    if (request === this.request && !this.loading?.signal.aborted) return;
    this.loading?.abort();
    const operation = (this.loading = new AbortController()),
      signal = AbortSignal.any([operation.signal, this.input.signal]);
    this.request = request;
    this.terminal.textContent = "准备源码地图…";
    void (async () => {
      const old = this.prepared,
        rows =
          old && from >= old.from && to <= old.to && old.limit === this.limit
            ? old.rows
            : await this.rows.range(
                from,
                Math.min(to + 1, this.session.lease.sourceGeometry.lines),
                this.limit,
                signal,
              ),
        selections = [],
        decorations = [],
        selection = this.session.selection,
        snapshot = this.session.find?.snapshot(),
        findOpen = this.editor.getContribution("editor.contrib.findController").getState().isRevealed,
        findIdentity = JSON.stringify(findOpen ? snapshot?.result?.root : null),
        reuseFind = rows === old?.rows && findIdentity === old.findIdentity;
      if (reuseFind)
        for (const decoration of old.decorations)
          decorations.push({
            ...decoration,
            options:
              decoration.ordinal === snapshot?.current - 1
                ? FindDecorations._CURRENT_FIND_MATCH_DECORATION
                : FindDecorations._FIND_MATCH_DECORATION,
          });
      const read = createSourceWindowAccess(
        (address) =>
          this.session.query(
            {
              op: "source",
              textOnly: true,
              index: this.session.link.binding.index,
              variant: this.session.link.binding.variant,
              file: this.session.link.binding.location.file,
              ...address,
            },
            signal,
          ),
        signal,
      );
      if (!selection.matches)
        for (const range of selection.ranges ?? []) {
          const a = await read.read({ offset: range.start }),
            b = await read.read({ offset: range.end }),
            first = read.point(a, range.start),
            last = read.point(b, range.end);
          selections.push(new Selection(first.lineNumber, first.column, last.lineNumber, last.column));
        }
      for (const [line, row] of rows) {
        if (line > to) break;
        const end = row.start + new TextEncoder().encode(row.text).length,
          after = rows.get(line + 1)?.start ?? this.session.lease.bytes;
        for (const [root, chosen] of [
          [selection.matches, true],
          [!reuseFind && findOpen && snapshot?.result, false],
        ]) {
          if (!root?.count) continue;
          const add = (range, ordinal) => {
            if (chosen) selections.push(new Selection(line, range.startColumn, line, range.endColumn));
            else
              decorations.push({
                range,
                ordinal,
                options:
                  ordinal === snapshot.current - 1
                    ? FindDecorations._CURRENT_FIND_MATCH_DECORATION
                    : FindDecorations._FIND_MATCH_DECORATION,
              });
          };
          let any = false;
          for await (const hit of sourceFindRange(root, row.start, end + 1, signal)) {
            const [start, finish] = hit.value;
            if (start > end || finish < row.start) continue;
            const point = (at) =>
              new TextDecoder("utf-8", { ignoreBOM: true }).decode(
                new TextEncoder().encode(row.text).subarray(0, Math.max(0, Math.min(end, at) - row.start)),
              ).length + 1;
            add(new Range(line, point(start), line, point(finish)), hit.ordinal);
            any = true;
          }
          if (!any) {
            let near = await sourceFindNear(root, row.start, signal);
            if (near && near.value[1] < row.start && near.ordinal + 1 < root.count)
              near = await sourceFindRow(root, near.ordinal + 1, signal);
            if (near && near.value[0] < after && near.value[1] >= row.start)
              add(new Range(line, this.limit + 1, line, this.limit + 2), near.ordinal);
          }
        }
      }
      signal.throwIfAborted();
      if (this.identity() !== key) return;
      this.prepared = { rows, from, to, key, selections, decorations, limit: this.limit, findIdentity };
      // Rows are immutable source prefixes. Native renderLines can reuse the
      // overlapping pixels; flushing would discard the live gesture's layout.
      this.map._actual.onSelectionChanged();
      this.schedule();
    })()
      .catch((error) => {
        if (!signal.aborted) {
          this.painted = false;
          this.host.removeAttribute("aria-busy");
          this.host.style.visibility = "hidden";
          this.host.inert = true;
          this.terminal.hidden = false;
          this.terminal.style.display = "grid";
          this.terminal.textContent = `地图读取失败：${error.message}`;
        }
      })
      .finally(() => {
        if (this.loading === operation) this.request = undefined;
      });
  }
  jump(line, top) {
    this.session
      .scrollToLine(Math.max(1, Math.min(this.session.lease.sourceGeometry.lines, line)), top)
      .catch((error) => {
        if (!this.input.signal.aborted && error.name !== "AbortError")
          this.session.report(`源码定位失败：${error.message}`);
      });
  }
  jumpPosition(position) {
    const dimensions = this.scrollable.getScrollDimensions(),
      target = Math.max(0, Math.min(dimensions.scrollHeight - dimensions.height, position)),
      height = this.editor.getOption(EditorOptions.lineHeight.id);
    this.jump(Math.floor(target / height) + 1, -(target % height));
  }
  dispose() {
    this.input.abort();
    this.loading?.abort();
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    for (const event of this.events) event.dispose();
    this.map.dispose();
    this.railEvent.dispose();
    this.rail.getDomNode().remove();
    this.rail.dispose();
    this.scrollable.dispose();
    this.host.remove();
    this.terminal.remove();
    this.presentation.remove();
    this.editor.getDomNode().classList.remove("airi-source-window");
    this.editor.layout();
  }
}
