import { readonlyEditorOptions, bindReadonlyEditor } from "../readonly-editor.mjs";
import * as monaco from "monaco-editor/editor/editor.api.js";
import { LineRange } from "monaco-editor/editor/common/core/ranges/lineRange.js";
import { DetailedLineRangeMapping } from "monaco-editor/editor/common/diff/rangeMapping.js";
import { EditorOptions } from "monaco-editor/editor/common/config/editorOptions.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { normalizeSearchChunks } from "../../../shared/search/search-core.mjs";
import "monaco-editor/editor/browser/widget/diffEditor/diffProviderFactoryService.js";

const frozenChanges = new WeakMap();

function noteTextNodes(elements) {
  const nodes = [];
  for (const element of elements) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
  }
  return nodes;
}

/** The native renderer expands whitespace. Keep note UTF-16 coordinates in
 * the shared text normalization, then measure the actual displayed glyphs. */
function paintNoteMatches(note, nodes, matches, layer) {
  const displayed = normalizeSearchChunks(nodes.map((node) => ({ text: node.data }))),
    boundary = (offset) => {
      for (const node of nodes) {
        if (offset <= node.length) return [node, offset];
        offset -= node.length;
      }
    },
    normalizedOffset = (offset) => {
      let index = 0;
      while (index < note.offsets.length && note.offsets[index] < offset) index++;
      return index;
    },
    selected = new Map();
  for (const match of matches) {
    const key = `${match.start}:${match.end}`;
    if (!selected.has(key) || match.current) selected.set(key, match);
  }
  const box = layer.getBoundingClientRect();
  for (const match of selected.values()) {
    const from = normalizedOffset(match.start),
      to = normalizedOffset(match.end),
      [start, startOffset] = boundary(displayed.rawOffsets[from]),
      [end, endOffset] = boundary(displayed.rawOffsets[to - 1] + 1),
      range = document.createRange();
    range.setStart(start, startOffset);
    range.setEnd(end, endOffset);
    for (const rect of range.getClientRects()) {
      const mark = document.createElement("div");
      mark.className = match.current ? "airi-code-search-current" : "airi-code-search-match";
      Object.assign(mark.style, {
        position: "absolute",
        left: `${rect.left - box.left}px`,
        top: `${rect.top - box.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
      layer.append(mark);
    }
  }
}

function showReviewNotes(editor, side, onRendered) {
  const prefix = `airi-review-note-${editor.getId().replace(/[^a-z0-9_-]/giu, "-")}`,
    notes = new Map(
      side.notes.map(({ line, text }) => [
        line,
        { line, text, key: `${prefix}-${line}`, offsets: normalizeSearchChunks([{ text }]).rawOffsets },
      ]),
    ),
    selector = [...notes.values()].map((note) => `.${note.key}`).join(","),
    root = editor.getDomNode(),
    decorations = editor.createDecorationsCollection(
      [...notes.values()].map(({ line, text, key }) => ({
        range: new monaco.Range(
          line,
          editor.getModel().getLineMaxColumn(line),
          line,
          editor.getModel().getLineMaxColumn(line),
        ),
        options: {
          showIfCollapsed: true,
          after: { content: text, inlineClassName: `airi-review-note ${key}`, cursorStops: 2 },
        },
      })),
    );
  let matches = [],
    layers = [],
    frame = 0;
  const render = () => {
    frame = 0;
    for (const layer of layers) layer.remove();
    layers = [];
    for (const note of notes.values()) {
      const selected = matches.filter((match) => match.line === note.line),
        runs = [...root.querySelectorAll(`.${note.key}`)];
      if (!selected.length || !runs.length) continue;
      const layer = document.createElement("div");
      layer.dataset.airiReviewNotePaint = "";
      layer.setAttribute("aria-hidden", "true");
      Object.assign(layer.style, { position: "absolute", inset: "0", pointerEvents: "none" });
      runs[0].closest(".view-line").append(layer);
      layers.push(layer);
      paintNoteMatches(note, noteTextNodes(runs), selected, layer);
    }
    onRendered?.();
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(render);
  };
  const ownsNote = (node) =>
    node instanceof Element && (node.matches(selector) || !!node.querySelector(selector));
  const observer = new MutationObserver((events) => {
    // Own paint layers contain no native note marker. Their removal/creation
    // must not schedule another pass through this editor's rendered text.
    if (
      events.some(
        (event) =>
          (event.target instanceof Element ? event.target : event.target.parentElement)?.closest(selector) ||
          [...event.addedNodes, ...event.removedNodes].some(ownsNote),
      )
    )
      schedule();
  });
  observer.observe(root, { childList: true, characterData: true, subtree: true });
  const events = [editor.onDidChangeConfiguration(schedule), editor.onDidLayoutChange(schedule)];
  return {
    setSearch(value) {
      matches = value;
      schedule();
    },
    renderDeleted(line, sourceLine, layer) {
      const note = notes.get(line);
      if (!note) return;
      const runs = [...root.querySelectorAll(`.${note.key}`)];
      if (!runs.length) return;
      const source = noteTextNodes([sourceLine.firstElementChild]).at(-1),
        endpoint = document.createRange();
      // A collapsed Text boundary has the rendered caret geometry. Monaco's
      // empty-line placeholder occupies no source columns.
      endpoint.setStart(source, editor.getModel().getLineLength(line) ? source.length : 0);
      endpoint.collapse(true);
      const end = endpoint.getBoundingClientRect(),
        box = layer.getBoundingClientRect(),
        annotation = document.createElement("span");
      annotation.className = `airi-review-note ${note.key}`;
      annotation.textContent = noteTextNodes(runs)
        .map((node) => node.data)
        .join("");
      Object.assign(annotation.style, {
        position: "absolute",
        left: `${end.left - box.left}px`,
        top: `${sourceLine.getBoundingClientRect().top - box.top}px`,
        whiteSpace: "pre",
        userSelect: "none",
        pointerEvents: "none",
      });
      layer.append(annotation);
      paintNoteMatches(
        note,
        noteTextNodes([annotation]),
        matches.filter((match) => match.line === line),
        layer,
      );
    },
    dispose() {
      observer.disconnect();
      cancelAnimationFrame(frame);
      for (const event of events) event.dispose();
      for (const layer of layers) layer.remove();
      layers = [];
      matches = [];
      notes.clear();
      decorations.clear();
    },
  };
}

/** Monaco's inline deleted lines are view zones, outside original-editor decorations. */
function bindInlineSearch(diff, changes, noteOwners) {
  const original = diff.getOriginalEditor(),
    modified = diff.getModifiedEditor(),
    changeViewZones = modified.changeViewZones,
    zones = new Map();
  let frame = 0;
  const render = () => {
    frame = 0;
    const model = original.getModel(),
      lineHeight = original.getOption(EditorOptions.lineHeight.id);
    for (const { from, to, layer, zone } of zones.values()) {
      layer.replaceChildren();
      const lines = [...zone.domNode.children].filter((node) => node.classList.contains("view-line"));
      for (let line = from; line < to; line++) {
        const matches = new Map();
        for (const { range, options } of original.getLineDecorations(line)) {
          const kind = options.inlineClassName;
          if (kind !== "airi-code-search-match" && kind !== "airi-code-search-current") continue;
          const start = range.startLineNumber === line ? range.startColumn : 1,
            end = range.endLineNumber === line ? range.endColumn : model.getLineMaxColumn(line),
            key = `${start}:${end}`;
          if (!matches.has(key) || kind === "airi-code-search-current")
            matches.set(key, { start, end, kind });
        }
        for (const { start, end, kind } of matches.values()) {
          const left = original.getOffsetForColumn(line, start),
            right = original.getOffsetForColumn(line, end);
          if (left < 0 || right < 0) continue;
          const mark = document.createElement("div");
          mark.className = kind;
          Object.assign(mark.style, {
            position: "absolute",
            left: `${left}px`,
            top: `${(line - from) * lineHeight}px`,
            width: `${right - left}px`,
            height: `${lineHeight}px`,
          });
          layer.append(mark);
        }
        noteOwners.get("before")?.renderDeleted(line, lines[line - from], layer);
      }
    }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(render);
  };
  // Capture only this diff's actual zone creation. Its immutable compiler
  // mapping owns the before lines; the native zone owns pan, selection and copy.
  modified.changeViewZones = function (callback) {
    return changeViewZones.call(this, (accessor) =>
      callback({
        addZone(zone) {
          const id = accessor.addZone(zone),
            change = changes.find(([from, to, after]) => from < to && after - 1 === zone.afterLineNumber);
          if (change && zone.domNode.classList.contains("line-delete")) {
            const layer = document.createElement("div");
            layer.setAttribute("aria-hidden", "true");
            Object.assign(layer.style, { position: "absolute", inset: "0", pointerEvents: "none" });
            zone.domNode.append(layer);
            zones.set(id, { from: change[0], to: change[1], layer, zone });
            schedule();
          }
          return id;
        },
        removeZone(id) {
          zones.get(id)?.layer.remove();
          zones.delete(id);
          accessor.removeZone(id);
        },
        layoutZone(id) {
          accessor.layoutZone(id);
          schedule();
        },
      }),
    );
  };
  const events = [
    original.onDidChangeModelDecorations(schedule),
    original.onDidChangeConfiguration(schedule),
    original.onDidLayoutChange(schedule),
    modified.onDidLayoutChange(schedule),
  ];
  return {
    refresh: schedule,
    dispose() {
      cancelAnimationFrame(frame);
      for (const event of events) event.dispose();
      modified.changeViewZones = changeViewZones;
      for (const { layer } of zones.values()) layer.remove();
      zones.clear();
    },
  };
}

/** Static rows, shared rails and active native panes share one review camera.
 * The view owns its logical position; an editor owns only its model window. */
function bindReviewHorizontal(host, editors) {
  const view = host.closest("[data-review-diff]");
  if (!view) return { sync() {}, restore: (callback) => callback(), dispose() {} };
  let syncing = false,
    frame = 0;
  const widths = editors.map((editor) => {
    const layout = editor._getViewModel().viewLayout,
      native = layout.setMaxLineWidth;
    let measured = layout._maxLineWidth,
      minimum = 0;
    layout.setMaxLineWidth = function (width) {
      measured = width;
      return native.call(this, Math.max(width, minimum));
    };
    return {
      update(maximum) {
        const info = editor.getLayoutInfo(),
          extra =
            editor.getOption(EditorOptions.scrollBeyondLastColumn.id) *
              editor.getOption(EditorOptions.fontInfo.id).typicalHalfwidthCharacterWidth +
            info.verticalScrollbarWidth;
        // Empty space belongs to the shared camera, never to model text or
        // source columns. Short rows can pan to the same column as long rows.
        minimum = Math.max(0, maximum + info.contentWidth - extra);
        native.call(layout, Math.max(measured, minimum));
      },
      dispose() {
        layout.setMaxLineWidth = native;
      },
    };
  });
  const sync = () => host.dispatchEvent(new CustomEvent("airi:review-horizontal-request", { bubbles: true }));
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      sync();
    });
  };
  const update = (event) => {
    syncing = true;
    try {
      for (const width of widths) width.update(event.detail.maximum);
      for (const editor of editors) editor.setScrollLeft(event.detail.position, 1);
    } finally {
      syncing = false;
    }
  };
  view.addEventListener("airi:review-horizontal-position", update);
  const events = editors.map((editor) =>
    editor.onDidScrollChange((event) => {
      if (event.scrollWidthChanged || event.widthChanged) {
        schedule();
        return;
      }
      if (syncing || !event.scrollLeftChanged) return;
      if (!editor.hasWidgetFocus()) {
        // A newly mounted native diff can reveal its initial cursor after
        // computing alignment. That is preparation, not a reader pan.
        schedule();
        return;
      }
      host.dispatchEvent(
        new CustomEvent("airi:review-horizontal-request", {
          bubbles: true,
          detail: {
            position: editor.getScrollLeft(),
            maximum: Math.max(0, editor.getScrollWidth() - editor.getLayoutInfo().contentWidth),
          },
        }),
      );
    }),
  );
  return {
    restore(callback) {
      syncing = true;
      try {
        callback();
      } finally {
        syncing = false;
      }
    },
    sync() {
      sync();
      schedule();
    },
    dispose() {
      cancelAnimationFrame(frame);
      view.removeEventListener("airi:review-horizontal-position", update);
      for (const event of events) event.dispose();
      for (const width of widths) width.dispose();
    },
  };
}
export function installReadonlyDiffProvider(serviceOverrides = {}) {
  StandaloneServices.initialize({
    ...serviceOverrides,
    diffProviderFactoryService: {
      createDiffProvider() {
        return {
          onDidChange: () => ({ dispose() {} }),
          dispose() {},
          async computeDiff(original, modified) {
            const frozen = frozenChanges.get(original);
            if (!frozen || frozen.modified !== modified)
              throw Error("Readonly review requires compiler-produced diff mappings");
            return {
              identical: frozen.changes.length === 0,
              quitEarly: false,
              moves: [],
              changes: frozen.changes,
            };
          },
        };
      },
    },
  });
}

/** Diff and row correspondence are compiler inputs. No browser-side diff computation. */
export function createReadonlyDiff(host, descriptor, options) {
  if (descriptor.sourceOnly) {
    const sideName = descriptor.before.sourceLines.length ? "before" : "after",
      side = descriptor[sideName];
    const model = monaco.editor.createModel(side.text, "plaintext");
    const tokens = globalThis.__AIRI_CODE_TOKENS__.attach(model, side.code);
    const editor = monaco.editor.create(host, {
      ...readonlyEditorOptions("review"),
      ...options,
      model,
      readOnly: true,
      domReadOnly: true,
      lineNumbers: (n) => String(side.sourceLines[n - 1] ?? ""),
    });
    const presentation = bindReadonlyEditor(editor, "review");
    const notes = side.notes.length ? showReviewNotes(editor, side) : null;
    const horizontal = bindReviewHorizontal(host, [editor]);
    return {
      editor,
      restoreViewState: (state) => horizontal.restore(() => editor.restoreViewState(state)),
      syncHorizontal: () => horizontal.sync(),
      setNoteSearch: (value) => notes?.setSearch(value[sideName]),
      modelLines: model.getLineCount(),
      focused: () => editor.hasWidgetFocus(),
      dispose() {
        notes?.dispose();
        horizontal.dispose();
        presentation.dispose();
        editor.dispose();
        tokens.dispose();
        model.dispose();
      },
    };
  }
  const original = monaco.editor.createModel(descriptor.before.text, "plaintext");
  const modified = monaco.editor.createModel(descriptor.after.text, "plaintext");
  const tokens = [
    globalThis.__AIRI_CODE_TOKENS__.attach(original, descriptor.before.code),
    globalThis.__AIRI_CODE_TOKENS__.attach(modified, descriptor.after.code),
  ];
  const changes = descriptor.changes.map(
    ([a, b, c, d]) => new DetailedLineRangeMapping(new LineRange(a, b), new LineRange(c, d)),
  );
  frozenChanges.set(original, { modified, changes });
  const diff = monaco.editor.createDiffEditor(host, {
    ...readonlyEditorOptions("review"),
    ...options,
    readOnly: true,
    domReadOnly: true,
    originalEditable: false,
    renderSideBySide: options.renderSideBySide ?? true,
    useInlineViewWhenSpaceIsLimited: false,
    renderOverviewRuler: false,
    enableSplitViewResizing: true,
    renderMarginRevertIcon: false,
    renderGutterMenu: false,
    hideUnchangedRegions: { enabled: false },
  });
  const noteOwners = new Map(),
    inlineSearch = bindInlineSearch(diff, descriptor.changes, noteOwners);
  diff.setModel({ original, modified });
  const presentation = [diff.getOriginalEditor(), diff.getModifiedEditor()].map((editor) =>
    bindReadonlyEditor(editor, "review"),
  );
  for (const [side, editor] of [
    ["before", diff.getOriginalEditor()],
    ["after", diff.getModifiedEditor()],
  ]) {
    editor.updateOptions({ lineNumbers: (n) => String(descriptor[side].sourceLines[n - 1] ?? "") });
    if (descriptor[side].notes.length)
      noteOwners.set(
        side,
        showReviewNotes(editor, descriptor[side], side === "before" ? inlineSearch.refresh : undefined),
      );
  }
  const horizontal = bindReviewHorizontal(host, [diff.getOriginalEditor(), diff.getModifiedEditor()]);
  return {
    editor: diff,
    restoreViewState: (state) => horizontal.restore(() => diff.restoreViewState(state)),
    syncHorizontal: () => horizontal.sync(),
    setNoteSearch(value) {
      for (const [side, notes] of noteOwners) notes.setSearch(value[side]);
      inlineSearch.refresh();
    },
    modelLines: original.getLineCount() + modified.getLineCount(),
    focused: () => diff.getOriginalEditor().hasWidgetFocus() || diff.getModifiedEditor().hasWidgetFocus(),
    dispose() {
      for (const notes of noteOwners.values()) notes.dispose();
      inlineSearch.dispose();
      noteOwners.clear();
      horizontal.dispose();
      for (const lease of presentation) lease.dispose();
      diff.dispose();
      frozenChanges.delete(original);
      for (const token of tokens) token.dispose();
      original.dispose();
      modified.dispose();
    },
  };
}
