/** Shared overflow root: fixed native widgets must not inherit article clipping/containment. */
export function installMonacoPresentation() {
  let root = document.getElementById("airi-monaco-overlays");
  if (root) return root;
  root = document.createElement("div");
  root.id = "airi-monaco-overlays";
  // Native hover styling is scoped to .monaco-editor. The portal must retain
  // that styling boundary, otherwise its background is transparent and code
  // uses Light+ foregrounds on whatever document happens to be underneath.
  root.className = "monaco-editor airi-monaco-overlays";
  document.body.append(root);
  const style = document.createElement("style");
  style.dataset.airiMonaco = "";
  style.textContent = `
    #airi-monaco-overlays{position:fixed;inset:0;z-index:var(--layer-cv,2200);pointer-events:none;background:transparent;font:13px/1.5 var(--reader-mono,monospace);text-align:left}
    .airi-monaco-overlays>*{pointer-events:auto}
    .airi-native-build-picker-host .quick-input-widget{border-radius:0;max-width:calc(100vw - 24px);box-shadow:0 8px 28px #0003}
    .airi-monaco-overlays .monaco-hover{max-width:calc(100vw - 24px)!important;max-height:calc(100dvh - 96px)!important;border-radius:0;box-shadow:0 8px 28px #0003}
    .airi-monaco-overlays .monaco-hover p{margin:6px 0}
    .airi-monaco-overlays .monaco-hover h3{font-size:13px;line-height:1.5;margin:4px 0}
    .airi-monaco-overlays .monaco-hover a{color:var(--link,#82d1ee)}
    .monaco-editor .reference-zone-widget{font:13px/1.5 var(--reader-mono,monospace);text-align:left}
    .monaco-menu,.monaco-menu .monaco-action-bar,.context-view.monaco-menu-container{border-radius:0!important}
    .monaco-editor .reference-zone-widget .head .peekview-actions{height:100%;display:flex;align-items:center;justify-content:flex-end;flex:0 0 auto}
    .monaco-editor .reference-zone-widget .head .peekview-title{flex:1;min-width:0}
    .monaco-editor .reference-zone-widget .head .action-item{height:100%;display:flex;align-items:center}
    .monaco-editor .reference-zone-widget .peekview-title{display:flex;align-items:center;gap:10px;min-width:0}
    .monaco-editor .reference-zone-widget .airi-peek-trail{display:flex;flex:1;min-width:0;gap:4px;overflow-x:auto;scrollbar-width:none}
    .monaco-editor .reference-zone-widget .airi-peek-trail button{min-width:0;max-width:180px;padding:2px 7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:0;border-radius:0;background:transparent;color:var(--text-secondary,#a3aeb7);cursor:pointer}
    .monaco-editor .reference-zone-widget .airi-peek-trail button[aria-current=step]{background:var(--accent-soft,#4a2433);color:var(--text,#d5d9dc)}
    .monaco-editor .reference-zone-widget .peekview-title .filename{font-size:13px!important}
    .monaco-editor .reference-zone-widget .peekview-title .dirname{font-size:12px!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .monaco-editor .reference-zone-widget .monaco-list{font-size:13px!important}
    .monaco-editor .reference-zone-widget .monaco-action-bar .action-label{min-width:24px;height:100%;min-height:0;padding:0 4px;display:flex;align-items:center;box-sizing:border-box}
    .monaco-editor .reference-zone-widget .monaco-action-bar .action-item.disabled{opacity:.4}
    .monaco-editor .airi-peek-narrow .monaco-sash{display:none}
    .monaco-editor .view-line .airi-source-explanation{color:var(--code-comment,#6a9955);font-style:normal}
    .monaco-scrollable-element > .scrollbar > .slider{border-radius:0}
    .monaco-editor .airi-peek-narrow .ref-tree{border-left:0!important;border-top:1px solid var(--accent,#fb7299)}
    @media(prefers-reduced-motion:no-preference){.airi-monaco-overlays .monaco-hover{animation:airi-monaco-appear var(--motion-feedback,120ms) ease-out}@keyframes airi-monaco-appear{from{opacity:0}to{opacity:1}}}
  `;
  document.head.append(style);
  return root;
}

