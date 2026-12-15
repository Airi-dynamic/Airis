import { bindMonacoAccessibilityHost } from "./monaco/monaco-accessibility.mjs";

/** Shared native read-only interaction policy; each surface owns geometry. */
export function readonlyEditorOptions(surface = "article") {
  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  return {
    readOnly: true,
    domReadOnly: true,
    selectionHighlight: true,
    occurrencesHighlight: "singleFile",
    renderLineHighlight: "all",
    renderLineHighlightOnlyWhenFocus: true,
    matchBrackets: "always",
    cursorBlinking: reduced ? "solid" : "smooth",
    cursorSmoothCaretAnimation: reduced ? "off" : "on",
    smoothScrolling: !reduced && ["source", "peek"].includes(surface),
    links: true,
    quickSuggestions: false,
    wordBasedSuggestions: "off",
    suggestOnTriggerCharacters: false,
    parameterHints: { enabled: false },
    dragAndDrop: false,
    scrollBeyondLastLine: false,
    // A rendering cutoff hides valid source columns behind "Show more".
    // Bound model delivery instead of silently truncating the supplied text.
    stopRenderingLineAfter: -1,
    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
    hover: { enabled: surface === "article" ? "off" : "on", above: true, sticky: true, delay: 300 },
    fixedOverflowWidgets: true,
    overflowWidgetsDomNode: globalThis.__AIRI_MONACO_OVERLAYS__,
  };
}
export function bindReadonlyEditor(editor, surface = "article") {
  const accessibility = bindMonacoAccessibilityHost(editor.getContainerDomNode());
  const media = matchMedia("(prefers-reduced-motion: reduce)");
  const apply = () => editor.updateOptions(readonlyEditorOptions(surface));
  apply();
  installReadonlyRails(editor.getDomNode()?.getRootNode());
  // Monaco replaces its view DOM when setModel changes the projection, and
  // has no view at all before the first model. Bind interaction to the stable
  // editor container so Find and focus handling survive every window commit.
  const host = editor.getContainerDomNode();
  const find = (event) => {
    event.stopPropagation();
    void editor.getAction("actions.find")?.run();
  };
  const preservePointerFocus = (event) => {
    if (
      event.button !== 0 ||
      editor.hasTextFocus() ||
      event.target?.closest?.(".find-widget,.reference-zone-widget,.monaco-hover,.monaco-menu")
    )
      return;
    // Native focus scrolls the offscreen input surface before Monaco
    // positions it at the clicked line. Focus it without scrolling first.
    const input = host?.querySelector("textarea.inputarea,.native-edit-context");
    input?.focus({ preventScroll: true });
  };
  host?.addEventListener("pointerdown", preservePointerFocus, true);
  host?.addEventListener("airi:code-find", find);
  media.addEventListener("change", apply);
  return {
    dispose() {
      accessibility.dispose();
      media.removeEventListener("change", apply);
      host?.removeEventListener("airi:code-find", find);
      host?.removeEventListener("pointerdown", preservePointerFocus, true);
    },
  };
}

/** Menus and native editors can have distinct ShadowRoot style boundaries. */
export function installReadonlyRails(boundary) {
  // A document stylesheet cannot reach the native menu's shadow boundary.
  // Keep its rail shape and palette consistent with the document and Peek.
  if (boundary && !boundary.querySelector("style[data-airi-reader-rails]")) {
    const style = document.createElement("style");
    style.dataset.airiReaderRails = "";
    style.dataset.airiMonaco = "";
    style.textContent = `.monaco-editor .view-line .airi-source-explanation{color:var(--code-comment,#6a9955);font-style:normal}
      .monaco-scrollable-element > .scrollbar > .slider{border-radius:0!important}
      .monaco-scrollable-element > .scrollbar > .slider{background:var(--sb-thumb,#8892a0)!important}
      .monaco-scrollable-element > .scrollbar > .slider:hover{background:var(--sb-thumb-hover,#9aa5b3)!important}
      .monaco-scrollable-element > .scrollbar > .slider.active{background:var(--sb-thumb-active,#b3bec9)!important}
      .airi-peek-trail{scrollbar-width:none!important;border:0!important}
      .airi-peek-trail::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}`;
    (boundary.head ?? boundary).append(style);
  }
}
