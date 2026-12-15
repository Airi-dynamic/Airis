import { copyReaderText } from "../clipboard.ts";
import { wrapCodeProjection, codeLineMetrics } from "./code-projection.mjs";
import { activeReadingSurface } from "../reader/reader-surface.ts";
import { scrollDocumentBy } from "../reading/document-scroll.ts";
import {
  wrapSearchPresentation,
  unwrapSearchPresentation,
  mutateSearchGeometry,
} from "../search/ui/presentation-mutations.mjs";
import { reviewCodeArtifact, reviewCodeRowCount } from "../review/review-code-artifact.mjs";
import { coldMenuActions, showColdCodeMenu, holdCodeRecord, awaitColdRuntime } from "./cold-code-menu.mjs";
import { coldCodePosition } from "./cold-code-position.mjs";
import { captureCodeLineNumbering } from "./code-line-numbering.mjs";
import { layoutArticleCodeViewport, publishCodeView } from "./code-view-state.ts";
import { readerLayoutChangesGeometry } from "../reading/layout/reader-geometry.ts";

export function sourceTextFromDisplay(lines, annotations = [], firstLine = 0, selection = null) {
  const byLine = new Map();
  for (const [line, start, end] of annotations) {
    const ranges = byLine.get(line) ?? [];
    ranges.push([start, end]);
    byLine.set(line, ranges);
  }
  const from = selection?.startLineNumber ? selection.startLineNumber - 1 : 0;
  const to = selection?.endLineNumber ? selection.endLineNumber - 1 : lines.length - 1;
  const output = [];
  for (let local = from; local <= to; local++) {
    const line = lines[local] ?? "";
    const left = local === from && selection ? selection.startColumn - 1 : 0;
    const right = local === to && selection ? selection.endColumn - 1 : line.length;
    let cursor = left,
      value = "";
    for (const [start, end] of (byLine.get(firstLine + local) ?? []).sort((a, b) => a[0] - b[0])) {
      if (end <= left || start >= right) continue;
      // Only the presentation gap immediately before an authored annotation
      // belongs to the annotation. Preserve ordinary source whitespace,
      // including trailing spaces on every other line in the selection.
      value += line.slice(cursor, Math.max(cursor, start)).trimEnd();
      cursor = Math.max(cursor, Math.min(right, end));
    }
    value += line.slice(cursor, right);
    output.push(value);
  }
  return output.join("\n");
}
/** Read the authored gutter instead of assuming Monaco and CSS reserve the same columns.
 * All positions are in the frame's logical (unscrolled) CSS pixel coordinate system. */
export function codeInlineGeometry({ code, host, frame }) {
  const css = getComputedStyle(code),
    gutter = getComputedStyle(code, "::before"),
    frameCss = getComputedStyle(frame),
    px = (value) => parseFloat(value) || 0,
    frameLeft = frame.getBoundingClientRect().left + px(frameCss.borderLeftWidth),
    codeLeft = code.getBoundingClientRect().left + px(css.borderLeftWidth),
    scrollLeft = host.scrollLeft,
    line = code.querySelector(":scope > .line"),
    walker = line && document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let firstText = walker?.nextNode();
  while (firstText && !firstText.length) firstText = walker.nextNode();
  let textLeft = codeLeft + px(css.paddingLeft);
  if (firstText) {
    const range = document.createRange();
    range.setStart(firstText, 0);
    range.setEnd(firstText, 1);
    textLeft = range.getBoundingClientRect().left;
  }
  const textInset = textLeft - frameLeft + scrollLeft;
  const visibleGutter =
    !!code.dataset.codeGutter &&
    gutter.content !== "none" &&
    gutter.content !== "normal" &&
    gutter.display !== "none" &&
    gutter.visibility !== "hidden" &&
    Number(gutter.opacity) !== 0 &&
    px(gutter.width) > 0 &&
    Number.isFinite(parseFloat(gutter.left));
  if (!visibleGutter) return { textInset, gutter: null };
  const contentWidth = Math.max(
    0,
    px(gutter.width) -
      (gutter.boxSizing === "border-box"
        ? px(gutter.paddingLeft) +
          px(gutter.paddingRight) +
          px(gutter.borderLeftWidth) +
          px(gutter.borderRightWidth)
        : 0),
  );
  const numberRight =
    codeLeft -
    frameLeft +
    scrollLeft +
    // The sticky float starts in the code content box. Its inset describes
    // the scrollport constraint, not its unscrolled authored column.
    (gutter.position === "sticky" ? px(css.paddingLeft) : px(gutter.left)) +
    px(gutter.marginLeft) +
    px(gutter.borderLeftWidth) +
    px(gutter.paddingLeft) +
    contentWidth;
  return {
    textInset,
    gutter: {
      numberRight,
      decorationsWidth: Math.max(0, Math.round(textInset - numberRight)),
      dividerLeft: numberRight + px(gutter.paddingRight),
      dividerWidth: px(gutter.borderRightWidth),
      dividerStyle: gutter.borderRightStyle,
      dividerColor: gutter.borderRightColor,
    },
  };
}

/** Commit both gutter allocation and viewport origin before exposing native glyphs.
 * updateOptions/layout emit synchronous callbacks, so this operation must be reentrant-safe. */
export function alignCodeInlineGeometry(record) {
  if (!record.editor || record.inlineLayouting) return;
  record.inlineLayouting = true;
  try {
    const geometry = codeInlineGeometry(record);
    // A projection without authored numbers must not acquire a new gutter on
    // hover. Model/source coordinates remain unchanged; only its painted lane
    // follows the author surface, just as a numbered projection does.
    const decorationsWidth = geometry.gutter?.decorationsWidth ?? 0;
    const numbered = !!geometry.gutter;
    if (record.inlineDecorationsWidth !== decorationsWidth || record.inlineNumbered !== numbered) {
      record.inlineDecorationsWidth = decorationsWidth;
      record.inlineNumbered = numbered;
      record.editor.updateOptions({
        lineDecorationsWidth: decorationsWidth,
        lineNumbers: numbered ? record.lineNumbering.lineNumbers : "off",
      });
    }
    const left = geometry.textInset - record.editor.getLayoutInfo().contentLeft;
    const value = `${left}px`;
    if (record.viewport.style.left !== value) {
      record.viewport.style.left = value;
      record.viewport.style.setProperty("--code-viewport-inset", `${Math.max(0, left)}px`);
      record.editor.layout();
    }
    if (geometry.gutter?.dividerWidth && geometry.gutter.dividerStyle !== "none") {
      let divider = record.inlineDivider;
      if (!divider || divider.parentNode !== record.viewport) {
        divider = document.createElement("div");
        divider.setAttribute("aria-hidden", "true");
        divider.className = "airi-code-gutter-divider";
        Object.assign(divider.style, {
          position: "absolute",
          top: "0",
          bottom: "0",
          width: "0",
          pointerEvents: "none",
          zIndex: "2",
        });
        record.viewport.append(divider);
        record.inlineDivider = divider;
      }
      Object.assign(divider.style, {
        left: `${geometry.gutter.dividerLeft - left}px`,
        borderRight: `${geometry.gutter.dividerWidth}px ${geometry.gutter.dividerStyle} ${geometry.gutter.dividerColor}`,
      });
    } else {
      record.inlineDivider?.remove();
      record.inlineDivider = null;
    }
  } finally {
    record.inlineLayouting = false;
  }
}