export function monacoColors(dark) {
  const root = typeof document === "undefined" ? null : document.documentElement;
  const style = root && (root.dataset.theme === "dark") === dark ? getComputedStyle(root) : null;
  const color = (name, fallback) => {
    const value = style?.getPropertyValue(name).trim();
    if (/^#[\da-f]{6}$/i.test(value ?? "")) return value;
    if (style && value && globalThis.CSS?.supports("color", value)) {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d");
      if (context) {
        context.fillStyle = value;
        const resolved = context.fillStyle;
        if (/^#[\da-f]{6}$/i.test(resolved)) return resolved;
        context.fillRect(0, 0, 1, 1);
        const rgba = context.getImageData(0, 0, 1, 1).data;
        if (rgba[3]) return "#" + [...rgba.slice(0, 3)].map((n) => n.toString(16).padStart(2, "0")).join("");
      }
    }
    return fallback;
  };
  const bg = color("--bg-code", dark ? "#1f1f1f" : "#ffffff"),
    surface = color("--bg-surface", dark ? "#181b1e" : "#fafaf8");
  const fg = color("--text", dark ? "#d5d9dc" : "#25292d"),
    muted = color("--text-secondary", dark ? "#a3aeb7" : "#535f68");
  const border = color("--border-light", dark ? "#343c43" : "#d4d9d8"),
    accent = color("--accent", dark ? "#fb7299" : "#a93667");
  const selection = color("--selection-bg", dark ? "#633047" : "#f2bfd2"),
    soft = color("--accent-soft", dark ? "#4a2433" : "#f6dce7");
  return {
    "editor.background": bg,
    "editor.foreground": fg,
    focusBorder: "#00000000",
    "editor.selectionBackground": selection,
    "editor.inactiveSelectionBackground": soft,
    "editor.selectionHighlightBackground": accent + "24",
    "editor.selectionHighlightBorder": accent + "55",
    "editor.wordHighlightBackground": accent + "20",
    "editor.wordHighlightStrongBackground": accent + "38",
    "editor.wordHighlightTextBackground": accent + "18",
    "editor.wordHighlightBorder": accent + "40",
    "editor.wordHighlightStrongBorder": accent + "80",
    "editor.wordHighlightTextBorder": accent + "30",
    "editor.lineHighlightBackground": accent + "08",
    "editor.lineHighlightBorder": accent + "18",
    "editorCursor.foreground": accent,
    "editorBracketMatch.background": accent + "24",
    "editorBracketMatch.border": accent + "80",
    "editor.findMatchBackground": accent + "66",
    "editor.findMatchHighlightBackground": accent + "24",
    "editor.findMatchBorder": accent,
    "editor.findMatchHighlightBorder": accent + "55",
    "editorHoverWidget.background": surface,
    "editorHoverWidget.foreground": fg,
    "editorHoverWidget.border": border,
    "editorHoverWidget.highlightForeground": accent,
    "editorHoverWidget.statusBarBackground": soft,
    "peekView.border": accent,
    "peekViewTitle.background": surface,
    "peekViewTitleLabel.foreground": fg,
    "peekViewTitleDescription.foreground": muted,
    "peekViewEditor.background": bg,
    "peekViewEditorGutter.background": bg,
    "peekViewEditor.matchHighlightBackground": selection,
    "peekViewResult.background": surface,
    "peekViewResult.fileForeground": fg,
    "peekViewResult.lineForeground": muted,
    "peekViewResult.matchHighlightBackground": selection,
    "peekViewResult.selectionBackground": soft,
    "peekViewResult.selectionForeground": fg,
    "list.focusBackground": soft,
    "list.activeSelectionBackground": selection,
    "list.activeSelectionForeground": fg,
    "list.focusOutline": accent,
    "quickInput.background": surface,
    "quickInput.foreground": fg,
    "quickInputTitle.background": soft,
    "quickInputList.focusBackground": soft,
    "quickInputList.focusForeground": fg,
    "quickInputList.focusIconForeground": accent,
    "pickerGroup.foreground": accent,
    "pickerGroup.border": border,
    "list.hoverBackground": soft,
    "menu.background": surface,
    "menu.foreground": fg,
    "menu.border": border,
    "menu.selectionBackground": soft,
    "menu.selectionForeground": fg,
    "menu.separatorBackground": border,
    disabledForeground: muted,
    "scrollbarSlider.background": dark ? "#a3aeb744" : "#535f6833",
    "scrollbarSlider.hoverBackground": dark ? "#a3aeb777" : "#535f6866",
    "scrollbarSlider.activeBackground": dark ? "#a3aeb7aa" : "#535f6899",
    "sash.hoverBorder": dark ? "#a3aeb777" : "#535f6866",
  };
}