/** Do not schedule expensive background mounts over foreground text interaction. */
export function backgroundCodeMountAllowed(document) {
  if (document.getSelection?.()?.isCollapsed === false) return false;
  const active = document.activeElement;
  // Leave a focused author-facing input responsive while its byte-identical, colored
  // source projection remains visible. Native editor inputs and explicit source actions
  // still own their normal mounting and navigation paths.
  if (!active || active.closest?.(".airi-code-frame, .monaco-editor")) return true;
  if (active.closest?.("[data-search-state=open]")) return false;
  return !active.matches?.(
    "input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]), textarea, [contenteditable]:not([contenteditable=false]), [role=textbox]",
  );
}
/** Huge readers keep their colored, searchable source projection until code intent.
 * Automatic native editor activation must not steal a scroll frame for a document
 * with hundreds of lazily materialized intervals. Ordinary excerpts still prewarm. */
export function codeActivationNeedsIntent(document) {
  // Pixel-backed readers keep the authored display stable while browsing.
  // Native editors still activate on explicit code intent (selection, find,
  // context menu); background activation must not relayout the document.
  return (
    document.documentElement?.dataset?.nativeMinimap === "4" ||
    document.documentElement?.dataset?.readerPixels === "3" ||
    !!document.querySelector?.(
      '#reading-map-manifest[data-native-render="3"],#reading-map-manifest[data-native-render="4"],#reading-map-manifest:not([data-native-render])',
    ) ||
    document.querySelectorAll("[data-shard]").length >= 200
  );
}
/** Complete excerpt models with a bounded native rendering viewport and idle LRU. */
export function initCodeSurfaces({
  loadMonaco,
  preloadMonaco = () => {},
  prepareInspection = () => undefined,
  onEditor = () => ({ dispose() {} }),
}) {
  const records = new Map();
  const intentOnly = codeActivationNeedsIntent(document);
  const shardHolds = new WeakMap();
  const idleModels = new Map();
  let modelCreations = 0;
  // Charge UTF-16 model text conservatively, not just its smaller UTF-8 delivery bytes.
  // Three bytes per UTF-16 unit bounds both the old UTF-8 estimate and UTF-16
  // text storage. Cache admission needs a budget, not another full source
  // encoding each time an editor leaves the viewport.
  const modelBytes = (record) => record.text.length * 3;
  function disposeModel(record) {
    idleModels.delete(record);
    record.tokens?.dispose();
    record.model?.dispose();
    record.tokens = record.model = null;
  }
  function retainModel(record) {
    if (!record.model) return;
    idleModels.delete(record);
    idleModels.set(record, modelBytes(record));
    let bytes = [...idleModels.values()].reduce((sum, size) => sum + size, 0);
    while (idleModels.size > 8 || bytes > 16 * 1024 * 1024) {
      const [oldest, size] = idleModels.entries().next().value;
      bytes -= size;
      disposeModel(oldest);
    }
  }
  const lineTop = (record, line) => record.editor?.getTopForLineNumber(line + 1) ?? line * record.lineHeight;
  function lineAtPixel(record, pixel) {
    let low = 0,
      high = record.lines.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (lineTop(record, mid) <= pixel) low = mid;
      else high = mid - 1;
    }
    return low;
  }
  function syncViewZones(record, zones) {
    const signature = zones.map((zone) => `${zone.afterLineNumber}:${zone.height}`).join("|");
    if (signature === (record.zoneSignature ?? "")) return;
    mutateSearchGeometry(record.code, () => {
      for (const spacer of record.zoneSpacers ?? []) spacer.remove();
      record.zoneSpacers = [];
      if (record.gutterBeforeZones !== undefined) {
        if (record.gutterBeforeZones === null) record.code.removeAttribute("data-code-gutter");
        else record.code.setAttribute("data-code-gutter", record.gutterBeforeZones);
        delete record.gutterBeforeZones;
      }
      if (zones.length) {
        const lines = [...record.code.children].filter((node) => node.classList.contains("line"));
        const gutter = record.code.getAttribute("data-code-gutter");
        record.gutterBeforeZones = gutter;
        const gaps = new Map();
        for (const zone of zones) {
          const spacer = document.createElement("span");
          spacer.dataset.searchIgnore = "";
          spacer.ariaHidden = "true";
          spacer.className = "airi-code-view-zone";
          spacer.style.height = zone.height + "px";
          const next = lines[zone.afterLineNumber];
          if (next) next.before(spacer);
          else record.code.append(spacer);
          record.zoneSpacers.push(spacer);
          gaps.set(
            zone.afterLineNumber,
            (gaps.get(zone.afterLineNumber) ?? 0) + Math.round(zone.height / record.lineHeight),
          );
        }
        if (gutter !== null)
          record.code.dataset.codeGutter = gutter
            .split("\n")
            .map((label, index) => "\n".repeat(gaps.get(index) ?? 0) + label)
            .join("\n");
      }
      record.zoneSignature = signature;
    });
  }
  function layoutWindow(record, start, end) {
    record.viewStart = start;
    record.viewEnd = end;
    record.layouting = true;
    record.model?.tokenization.forceTokenization(end);
    const top = lineTop(record, start);
    const bottom =
      end < record.lines.length
        ? lineTop(record, end)
        : record.lines.length * record.lineHeight + (record.zoneHeight ?? 0);
    record.viewport.style.top = `${record.contentTop + top}px`;
    record.viewport.style.height = `${bottom - top + (record.extraHeight ?? 0)}px`;
    // Only the last bounded window can extend beyond the authored projection.
    // The code's existing bottom inset already accommodates an ordinary rail.
    const codeStyle = getComputedStyle(record.code),
      hostStyle = getComputedStyle(record.host),
      bottomInset =
        (parseFloat(codeStyle.paddingBottom) || 0) +
        (parseFloat(hostStyle.paddingBottom) || 0) +
        (parseFloat(hostStyle.borderBottomWidth) || 0),
      overflow = Math.max(
        0,
        bottom +
          (record.extraHeight ?? 0) -
          (record.lines.length * record.lineHeight + (record.zoneHeight ?? 0)) -
          bottomInset,
      );
    if (overflow) record.frame.style.paddingBottom = `${overflow}px`;
    else record.frame.style.removeProperty("padding-bottom");
    record.editor?.layout();
    record.editor?.setScrollTop(top, 1);
    record.editor?.render(true);
    record.layouting = false;
  }
  let coldMenu;
  function hold(record) {
    return holdCodeRecord(record, (held) => {
      const shard = record.host.closest("[data-shard]");
      let shardHeld = held;
      if (shard) {
        const previous = shardHolds.get(shard) ?? 0;
        const count = Math.max(0, previous + (held ? 1 : -1));
        shardHolds.set(shard, count);
        shardHeld = count > 0;
      }
      // Each code owner has an independent lease. Legacy readers still see
      // the aggregate shard state when another held excerpt shares it.
      (shard ?? record.host).dispatchEvent(
        new CustomEvent("airi:content-hold", {
          detail: { held: shardHeld, owner: record.host, ownerHeld: held },
        }),
      );
      if (!held) schedule();
    });
  }
  const measured = (start) => {
    performance.measure("airi:code-mount", { start });
    if (performance.getEntriesByName("airi:code-mount").length > 128)
      performance.clearMeasures("airi:code-mount");
  };
  let searchRanges = [],
    activeRange = null;
  let monaco,
    pending = false,
    stopped = false,
    renderGeneration = 0,
    mounts = 0,
    remounts = 0;
  // Reading can fetch editor bytes, but only a code interaction executes them.
  // The compiled static projection is the ordinary reading surface.
  function searchDecorations(position, lineCount, model) {
    const decorations = [];
    for (const range of [...searchRanges, ...(activeRange ? [activeRange] : [])]) {
      const from = position(range.startContainer, range.startOffset),
        to = position(range.endContainer, range.endOffset);
      if (!from || !to || to.lineNumber < 1 || from.lineNumber > lineCount) continue;
      decorations.push({
        range: new monaco.Range(
          Math.max(1, from.lineNumber),
          from.lineNumber < 1 ? 1 : from.column,
          Math.min(lineCount, to.lineNumber),
          to.lineNumber > lineCount ? model.getLineMaxColumn(lineCount) : to.column,
        ),
        options: {
          inlineClassName: range === activeRange ? "airi-code-search-current" : "airi-code-search-match",
        },
      });
    }
    return decorations;
  }
  function paintSearch(record) {
    if (!record.editor) return;
    if (record.diff) {
      const notes = { before: [], after: [] };
      for (const { side, editor, cells, decorations } of record.searchEditors) {
        const position = (container, offset) => {
          const element = container.nodeType === 1 ? container : container.parentElement,
            text = element?.closest(".rd-code-text"),
            number = cells.indexOf(text?.closest(".rd-cell"));
          if (number < 0) return null;
          // Authored notes are injected after the model line. Only source text
          // contributes native columns, including its literal tabs and spaces.
          const prefix = document.createRange();
          prefix.selectNodeContents(text);
          prefix.setEnd(container, offset);
          return { lineNumber: number + 1, column: prefix.toString().length + 1 };
        };
        decorations.set(searchDecorations(position, cells.length, editor.getModel()));
        const notePosition = (container, offset) => {
          const element = container.nodeType === 1 ? container : container.parentElement,
            note = element?.closest(".rd-note"),
            cell = note?.closest(".rd-cell"),
            number = cells.indexOf(cell);
          if (number < 0) return null;
          const siblings = [...cell.querySelectorAll(".rd-note")],
            prefix = document.createRange();
          prefix.selectNodeContents(note);
          prefix.setEnd(container, offset);
          return {
            line: number + 1,
            offset:
              siblings
                .slice(0, siblings.indexOf(note))
                .reduce((sum, node) => sum + node.textContent.length, 0) + prefix.toString().length,
          };
        };
        for (const range of [...searchRanges, ...(activeRange ? [activeRange] : [])]) {
          const from = notePosition(range.startContainer, range.startOffset),
            to = notePosition(range.endContainer, range.endOffset);
          if (from && to && from.line === to.line)
            notes[side].push({
              line: from.line,
              start: from.offset,
              end: to.offset,
              current: range === activeRange,
            });
        }
      }
      record.diff.setNoteSearch(notes);
      return;
    }
    const lines = [...record.code.children].filter((node) => node.matches?.(".line"));
    const position = (container, offset) => {
      const line = (container.nodeType === 1 ? container : container.parentElement)?.closest(".line");
      if (!line || !record.code.contains(line)) return null;
      const number = lines.indexOf(line);
      if (number < 0) return null;
      const prefix = document.createRange();
      prefix.selectNodeContents(line);
      prefix.setEnd(container, offset);
      return {
        lineNumber: number + 1 - record.start,
        column: prefix.toString().length + 1,
      };
    };
    record.searchDecorations ??= record.editor.createDecorationsCollection();
    record.searchDecorations.set(searchDecorations(position, record.end - record.start, record.model));
  }
  const search = (event) => {
    searchRanges = event.detail.ranges;
    activeRange = event.detail.active;
    for (const record of records.values()) paintSearch(record);
  };
  const currentSearch = (event) => {
    activeRange = event.detail.range;
    for (const record of records.values()) paintSearch(record);
  };
  document.addEventListener("airi:code-search-ranges", search);
  document.addEventListener("airi:code-search-current", currentSearch);
  function publishPresentation(record, geometryChanged = false) {
    // A later view update must not erase geometry already queued in this RAF.
    record.presentationGeometryChanged ||= geometryChanged;
    if (record.presentationFrame) return;
    record.presentationFrame = requestAnimationFrame(() => {
      record.presentationFrame = 0;
      const geometryChanged = record.presentationGeometryChanged;
      record.presentationGeometryChanged = false;
      if (record.host.isConnected && record.kind !== "diff") {
        const viewChanged = publishCodeView(
          record.host,
          record.editor?.getScrollLeft() ?? record.host.scrollLeft,
        );
        if (!viewChanged && !geometryChanged) return;
        dispatchEvent(
          new CustomEvent("airi:presentation-commit", { detail: { root: record.host, kind: "view" } }),
        );
      }
    });
  }
  function release(record) {
    if (!record.editor) return;
    // Reveal the byte-identical authored projection before removing Monaco. Disposing the model
    // first leaves one compositor frame with neither layer painted on busy pages.
    record.host.removeAttribute("data-code-active");
    if (record.diff) {
      record.viewState = record.editor.saveViewState();
      // Monaco detaches internal nodes before the observer receives removals.
      // Capture disposal while the ignored viewport is still attached, so a
      // rendered line leaving the viewport cannot discard authored search text.
      mutateSearchGeometry(record.viewport, () => record.diff.dispose());
      record.viewport.remove();
      record.diff = null;
      record.editor = null;
      record.searchEditors = null;
      return;
    }
    const geometryChanged = !!record.zoneHeight || !!record.frame.style.paddingBottom;
    syncViewZones(record, []);
    record.zoneHeight = 0;
    record.frame.style.removeProperty("padding-bottom");
    record.selection = record.editor.getSelection();
    record.viewState = record.editor.saveViewState();
    record.horizontalScrollLeft = record.editor.getScrollLeft();
    record.host.scrollLeft = record.horizontalScrollLeft;
    mutateSearchGeometry(record.viewport, () => {
      record.integration?.dispose();
      record.semantic = null;
      record.semanticReady = false;
      record.editor.dispose();
    });
    retainModel(record);
    record.viewport.remove();
    record.editor = null;
    record.searchDecorations = null;
    publishPresentation(record, geometryChanged);
  }
  function scan(roots) {
    const nodes = new Set(),
      reviews = new Set();
    for (const root of roots) {
      if (!root.isConnected || root.closest?.("[data-reader-code-exclude]")) continue;
      if (root.matches?.("pre[data-code-artifact]")) nodes.add(root);
      for (const code of root.querySelectorAll("pre[data-code-artifact]")) nodes.add(code);
      const parentReview = root.closest?.(".rd-window");
      if (parentReview) reviews.add(parentReview);
      for (const review of root.querySelectorAll(".rd-window")) reviews.add(review);
    }
    // Read all of this mutation delivery's computed typography before wrapping
    // any excerpt. CSSStyleDeclaration is live, including its fontFamily.
    const measured = [];
    for (const host of nodes) {
      if (records.has(host) || host.closest(".monaco-editor,[data-reader-code-exclude]")) continue;
      const code = [...host.children].find((node) => node.tagName === "CODE");
      if (!code) continue;
      let artifact;
      try {
        artifact = JSON.parse(host.dataset.codeArtifact);
      } catch {
        continue;
      }
      if (!["airi-code/1", "airi-code/2", "airi-code/3"].includes(artifact?.abi)) continue;
      const text = code.textContent;
      const lines = text.split(/\r\n|\r|\n/);
      if (artifact.lines.length !== lines.length) continue;
      // Static code and its inert mirror use the editor's integral line grid.
      // Editor activation remains deferred; this bounded measurement belongs
      // to the mounted fragment's geometry, before it becomes observable.
      const css = getComputedStyle(code);
      const { fontSize, lineRatio, lineHeight } = codeLineMetrics(
        css,
        Number(host.dataset.codeLineRatio) || undefined,
      );
      measured.push({
        host,
        code,
        text,
        lines,
        artifact,
        lineNumbering: captureCodeLineNumbering(code, lines.length),
        lineHeight,
        lineRatio,
        fontSize,
        fontFamily: css.fontFamily,
        originalLineHeight: host.style.lineHeight,
        editor: null,
        start: 0,
        end: 0,
      });
    }
    for (const record of measured) {
      const { host, lineRatio, lineHeight } = record;
      host.dataset.codeLineRatio = String(lineRatio);
      record.frame = wrapCodeProjection(host);
      records.set(host, record);
      visibility?.observe(host);
      host.style.lineHeight = `${lineHeight}px`;
      host.classList.add("airi-code-surface");
    }
    for (const host of reviews) {
      if (records.has(host)) continue;
      const rows = reviewCodeRowCount(host);
      if (!rows) continue;
      const frame = document.createElement("div");
      frame.className = "airi-code-frame";
      const record = {
        kind: "diff",
        host,
        frame,
        editor: null,
        start: 0,
        end: rows,
      };
      records.set(host, record);
      visibility?.observe(host);
      wrapSearchPresentation(host, frame);
    }
  }
  function mount(record, rect, initialPosition) {
    if (activeReadingSurface() !== "document") return;
    const mountStarted = performance.now();
    if (record.kind === "diff") {
      const css = getComputedStyle(record.host.querySelector(".rd-cell") ?? record.host),
        typography = {
          fontSize: parseFloat(css.fontSize) || 14,
          lineHeight: parseFloat(css.lineHeight) || 22,
          fontFamily: css.fontFamily,
          letterSpacing: parseFloat(css.letterSpacing) || 0,
        },
        signature = JSON.stringify(typography);
      if (record.editor) {
        let changed = false;
        if (record.reviewTypography !== signature) {
          record.reviewTypography = signature;
          record.editor.updateOptions(typography);
          changed = true;
        }
        if (record.viewport.style.height !== `${rect.height}px`) {
          record.viewport.style.height = `${rect.height}px`;
          record.editor.layout();
          changed = true;
        }
        if (changed) {
          record.diff.syncHorizontal();
        }
        return;
      }
      const descriptor = reviewCodeArtifact(record.host);
      if (!descriptor) return;
      const viewport = document.createElement("div");
      viewport.className = "airi-code-viewport";
      viewport.dataset.searchIgnore = "";
      viewport.style.top = "0";
      viewport.style.visibility = "hidden";
      viewport.style.height = `${rect.height}px`;
      record.frame.append(viewport);
      const diff = globalThis.__AIRI_READONLY_DIFF__(viewport, descriptor, {
        renderSideBySide: record.host.closest("[data-review-diff]")?.dataset.mode !== "unified",
        ...typography,
        contextmenu: true,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        automaticLayout: true,
        scrollbar: {
          vertical: "hidden",
          horizontal: "hidden",
          handleMouseWheel: false,
          alwaysConsumeMouseWheel: false,
        },
        folding: false,
        glyphMargin: false,
        quickSuggestions: false,
        wordBasedSuggestions: "off",
      });
      // Native diff containers can be detached before their asynchronous
      // render callbacks finish. Keep the exclusion on those actual roots,
      // rather than relying only on their former viewport ancestor.
      for (const node of viewport.querySelectorAll(
        ".monaco-editor,.monaco-diff-editor,.editor.original,.editor.modified",
      ))
        node.dataset.searchIgnore = "";
      Object.assign(record, { diff, editor: diff.editor, viewport, reviewTypography: signature });
      const editors = descriptor.sourceOnly
        ? [[descriptor.before.sourceLines.length ? "before" : "after", diff.editor]]
        : [
            ["before", diff.editor.getOriginalEditor()],
            ["after", diff.editor.getModifiedEditor()],
          ];
      const rows = [...record.host.children].filter((node) => node.matches(".rd-row"));
      record.searchEditors = editors.map(([side, editor]) => ({
        side,
        editor,
        cells: rows.map((row) => row.querySelector(`.rd-${side}[data-review-line]`)).filter(Boolean),
        decorations: editor.createDecorationsCollection(),
      }));
      if (record.viewState) diff.restoreViewState(record.viewState);
      diff.syncHorizontal();
      paintSearch(record);
      const reveal = () => {
        if (record.diff !== diff || !viewport.isConnected) return;
        for (const [, editor] of editors) editor.render(true);
        record.host.dataset.codeActive = "";
        viewport.style.visibility = "visible";
      };
      if (descriptor.sourceOnly) reveal();
      else void diff.editor.waitForDiff().then(reveal);
      measured(mountStarted);
      return;
    }
    layoutArticleViewport(record);
    const css = getComputedStyle(record.code);
    const fontSize = parseFloat(css.fontSize) || record.fontSize;
    if (intentOnly && !record.editor) {
      record.lineRatio =
        Number(record.host.dataset.codeLineRatio) ||
        (parseFloat(css.lineHeight) || fontSize * 1.6) / fontSize;
      record.host.dataset.codeLineRatio = String(record.lineRatio);
    }
    const typographyChanged = fontSize !== record.fontSize || css.fontFamily !== record.fontFamily;
    if (typographyChanged) {
      record.fontSize = fontSize;
      record.fontFamily = css.fontFamily;
      record.lineHeight = Math.round(fontSize * record.lineRatio);
      record.host.style.lineHeight = `${record.lineHeight}px`;
      record.editor?.updateOptions({
        fontSize,
        fontFamily: record.fontFamily,
        lineHeight: record.lineHeight,
      });
      if (record.viewport)
        record.viewport.style.top = `${record.contentTop + lineTop(record, record.viewStart)}px`;
    }
    const { host, lineHeight, lines } = record;
    // The authored projection remains in normal flow to preserve search, print and the exact
    // height of the document. Its first source line is not necessarily at the top of <pre>:
    // instrument code blocks have a label row and vertical code padding. Monaco is absolute, so
    // anchoring it at zero used to paint over that label and move the same 61 px to the bottom as
    // an apparently empty tail. Measure the real first-line origin instead of duplicating theme
    // constants here; this also follows density and responsive CSS changes.
    const firstLine = record.code.querySelector(":scope > .line");
    const firstLineRect = firstLine?.getBoundingClientRect();
    // Inline token boxes describe glyph ascent, not the integral line grid.
    // A block projection's content box is the editor's actual line origin.
    const lineOrigin =
      css.display === "block"
        ? record.code.getBoundingClientRect().top +
          (parseFloat(css.paddingTop) || 0) +
          (parseFloat(css.borderTopWidth) || 0)
        : (firstLineRect?.top ?? rect.top);
    record.contentTop = Math.max(0, lineOrigin - rect.top);
    if (record.editor) {
      alignCodeInlineGeometry(record);
      // The guard band below may keep the same model window. Its pixel height
      // still changes with the line grid; updating only the top clips the last
      // rows until an unrelated resize or scrollbar event happens to relayout.
      if (typographyChanged) layoutWindow(record, record.viewStart, record.viewEnd);
    }
    // Model identity is independent of the page viewport, including while selection is active.
    const top = Math.max(0, -rect.top - record.contentTop);
    const visibleStart = record.editor ? lineAtPixel(record, top) : Math.max(0, Math.floor(top / lineHeight));
    const visibleEnd = Math.min(lines.length, visibleStart + Math.ceil(innerHeight / lineHeight) + 1);
    // A generous asymmetric guard band makes the model stable during ordinary reading. The old
    // implementation recomputed `start` from every scroll event and consequently destroyed the
    // editor, token provider and semantic bindings one line at a time.
    if (
      record.editor &&
      visibleStart >= record.viewStart + (record.viewStart ? 12 : 0) &&
      visibleEnd <= record.viewEnd - (record.viewEnd < lines.length ? 24 : 0)
    ) {
      record.viewport.style.top = `${record.contentTop + lineTop(record, record.viewStart)}px`;
      return;
    }
    const start = Math.max(0, visibleStart - 32);
    const end = Math.min(lines.length, visibleEnd + 64);
    if (record.editor) {
      if (record.viewStart !== start || record.viewEnd !== end) layoutWindow(record, start, end);
      return;
    }
    idleModels.delete(record);
    record.extraHeight = undefined;
    const viewport = document.createElement("div");
    viewport.className = "airi-code-viewport";
    viewport.dataset.searchIgnore = "";
    viewport.style.top = `${record.contentTop + start * lineHeight}px`;
    viewport.style.height = `${(end - start) * lineHeight}px`;
    viewport.style.visibility = "hidden";
    record.frame.append(viewport);
    const model = record.model ?? monaco.editor.createModel(record.text, "plaintext");
    model.updateOptions({ tabSize: 4, indentSize: 4 });
    const tokens = record.tokens ?? globalThis.__AIRI_CODE_TOKENS__.attach(model, record.artifact);
    if (!record.model) modelCreations++;
    // Monaco's background tokenizer is otherwise allowed to wait seconds during scrolling.
    // This is a bounded slice of precomputed arrays, not a grammar: finish before first paint.
    model.tokenization.forceTokenization(end);
    const editor = monaco.editor.create(viewport, {
      ...globalThis.__AIRI_READONLY_EDITOR_OPTIONS__("article"),
      model,
      readOnly: true,
      domReadOnly: true,
      contextmenu: true,
      fontSize: record.fontSize,
      lineHeight,
      fontFamily: record.fontFamily,
      lineNumbers: record.lineNumbering.lineNumbers,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      scrollBeyondLastColumn: 0,
      automaticLayout: true,
      wordWrap: "off",
      scrollbar: {
        vertical: "hidden",
        horizontal: "auto",
        alwaysConsumeMouseWheel: false,
        handleMouseWheel: false,
      },
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      folding: false,
      glyphMargin: false,
      lineNumbersMinChars: record.lineNumbering.lineNumbersMinChars,
      quickSuggestions: false,
      wordBasedSuggestions: "off",
      fixedOverflowWidgets: true,
      overflowWidgetsDomNode: globalThis.__AIRI_MONACO_OVERLAYS__,
      padding: { top: 0, bottom: 0 },
      maxTokenizationLineLength: 2147483647,
      stopRenderingLineAfter: -1,
      mouseWheelZoom: false,
    });
    let copySourceAction = null;
    if (record.artifact.annotations?.length) {
      copySourceAction = editor.addAction({
        id: "airi.copySource",
        label: "复制纯代码",
        contextMenuGroupId: "9_cutcopypaste",
        contextMenuOrder: 2.5,
        async run() {
          const selection = editor.getSelection();
          const hasSelection = selection && !selection.isEmpty();
          const value = sourceTextFromDisplay(
            lines,
            record.artifact.annotations,
            0,
            hasSelection ? selection : null,
          );
          await copyReaderText(value);
        },
      });
    }
    editor.getDomNode()?.setAttribute("data-search-ignore", "");
    Object.assign(record, {
      editor,
      model,
      tokens,
      viewport,
      inlineDecorationsWidth: undefined,
      inlineNumbered: undefined,
      inlineDivider: null,
      start: 0,
      end: lines.length,
    });
    if (record.viewState) editor.restoreViewState(record.viewState);
    else editor.setScrollLeft(host.scrollLeft, 1);
    // Explicit cold-menu intent already names the caret. Bind semantic
    // consumers there, instead of querying the default first character and
    // immediately replacing that request with the clicked position.
    if (initialPosition) editor.setPosition(initialPosition);
    const presentation = globalThis.__AIRI_BIND_READONLY_EDITOR__(editor, "article");
    alignCodeInlineGeometry(record);
    layoutWindow(record, start, end);
    let scrollFrame = 0;
    const followScroll = () => {
      scrollFrame = 0;
      if (
        stopped ||
        record.editor !== editor ||
        !host.isConnected ||
        activeReadingSurface() !== "document" ||
        !editor.hasWidgetFocus()
      )
        return;
      const position = editor.getPosition();
      if (!position) return;
      const origin = host.getBoundingClientRect().top + scrollY + record.contentTop;
      const targetTop = origin + lineTop(record, position.lineNumber - 1);
      const inset = Math.max(0, document.getElementById("topbar")?.getBoundingClientRect().bottom ?? 0) + 8;
      const targetBottom = targetTop + record.lineHeight;
      // Focusing a clicked line can adjust Monaco's guarded viewport. That
      // internal adjustment is not a request to align the document to its top.
      // Reveal only a caret that is actually outside the reader viewport.
      const delta =
        targetTop < scrollY + inset
          ? targetTop - scrollY - inset
          : Math.max(0, targetBottom - scrollY - innerHeight + 8);
      if (Math.abs(delta) >= 1) scrollDocumentBy(delta);
      const line = lineAtPixel(record, Math.max(0, scrollY - origin));
      layoutWindow(
        record,
        Math.max(0, line - 32),
        Math.min(lines.length, line + Math.ceil(innerHeight / record.lineHeight) + 64),
      );
    };
    const scrollChange = editor.onDidScrollChange((event) => {
      if (event.scrollLeftChanged) publishPresentation(record);
      if (record.layouting || !event.scrollTopChanged || !editor.hasWidgetFocus()) return;
      // Find closes its view zone and adjusts scroll before Monaco commits
      // the whitespace removal. Never force layout/render inside that callback.
      if (!scrollFrame) scrollFrame = requestAnimationFrame(followScroll);
    });
    mounts++;
    // 触控板的横向两指滑动产生 deltaX，但这里刻意让编辑器不接管滚轮
    // （handleMouseWheel:false）——纵向滚轮必须继续滚文档，而不是滚这个只有
    // 几十行的窗口。于是横向手势落在了一个 overflow:hidden 的定位层上：围栏
    // 自己的 overflow-x 在挂载期已被让出，谁也接不住。这里只把明确的横向意图
    // 转成编辑器横向滚动，其余手势原样放行；判定与 review-diff 的共享偏移一致。
    const panByWheel = (event) => {
      const delta =
        Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.shiftKey ? event.deltaY : 0;
      if (!delta) return;
      const max = Math.max(0, editor.getScrollWidth() - editor.getLayoutInfo().contentWidth);
      if (max <= 0) return;
      const before = editor.getScrollLeft();
      const next = Math.min(max, Math.max(0, before + delta));
      // 手势已到边缘：不吞掉，让它继续传给文档。
      if (next === before) return;
      editor.setScrollLeft(next);
      event.preventDefault();
    };
    viewport.addEventListener("wheel", panByWheel, { passive: false });
    const syncContentHeight = () => {
      alignCodeInlineGeometry(record);
      const zones = editor.getWhitespaces().filter((zone) => zone.height > 0);
      const zoneHeight = zones.reduce((sum, zone) => sum + zone.height, 0);
      const layout = editor.getLayoutInfo();
      const extra = editor.getScrollWidth() > layout.contentWidth + 1 ? layout.horizontalScrollbarHeight : 0;
      if (
        (record.extraHeight ?? 0) === extra &&
        (record.zoneHeight ?? 0) === zoneHeight &&
        (record.zoneSignature ?? "") ===
          zones.map((zone) => `${zone.afterLineNumber}:${zone.height}`).join("|")
      )
        return;
      record.zoneHeight = zoneHeight;
      syncViewZones(record, zones);
      // The static projection reserves native view zones in normal document
      // flow; the existing horizontal rail remains independent of them.
      record.extraHeight = extra;
      publishPresentation(record, true);
      layoutWindow(record, record.viewStart, record.viewEnd);
    };
    const contentChange = editor.onDidContentSizeChange(syncContentHeight);
    const layoutChange = editor.onDidLayoutChange(syncContentHeight);
    const zonesChange = editor.onDidChangeViewZones(syncContentHeight);
    // create() has already emitted its first size event before registration.
    // Reserve the horizontal scrollbar now, so it cannot cover the last row.
    syncContentHeight();
    const binding = onEditor({
      ...record,
      language: tokens.language,
      hold: () => hold(record),
    });
    record.semantic = binding;
    record.semanticReady = false;
    void Promise.resolve(binding?.ready).then(() => {
      if (record.semantic === binding) record.semanticReady = true;
    });
    record.integration = {
      dispose() {
        contentChange.dispose();
        layoutChange.dispose();
        zonesChange.dispose();
        scrollChange.dispose();
        cancelAnimationFrame(scrollFrame);
        scrollFrame = 0;
        presentation.dispose();
        copySourceAction?.dispose();
        binding?.dispose();
        if (host.getAttribute("style") === "") host.removeAttribute("style");
      },
    };
    // Tokenization is synchronous for the compiled model. Commit gutter, scroll
    // width and guides in the hidden viewport before swapping the visible layer.
    editor.render(true);
    syncContentHeight();
    editor.setScrollLeft(record.horizontalScrollLeft ?? host.scrollLeft, 1);
    editor.render(true);
    host.dataset.codeActive = "";
    viewport.style.visibility = "visible";
    publishPresentation(record);
    paintSearch(record);
    measured(mountStarted);
    // restoreViewState already restores selections. Reapplying one reveals the
    // cursor and discards a deliberately panned horizontal viewport.
    if (record.selection && !record.viewState) editor.setSelection(record.selection);
  }
  async function update() {
    if (activeReadingSurface() !== "document") {
      pending = false;
      return;
    }
    const ownGeneration = ++renderGeneration;
    pending = false;
    if (stopped) return;
    const candidates = [];
    for (const [host, record] of records) {
      if (!host.isConnected) {
        visibility?.unobserve(host);
        release(record);
        disposeModel(record);
        records.delete(host);
        continue;
      }
      if (
        visibility &&
        record.near === false &&
        !record.pinned &&
        !(record.diff ? record.diff.focused() : record.editor?.hasWidgetFocus())
      ) {
        release(record);
        continue;
      }
      if (record.kind === "diff" && !host.querySelector(".rd-row")) {
        release(record);
        records.delete(host);
        record.frame.replaceWith(host);
        continue;
      }
      if (
        !record.intent &&
        !record.pinned &&
        !(record.diff ? record.diff.focused() : record.editor?.hasWidgetFocus())
      ) {
        release(record);
        continue;
      }
      const rect = host.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) {
        release(record);
        continue;
      }
      const distance = Math.max(0, rect.top - innerHeight, -rect.bottom);
      candidates.push({ record, rect, distance });
    }
    candidates.sort((a, b) => a.distance - b.distance);
    const selected = new Set(candidates.filter((item) => item.distance === 0).map((item) => item.record));
    for (const item of candidates
      .filter((item) => item.distance > 0 && item.distance < innerHeight)
      .slice(0, 2))
      selected.add(item.record);
    for (const { record } of candidates)
      if (
        !selected.has(record) &&
        !record.pinned &&
        !(record.diff ? record.diff.focused() : record.editor?.hasWidgetFocus())
      )
        release(record);
    if (!selected.size) return;
    // Mounting needs the runtime; pulling it in here would put the whole parse on the first
    // paint of any page whose opening screen happens to contain a code block.
    if (!monaco) {
      warm();
      return;
    }
    globalThis.__AIRI_CODE_TOKENS__.setTheme(!document.documentElement.classList.contains("code-light"));
    // The frozen color map is independent of page content. Each attach validates
    // only its own palette; mounting never scans every code block on the page.
    let sliceStarted = performance.now();
    for (const { record } of candidates)
      if (selected.has(record) && record.host.isConnected) {
        if (ownGeneration !== renderGeneration || stopped) return;
        if (!record.editor && !backgroundCodeMountAllowed(document)) continue;
        mount(record, record.host.getBoundingClientRect());
        if (performance.now() - sliceStarted > 8) {
          await new Promise(requestAnimationFrame);
          sliceStarted = performance.now();
        }
      }
  }
  // Preloading cannot construct editors or execute their classic runtime.
  function warm() {
    if (stopped || monaco || activeReadingSurface() !== "document") return;
    preloadMonaco();
  }
  function schedule() {
    if (!pending && !stopped && activeReadingSurface() === "document") {
      pending = true;
      requestAnimationFrame(() => {
        void update();
      });
    }
  }
  function codeIntent(event) {
    // A finger landing on an excerpt may start either a code pan or a page
    // scroll. Keep the native scrollport for both; the context menu handles
    // explicit symbol actions on the static excerpt.
    if (event.pointerType === "touch") return;
    const frame = event.target?.closest?.(".airi-code-frame");
    if (!frame || (event.type === "pointerdown" && event.button !== 0)) return;
    const record = [...records.values()].find((item) => item.frame === frame);
    if (!record) return;
    record.intent = true;
    // Explicit code interaction waits only for its own runtime payload.
    void loadMonaco().then(
      (runtime) => {
        if (stopped || !runtime) return;
        monaco = runtime;
        schedule();
      },
      (error) => console.error("Code editor unavailable; retaining static projection", error),
    );
  }
  let symbolHover = null;
  let symbolClick = 0;
  const dismissSymbolHover = (event) => {
    if (
      event?.type === "pointerdown" &&
      event.target?.closest?.("#airi-monaco-overlays .monaco-resizable-hover")
    )
      return;
    symbolClick++;
    symbolHover?.editor?.getContribution("editor.contrib.contentHover")?.hideContentHover();
    symbolHover = null;
  };
  const onSymbolKey = (event) => {
    if (event.key === "Escape" && symbolHover) dismissSymbolHover();
  };
  async function inspectSymbolClick(event) {
    if (
      stopped ||
      !event.isTrusted ||
      event.detail !== 1 ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      event.defaultPrevented ||
      activeReadingSurface() !== "document"
    )
      return;
    const frame = event.target?.closest?.(".airi-code-frame");
    const host = frame?.querySelector(":scope > pre[data-code-artifact]");
    const record = records.get(host);
    if (!record || record.kind === "diff" || document.getSelection()?.isCollapsed === false) return;
    const paintedEditor = host.hasAttribute("data-code-active") ? record.editor : null;
    const hit = paintedEditor?.getTargetAtClientPoint(event.clientX, event.clientY);
    if (
      paintedEditor &&
      (hit?.type !== monaco.editor.MouseTargetType.CONTENT_TEXT || !paintedEditor.getSelection()?.isEmpty())
    )
      return;
    const position = paintedEditor
      ? { line: record.start + hit.position.lineNumber - 1, column: hit.position.column }
      : record.code.contains(event.target) && coldCodePosition(document, record.code, event);
    if (!position || position.line < 0 || position.line >= record.lines.length) return;
    const ticket = ++symbolClick;
    const releaseHold = hold(record);
    try {
      if (!paintedEditor) {
        const runtime = await loadMonaco();
        if (
          stopped ||
          ticket !== symbolClick ||
          !host.isConnected ||
          !host.getClientRects().length ||
          activeReadingSurface() !== "document"
        )
          return;
        monaco = runtime;
        record.intent = true;
        globalThis.__AIRI_CODE_TOKENS__.setTheme(!document.documentElement.classList.contains("code-light"));
        mount(record, host.getBoundingClientRect(), {
          lineNumber: position.line + 1,
          column: position.column,
        });
      }
      const { editor } = record;
      if (!editor || position.line < record.start || position.line >= record.end) return;
      const line = position.line + 1 - record.start;
      symbolHover = record;
      editor
        .getContribution("editor.contrib.contentHover")
        ?.showContentHover(
          new monaco.Range(line, position.column, line, position.column),
          1 /* HoverStartMode.Immediate */,
          2 /* HoverStartSource.Keyboard: keep the explicitly requested panel available. */,
          false,
        );
    } catch (error) {
      console.error("Code symbol details unavailable", error);
    } finally {
      releaseHold();
    }
  }
  function coldContextMenu(event) {
    const frame = event.target?.closest?.(".airi-code-frame");
    const host = frame?.querySelector(":scope > pre[data-code-artifact]");
    const record = records.get(host);
    if (!record || record.kind === "diff" || stopped) return;
    // A painted Monaco owns its native menu. Before that first paint, keep the
    // static projection and provide an immediately usable menu, not a lost click.
    if (record.editor && host.hasAttribute("data-code-active") && record.semanticReady) return;
    event.preventDefault();
    event.stopPropagation();
    coldMenu?.dispose();
    const paintedEditor = record.editor && host.hasAttribute("data-code-active") ? record.editor : null;
    const target = paintedEditor?.getTargetAtClientPoint(event.clientX, event.clientY)?.position;
    const position = paintedEditor
      ? target && { line: record.start + target.lineNumber - 1, column: target.column }
      : coldCodePosition(document, record.code, event);
    const { line, column } = position ?? { line: -1, column: 1 };
    const selection = paintedEditor?.getSelection();
    const selected = paintedEditor
      ? selection && !selection.isEmpty()
        ? paintedEditor.getModel().getValueInRange(selection)
        : ""
      : document.getSelection()?.toString();
    const context = host.closest("[data-symbols-map]");
    const releaseHold = hold(record);
    const rect = host.getBoundingClientRect();
    const controller = new AbortController();
    if (!record.editor && context && position && line >= 0 && line < record.lines.length)
      record.coldInspection = prepareInspection(host, { lineNumber: line + 1, column }, controller.signal);
    let activation;
    const activate = () =>
      (activation ??= (async () => {
        const runtime = await awaitColdRuntime(loadMonaco(), controller.signal);
        if (
          controller.signal.aborted ||
          stopped ||
          !host.isConnected ||
          activeReadingSurface() !== "document"
        )
          return;
        monaco = runtime;
        record.intent = true;
        globalThis.__AIRI_CODE_TOKENS__.setTheme(!document.documentElement.classList.contains("code-light"));
        mount(
          record,
          host.getBoundingClientRect(),
          position && line >= 0 && line < record.lines.length ? { lineNumber: line + 1, column } : undefined,
        );
        if (controller.signal.aborted || !record.editor) return;
        if (position && line >= record.start && line < record.end)
          record.editor.setPosition({ lineNumber: line + 1 - record.start, column });
        // Bound actions resolve their own exact position. An unrelated initial
        // hover/capability warm-up must not hold a foreground command hostage.
        return record.editor;
      })().catch((error) => {
        activation = null;
        throw error;
      }));
    const initialActions = coldMenuActions({
      bound: Boolean(context),
      annotations: Boolean(record.artifact.annotations?.length),
      variants: Boolean(context?.dataset.symbolsVariants),
    });
    coldMenu = showColdCodeMenu({
      document,
      x: event.clientX || rect.left,
      y: event.clientY || Math.max(8, rect.top),
      actions: initialActions,
      onClose(reason) {
        controller.abort();
        delete record.coldInspection;
        if (reason !== "action") record.semantic?.cancelPendingCommand?.();
        releaseHold();
        if (reason !== "action" && host.isConnected) host.focus({ preventScroll: true });
      },
      async onAction(action, signal) {
        if (action === "copy" || action === "copySource") {
          if (action === "copy" && !selected && !position)
            throw Error("未能确定鼠标对应的代码位置，请在文本上重新打开菜单");
          const value =
            action === "copySource"
              ? sourceTextFromDisplay(record.lines, record.artifact.annotations)
              : selected || (record.lines[line] ?? "") + "\n";
          await copyReaderText(value);
          return;
        }
        const needsPosition = !["find", "copyAll"].includes(action);
        if (needsPosition && !position) throw Error("未能确定鼠标对应的代码位置，请在文本上重新打开菜单");
        const editor = await activate();
        if (signal.aborted || !editor) return;
        if (needsPosition) {
          if (line < record.start || line >= record.end)
            throw Error("代码位置已离开当前窗口，请重新打开菜单");
          record.editor.setPosition({
            lineNumber: line + 1 - record.start,
            column,
          });
        }
        record.editor.focus();
        const command = record.semantic?.runMenuAction;
        if (!command) throw Error("源码操作尚未就绪");
        return command(action, record.editor.getPosition());
      },
    });
    const menu = coldMenu;
    menu.setStatus("正在加载代码阅读组件…");
    void activate()
      .then(async (editor) => {
        if (!editor || controller.signal.aborted) return;
        menu.setStatus("正在读取可用功能…");
        const publish = (actions) => {
          if (controller.signal.aborted || record.editor !== editor) return;
          menu.updateActions([
            ...actions,
            ...initialActions.filter(({ id }) => id === "copy" || id === "copySource"),
          ]);
          menu.setStatus("");
        };
        publish((await record.semantic?.prepareMenu?.(undefined, publish)) ?? []);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        menu.updateActions(
          initialActions.map((action) =>
            action.pending || action.id === "platform"
              ? { ...action, reason: "代码阅读组件加载失败。", failed: true }
              : action,
          ),
        );
        menu.setStatus("");
      });
  }
  // Geometry for distant code blocks does not belong in the scroll hot path. A two-viewport
  // observer margin preserves the existing pre-mount behavior while bounding layout reads to
  // visible and nearby surfaces.
  const visibility = globalThis.IntersectionObserver
    ? new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const record = records.get(entry.target);
            if (record) {
              record.near = entry.isIntersecting;
              if (record.near && record.kind !== "diff" && activeReadingSurface() === "document")
                layoutArticleViewport(record);
            }
          }
          schedule();
        },
        { rootMargin: "100% 0px" },
      )
    : null;
  if (!visibility) for (const record of records.values()) record.near = true;
  const observer = new MutationObserver((events) => {
    let relevant = false;
    const added = [];
    for (const event of events) {
      if (event.target.closest?.(".airi-code-viewport,[data-reader-code-exclude],.reader-workspace-tabs"))
        continue;
      if (event.type === "attributes" && event.attributeName === "data-mode") {
        for (const record of records.values())
          if (record.diff && event.target.contains(record.host))
            record.editor.updateOptions({
              renderSideBySide: event.target.dataset.mode !== "unified",
            });
      }
      relevant = true;
      for (const node of event.addedNodes)
        if (node.nodeType === 1 && !node.closest?.(".airi-code-viewport")) added.push(node);
    }
    if (added.length) scan(added);
    if (relevant) schedule();
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-mode"],
  });
  const theme = new MutationObserver(() => {
    globalThis.__AIRI_CODE_TOKENS__?.setTheme(!document.documentElement.classList.contains("code-light"));
    schedule();
  });
  theme.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style"],
  });
  const surfaceChanged = () => {
    dismissSymbolHover();
    if (activeReadingSurface() === "document") {
      layoutArticleViewports();
      schedule();
    }
  };
  function layoutArticleViewport(record) {
    // A cold projection retains its camera even while a hidden or newly
    // installed native scrollport has temporarily lost its extent.
    const horizontal =
      record.editor?.getScrollLeft() ?? Number(record.host.dataset.codeScrollLeft ?? record.host.scrollLeft);
    const changed = layoutArticleCodeViewport(record.host);
    if (changed === undefined) return;
    if (record.editor) {
      if (!changed) return;
      record.editor.layout();
      record.editor.setScrollLeft(horizontal, 1);
    } else record.host.scrollLeft = horizontal;
    publishPresentation(record);
  }
  function layoutArticleViewports() {
    if (activeReadingSurface() !== "document") return;
    for (const record of records.values())
      if (record.kind !== "diff" && record.near && record.host.isConnected) layoutArticleViewport(record);
  }
  const readerLayout = (event) => {
    if (readerLayoutChangesGeometry(event)) layoutArticleViewports();
  };
  addEventListener("airi:reader-surface", surfaceChanged);
  addEventListener("airi:reader-layout", readerLayout);
  addEventListener("airi:reader-resume", schedule);
  addEventListener("scroll", schedule, { passive: true });
  addEventListener("resize", schedule, { passive: true });
  document.addEventListener("toggle", schedule, true);
  document.addEventListener("focusout", schedule, true);
  document.addEventListener("contextmenu", coldContextMenu, true);
  document.addEventListener("click", inspectSymbolClick, true);
  document.addEventListener("pointerdown", dismissSymbolHover, true);
  document.addEventListener("keydown", onSymbolKey);
  addEventListener("scroll", dismissSymbolHover, { passive: true });
  document.addEventListener("pointerdown", codeIntent, true);
  document.addEventListener("focusin", codeIntent, true);
  scan([document]);
  schedule();
  return {
    stats: () => ({
      activation: "intent",
      surfaces: records.size,
      instances: [...records.values()].filter((r) => r.editor).length,
      modelLines: [...records.values()].reduce((n, r) => n + (r.editor ? r.end - r.start : 0), 0),
      renderedLines: [...records.values()].reduce(
        (n, r) => n + (r.editor && !r.diff ? r.viewEnd - r.viewStart : 0),
        0,
      ),
      cachedModels: idleModels.size,
      cachedBytes: [...idleModels.values()].reduce((n, bytes) => n + bytes, 0),
      modelCreations,
      mounts,
      remounts,
    }),
    dispose() {
      stopped = true;
      coldMenu?.dispose();
      observer.disconnect();
      visibility?.disconnect();
      theme.disconnect();
      removeEventListener("airi:reader-surface", surfaceChanged);
      removeEventListener("airi:reader-layout", readerLayout);
      removeEventListener("airi:reader-resume", schedule);
      removeEventListener("scroll", schedule);
      removeEventListener("resize", schedule);
      document.removeEventListener("toggle", schedule, true);
      document.removeEventListener("focusout", schedule, true);
      document.removeEventListener("contextmenu", coldContextMenu, true);
      dismissSymbolHover();
      document.removeEventListener("click", inspectSymbolClick, true);
      document.removeEventListener("pointerdown", dismissSymbolHover, true);
      document.removeEventListener("keydown", onSymbolKey);
      removeEventListener("scroll", dismissSymbolHover);
      document.removeEventListener("pointerdown", codeIntent, true);
      document.removeEventListener("focusin", codeIntent, true);
      document.removeEventListener("airi:code-search-ranges", search);
      document.removeEventListener("airi:code-search-current", currentSearch);
      for (const record of records.values()) {
        release(record);
        disposeModel(record);
        unwrapSearchPresentation(record.host, record.frame);
        record.host.classList.remove("airi-code-surface");
        if (record.kind !== "diff") record.host.style.lineHeight = record.originalLineHeight;
      }
      records.clear();
    },
  };
}
