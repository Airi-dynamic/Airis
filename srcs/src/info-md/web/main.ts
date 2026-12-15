import { basicSetup } from "codemirror";
import { EditorState, Prec, type Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  keymap,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import {
  SearchQuery,
  findNext,
  findPrevious,
  getSearchQuery,
  replaceAll as replaceAllMatches,
  replaceNext,
  search,
  setSearchQuery,
} from "@codemirror/search";
import { createDraftStore, type DraftRecord, type DraftStore } from "./draft-store.js";
import {
  terminalThemeNames,
  DEFAULT_TERMINAL_THEME,
  terminalThemeCSS,
  readTerminalTheme,
} from "../../shared/terminal/terminal-themes.js";
import { installDiscoEffects } from "../../shared/terminal/disco-effects.js";
import {
  availableMermaidThemes,
  compileMarkdown,
  resolveOptions,
  themeOptions,
  updateInfoFrontMatter,
} from "../converter.js";
import { DEFAULT_MARKDOWN } from "../default-document.js";
import { renderMermaidBrowser } from "../mermaid-browser.js";
import "../../styles/controls.css";
import "./styles.css";
import "../../styles/terminal/terminal-themes.css";
import { suppressNativeControlTitles } from "../../client/figures/layout/native-control-descriptions";
import { EDITOR_COMMANDS, editorCompletions, executeEditorCommand } from "./terminal-commands.js";

suppressNativeControlTitles(document);

type CompileResult = Awaited<ReturnType<typeof compileMarkdown>>;
type FileHandle = {
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(value: string): Promise<void>; close(): Promise<void> }>;
};
type MountOptions = {
  initialMarkdown?: string;
  filename?: string;
  embedded?: boolean;
  terminalTheme?: string;
  onExit?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
};
type ModelContext = {
  registerTool(
    tool: {
      name: string;
      title: string;
      description: string;
      inputSchema: object;
      annotations: { readOnlyHint: boolean; untrustedContentHint: boolean };
      execute(input: unknown): unknown | Promise<unknown>;
    },
    options?: { signal?: AbortSignal },
  ): void | Promise<void>;
};
type PromptMode = "command" | "search" | "option";
type MessageTone = "info" | "warning" | "error";
type InfoOptions = ReturnType<typeof resolveOptions>;
type SetField = {
  key: string;
  note: string;
  read(options: InfoOptions): string;
  write(value: string): Record<string, unknown>;
  values?: readonly string[];
  swatches?: boolean;
};

const LINE_OPTION = "line";
const COMMAND_PLACEHOLDER = ":help 命令 · :copy 复制 INFO · :w 保存草稿 · :q 返回终端";
// 选项表就是 :set 的全部内容：一行一个 key = value，没有下拉框、取色器和滑杆。
// 取值合法性交给 updateInfoFrontMatter + resolveOptions 判定，这里只负责怎么读写。
const SET_FIELDS: readonly SetField[] = [
  { key: "theme", note: "文档风格", swatches: true, read: (o) => o.theme, write: (v) => ({ theme: v }) },
  { key: "space", note: "空间 key", read: (o) => o.space, write: (v) => ({ space: v }) },
  { key: "table-width", note: "表格宽度", read: (o) => o.tableWidth, write: (v) => ({ tableWidth: v }) },
  {
    key: "breaks",
    note: "普通换行生成 <br/>",
    values: ["on", "off"],
    read: (o) => (o.breaks ? "on" : "off"),
    write: (v) => ({ breaks: v === "on" }),
  },
  {
    key: "mermaid-enabled",
    note: "启用 Mermaid 渲染",
    values: ["on", "off"],
    read: (o) => (o.mermaid.enabled ? "on" : "off"),
    write: (v) => ({ mermaid: { enabled: v === "on" } }),
  },
  {
    key: "mermaid-theme",
    note: "图表主题",
    values: availableMermaidThemes,
    read: (o) => o.mermaid.theme,
    write: (v) => ({ mermaid: { theme: v } }),
  },
  {
    key: "mermaid-background",
    note: "背景色 #rrggbb",
    read: (o) => o.mermaid.background,
    write: (v) => {
      if (!/^#[0-9a-f]{6}$/i.test(v)) throw new Error("背景色必须写成 #rrggbb");
      return { mermaid: { background: v } };
    },
  },
  {
    key: "mermaid-scale",
    note: "像素倍率 1-4",
    values: ["1", "1.5", "2", "2.5", "3", "3.5", "4"],
    read: (o) => String(o.mermaid.scale),
    write: (v) => ({ mermaid: { scale: Number(v) } }),
  },
  {
    key: "mermaid-width",
    note: "最大宽度 320-4096",
    read: (o) => String(o.mermaid.maxWidth),
    write: (v) => ({ mermaid: { maxWidth: Number(v) } }),
  },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1048576).toFixed(1)} MiB`;
}

function downloadText(content: string, filename: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function escapeFilename(filename: string, extension: string): string {
  const base =
    filename
      .replace(/\.(?:md|markdown)$/iu, "")
      .replace(/[^\p{L}\p{N}._-]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || "document";
  return `${base}${extension}`;
}

async function copyText(value: string): Promise<"clipboard" | "legacy" | "manual"> {
  const previousFocus = document.activeElement as HTMLElement | null;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return "clipboard";
    }
  } catch {
    // Continue with the local selection fallback.
  }
  const area = document.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    /* Show selectable source instead. */
  } finally {
    area.remove();
    if (previousFocus?.isConnected) previousFocus.focus();
  }
  return copied ? "legacy" : "manual";
}

const matchMark = Decoration.mark({ class: "cm-search-match" });
const currentMark = Decoration.mark({ class: "cm-search-current" });

// getCursor 的 .d.ts 只声明成 Iterator，运行时的 SearchCursor 其实带 Symbol.iterator。
function eachMatch(
  cursor: Iterator<{ from: number; to: number }>,
  visit: (match: { from: number; to: number }) => void,
): void {
  while (true) {
    const step = cursor.next();
    if (step.done) return;
    visit(step.value);
  }
}

// search() 自带的高亮在面板关闭时是惰性的（`!panel || !valid → Decoration.none`），
// 所以自己扫可见范围上色：当前匹配实心，其余淡化。
function markSearchMatches(view: EditorView): DecorationSet {
  const query = getSearchQuery(view.state);
  if (!query.valid) return Decoration.none;
  const head = view.state.selection.main.from;
  const marks: Range<Decoration>[] = [];
  for (const range of view.visibleRanges) {
    eachMatch(query.getCursor(view.state, range.from, range.to), (match) => {
      if (match.from === match.to) return;
      marks.push((match.from === head ? currentMark : matchMark).range(match.from, match.to));
    });
  }
  return Decoration.set(marks, true);
}

const searchHighlight = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = markSearchMatches(view);
    }
    update(update: ViewUpdate) {
      this.decorations = markSearchMatches(update.view);
    }
  },
  { decorations: (value) => value.decorations },
);

export class InfoMarkdownEditor {
  ready: Promise<void>;
  drafts: DraftStore;
  draftId?: string;
  draftRevision = 0;
  bufferEpoch = 0;
  saveQueue = Promise.resolve();
  root: HTMLElement;
  editor!: EditorView;
  result: CompileResult | null = null;
  filename: string;
  savedSource: string;
  fileHandle: FileHandle | null = null;
  compileTimer = 0;
  compileVersion = 0;
  destroyed = false;
  nodes!: Record<string, HTMLElement>;
  beforeUnload: (event: BeforeUnloadEvent) => void;
  captureShortcut: (event: KeyboardEvent) => void;
  keyDown: (event: KeyboardEvent) => void;
  webMcpLifecycle: AbortController | null = null;
  options: MountOptions;
  disco!: ReturnType<typeof installDiscoEffects>;
  commandHistory: string[] = [];
  historyIndex = 0;
  historyDraft = "";
  paletteIndex = 0;
  paletteDrafts: DraftRecord[] | null = null;
  mode: PromptMode = "command";
  optionKey = "";
  searchText = "";
  searchOrigin = 0;
  messageTimer = 0;
  get paletteActions() {
    if (this.paletteDrafts)
      return this.paletteDrafts.map((record) => ({
        label: record.filename + " · " + new Date(record.updatedAt).toLocaleString(),
        hint: record.id,
        run: () => this.draftCommand("open", record.id),
      }));
    // rawLine 命令要整行原文，放进分页器只会被当成空参数执行，所以只在命令行里可用。
    return EDITOR_COMMANDS.filter((command) => command.name !== "help" && !command.rawLine).flatMap(
      (command) =>
        command.name === "export"
          ? ["md", "html"].map((format) => ({
              label: "下载 " + format.toUpperCase(),
              hint: ":export " + format,
              run: () => this.runCommand(":export " + format),
            }))
          : [
              {
                label: command.label,
                hint: command.hint || command.help,
                run: () =>
                  command.name === LINE_OPTION
                    ? this.startOption(LINE_OPTION)
                    : this.runCommand(command.name === "draft" ? ":draft list" : ":" + command.name),
              },
            ],
    );
  }

  constructor(root: HTMLElement, options: MountOptions = {}) {
    this.root = root;
    this.options = options;
    let scope = "/";
    try {
      scope = new URL(".", options.embedded ? parent.location.href : location.href).pathname;
    } catch {}
    this.drafts = createDraftStore(scope);
    if (!document.getElementById("info-terminal-palettes")) {
      const style = document.createElement("style");
      style.id = "info-terminal-palettes";
      style.textContent = terminalThemeCSS();
      document.head.append(style);
    }
    this.filename = options.filename || "未命名.md";
    this.savedSource = options.initialMarkdown ?? DEFAULT_MARKDOWN;
    this.beforeUnload = (event) => {
      if (!this.isDirty()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    // Claim shell shortcuts before CodeMirror processes them as document edits.
    this.captureShortcut = (event) => {
      if (event.isComposing) return;
      // Ctrl+Z suspends on macOS; Cmd+Z remains the normal editor undo command.
      if (event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "z") {
        event.preventDefault();
        event.stopPropagation();
        this.quit();
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key === "Enter" &&
        this.nodes.palette.hidden &&
        this.nodes.settings.hidden
      ) {
        event.preventDefault();
        event.stopPropagation();
        void this.copyStorage();
      }
    };
    this.keyDown = (event) => {
      if (event.isComposing) return;
      if (!this.nodes.palette.hidden || !this.nodes.settings.hidden) {
        if (event.key === "Escape") {
          event.preventDefault();
          this.closeDialogs();
          return;
        }
        if (event.key === "Tab") {
          const dialog = this.nodes.palette.hidden ? this.nodes.settings : this.nodes.palette;
          const fields = [
            ...dialog.querySelectorAll<HTMLElement>('button,input,select,textarea,[tabindex="0"]'),
          ].filter((node) => !node.hidden);
          const index = fields.indexOf(document.activeElement as HTMLElement);
          if ((event.shiftKey && index <= 0) || (!event.shiftKey && index === fields.length - 1)) {
            event.preventDefault();
            fields[event.shiftKey ? fields.length - 1 : 0]?.focus();
          }
        }
        return;
      }
      if (event.key === "Escape") {
        // 搜索与选项模式先吃掉一次 Escape（在输入框自己的处理器里），第二次才轮到焦点链。
        if (event.defaultPrevented) return;
        event.preventDefault();
        if (document.activeElement === this.nodes["app-command"]) this.focusEditor();
        else this.focusCommand();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        this.openPalette();
        return;
      }
      if (event.altKey && ["1", "2", "3"].includes(event.code.replace("Digit", ""))) {
        event.preventDefault();
        if (event.code === "Digit1") this.focusEditor();
        else this.showResultTab(event.code === "Digit2" ? "preview" : "source");
        return;
      }
      if (event.ctrlKey && event.key === ";") {
        event.preventDefault();
        this.focusCommand();
        return;
      }
      if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1) {
        const target = event.target as HTMLElement | null;
        if (
          !target?.isContentEditable &&
          !target?.closest?.('input,textarea,select,[role="button"],button,a')
        )
          this.focusEditor();
      }
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() === "o") {
        event.preventDefault();
        void this.openFile();
      }
      if (event.key.toLowerCase() === "s") {
        event.preventDefault();
        void this.saveFile();
      }
    };
    this.renderShell();
    this.disco = installDiscoEffects(this.root);
    this.root.dataset.embedded = String(Boolean(options.embedded));
    this.setTerminalTheme(options.terminalTheme || readTerminalTheme());
    this.mountEditor(this.savedSource);
    this.bindEvents();
    this.renderSettings();
    this.updateDirtyState();
    this.scheduleCompile(0);
    window.addEventListener("beforeunload", this.beforeUnload);
    this.ready =
      options.initialMarkdown !== undefined && !options.filename
        ? Promise.resolve()
        : this.restoreDraft(options.filename);
  }

  renderShell(): void {
    this.root.className = "info-md-root";
    this.root.innerHTML = `
      <main class="app-shell" data-mobile-panel="editor">
        <div class="mobile-tabs" role="tablist" aria-label="工作区">
          <button type="button" role="tab" data-mobile-target="editor" aria-selected="true">Markdown</button>
          <button type="button" role="tab" data-mobile-target="result" aria-selected="false">预览与源码</button>
        </div>
        <section class="workspace">
          <section class="pane editor-pane" aria-label="Markdown 编辑器"><div id="editor"></div></section>
          <section class="pane result-pane" aria-label="INFO 输出">
            <div id="diagnostics" class="diagnostics" hidden></div>
            <iframe id="preview" title="INFO 文档效果预览" sandbox="allow-same-origin"></iframe>
            <textarea id="source" class="source-view" readonly spellcheck="false" aria-label="生成的 INFO HTML 源码" hidden></textarea>
          </section>
        </section>
        <form id="app-command-form" class="statusline" data-mode="command" autocomplete="off">
          <label id="prompt-label" for="app-command"><b id="prompt-name">info-md</b><span id="prompt-mark">:</span></label>
          <input id="app-command" aria-label="INFO 编辑器命令" aria-controls="palette-list" spellcheck="false" placeholder="${COMMAND_PLACEHOLDER}"/>
          <span id="search-count" role="status" hidden></span>
          <span id="toast" class="toast" role="status" aria-live="polite" hidden></span>
          <span id="cursor-position"></span>
          <span id="filename" role="button" tabindex="0" aria-description=":open 打开文件"></span>
          <span id="save-state" role="button" tabindex="0" aria-description=":w 保存草稿"></span>
          <span id="result-meta" role="button" tabindex="0" aria-description=":source 查看 INFO 源码">待编译</span>
          <span class="view-tabs" role="tablist" aria-label="输出视图">
            <button type="button" id="preview-tab" role="tab" aria-selected="true">效果</button>
            <button type="button" id="source-tab" role="tab" aria-selected="false">源码</button>
          </span>
        </form>
        <div id="palette" class="completion-pager" hidden>
          <div class="completion-border" aria-hidden="true"><span>┌</span><span>${"─".repeat(160)}</span><span>┐</span></div>
          <div id="palette-list" role="listbox" aria-label="命令列表"></div>
          <div class="completion-border" aria-hidden="true"><span>└</span><span>${"─".repeat(160)}</span><span>┘</span></div>
        </div>
        <aside id="settings" class="settings" role="dialog" aria-labelledby="settings-title" hidden>
          <div class="settings-head"><h2 id="settings-title">:set 文档设置</h2><button type="button" id="close-settings">Esc 关闭</button></div>
          <p class="settings-note">写入 Markdown front matter。点一行或按 Enter 后，在提示符里给它赋值。</p>
          <div id="settings-list" class="settings-list"></div>
        </aside>
        <input id="file-input" type="file" accept=".md,.markdown,text/markdown,text/plain" hidden/>
      </main>`;
    const ids = [
      "editor",
      "preview",
      "source",
      "diagnostics",
      "app-command-form",
      "app-command",
      "prompt-name",
      "prompt-mark",
      "search-count",
      "toast",
      "cursor-position",
      "filename",
      "save-state",
      "result-meta",
      "preview-tab",
      "source-tab",
      "palette",
      "palette-list",
      "settings",
      "settings-list",
      "close-settings",
      "file-input",
    ];
    this.nodes = Object.fromEntries(ids.map((id) => [id, this.root.querySelector<HTMLElement>(`#${id}`)!]));
  }

  mountEditor(source: string): void {
    const state = EditorState.create({
      doc: source,
      extensions: [
        basicSetup,
        markdown(),
        syntaxHighlighting(
          HighlightStyle.define([
            { tag: [tags.keyword, tags.heading, tags.strong], color: "var(--term-pink)", fontWeight: "bold" },
            { tag: [tags.string, tags.link, tags.url], color: "var(--term-green)" },
            { tag: [tags.number, tags.bool, tags.atom], color: "var(--term-yellow)" },
            { tag: [tags.comment, tags.meta], color: "var(--term-muted)" },
            { tag: [tags.function(tags.variableName), tags.typeName], color: "var(--term-cyan)" },
            { tag: tags.emphasis, fontStyle: "italic" },
          ]),
        ),
        EditorView.lineWrapping,
        search(),
        // basicSetup 里烤进了 searchKeymap，不加最高优先级就会原样弹出 CodeMirror 搜索面板。
        Prec.highest(
          keymap.of([
            {
              key: "Mod-f",
              run: () => {
                this.enterSearch();
                return true;
              },
            },
            { key: "Mod-g", run: () => this.findStep(1), shift: () => this.findStep(-1) },
            { key: "F3", run: () => this.findStep(1), shift: () => this.findStep(-1) },
            {
              key: "Mod-Alt-g",
              run: () => {
                this.startOption(LINE_OPTION);
                return true;
              },
            },
          ]),
        ),
        searchHighlight,
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) this.updateCursor();
          if (!update.docChanged) return;
          this.result = null;
          this.updateDirtyState();
          this.scheduleCompile();
        }),
      ],
    });
    this.editor = new EditorView({ state, parent: this.nodes.editor });
    this.updateCursor();
  }

  bindEvents(): void {
    this.nodes.preview.addEventListener("load", () => {
      const win = (this.nodes.preview as HTMLIFrameElement).contentWindow;
      // Same-origin access only; scripts in imported Markdown remain disabled by sandbox.
      win?.addEventListener("keydown", this.captureShortcut, true);
      win?.addEventListener("keydown", this.keyDown);
    });
    this.nodes["app-command"].addEventListener("input", () => {
      if (this.mode === "search") {
        this.applyQuery((this.nodes["app-command"] as HTMLInputElement).value, true);
        return;
      }
      if (this.mode === "option") return;
      if (!this.nodes.palette.hidden) {
        this.paletteIndex = 0;
        this.renderPalette();
      }
    });
    this.nodes["app-command"].addEventListener("keydown", (event) => this.commandKeyDown(event));
    this.nodes["app-command-form"].addEventListener("submit", (event) => {
      event.preventDefault();
      this.submitCommand();
    });
    this.nodes["close-settings"].addEventListener("click", () => this.toggleSettings(false));
    this.nodes["preview-tab"].addEventListener("click", () => this.showResultTab("preview"));
    this.nodes["source-tab"].addEventListener("click", () => this.showResultTab("source"));
    // 鼠标路径保留但不做按钮外观：文件名、脏标记、编译信息本身就是落点。
    for (const [id, run] of [
      ["filename", () => void this.openFile()],
      ["save-state", () => void this.saveFile()],
      ["result-meta", () => this.showResultTab("source")],
    ] as const) {
      const node = this.nodes[id];
      node.addEventListener("click", run);
      node.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        run();
      });
    }
    this.root.querySelectorAll<HTMLElement>("[data-mobile-target]").forEach((button) =>
      button.addEventListener("click", () => {
        const target = button.dataset.mobileTarget || "editor";
        this.root.querySelector<HTMLElement>(".app-shell")!.dataset.mobilePanel = target;
        this.root
          .querySelectorAll<HTMLElement>("[data-mobile-target]")
          .forEach((item) => item.setAttribute("aria-selected", String(item === button)));
      }),
    );
    this.nodes["file-input"].addEventListener("change", (event) => void this.readFallbackFile(event));
    window.addEventListener("keydown", this.captureShortcut, true);
    window.addEventListener("keydown", this.keyDown);
  }

  commandKeyDown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    const input = this.nodes["app-command"] as HTMLInputElement;
    if (this.mode === "search") {
      if (event.key === "Escape") {
        event.preventDefault();
        this.exitSearch();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        (event.shiftKey ? findPrevious : findNext)(this.editor);
        this.updateSearchCount();
      }
      return;
    }
    if (this.mode === "option") {
      if (event.key === "Escape") {
        event.preventDefault();
        this.exitOption();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        this.submitOption(input.value);
        return;
      }
      if (event.key === "Tab" && input.value.trim()) {
        event.preventDefault();
        this.completeOption(input);
      }
      return;
    }
    if (!this.nodes.palette.hidden) {
      const items = this.filteredActions();
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        this.paletteIndex =
          (this.paletteIndex + (event.key === "ArrowDown" ? 1 : items.length - 1)) %
          Math.max(1, items.length);
        this.renderPalette();
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (items[this.paletteIndex]) this.invokeAction(items[this.paletteIndex]);
      } else if (event.key === "Tab" && input.value.trim()) {
        const matches = editorCompletions(input.value);
        if (matches.length) {
          event.preventDefault();
          input.value = matches[0];
          this.renderPalette();
        }
      }
      return;
    }
    if (["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      if (this.historyIndex === this.commandHistory.length) this.historyDraft = input.value;
      this.historyIndex = Math.max(
        0,
        Math.min(this.commandHistory.length, this.historyIndex + (event.key === "ArrowUp" ? -1 : 1)),
      );
      input.value = this.commandHistory[this.historyIndex] ?? this.historyDraft;
    } else if (event.key === "Tab" && input.value.trim()) {
      const matches = editorCompletions(input.value);
      if (matches.length) {
        event.preventDefault();
        input.value = matches[0];
      }
    }
  }

  submitCommand(): void {
    const input = this.nodes["app-command"] as HTMLInputElement;
    if (this.mode === "search") {
      findNext(this.editor);
      this.updateSearchCount();
      return;
    }
    if (this.mode === "option") {
      this.submitOption(input.value);
      return;
    }
    const value = input.value;
    if (!this.nodes.palette.hidden) {
      // 分页器里以 : 开头就是直接下命令，否则 Enter 执行选中的那一条。
      const raw = value.trim();
      if (raw.startsWith(":")) {
        this.nodes.palette.hidden = true;
        input.value = "";
        void this.runCommand(raw).catch((error) => this.showToast(error.message, "error"));
        return;
      }
      const items = this.filteredActions();
      if (items[this.paletteIndex]) this.invokeAction(items[this.paletteIndex]);
      return;
    }
    if (!value.trim()) {
      this.focusEditor();
      return;
    }
    this.commandHistory.push(value);
    this.historyIndex = this.commandHistory.length;
    input.value = "";
    void this.runCommand(value).catch((error) => this.showToast(error.message, "error"));
  }

  completeOption(input: HTMLInputElement): void {
    const field = SET_FIELDS.find((candidate) => candidate.key === this.optionKey);
    const values = field?.values ?? [];
    const prefix = input.value.trim();
    const match = values.find((value) => value.startsWith(prefix));
    if (match) input.value = match;
  }

  getMarkdown(): string {
    return this.editor.state.doc.toString();
  }
  setTerminalTheme(theme: string): void {
    this.root.dataset.terminalTheme = (terminalThemeNames as string[]).includes(theme)
      ? theme
      : DEFAULT_TERMINAL_THEME;
  }
  setMode(mode: PromptMode, optionKey = ""): void {
    this.mode = mode;
    this.optionKey = optionKey;
    const input = this.nodes["app-command"] as HTMLInputElement;
    this.nodes["app-command-form"].dataset.mode = mode;
    if (mode === "search") {
      this.nodes["prompt-name"].textContent = "info-md";
      this.nodes["prompt-mark"].textContent = "/";
      input.placeholder = "输入即高亮 · Enter 下一个 · Shift+Enter 上一个 · Esc 退出";
    } else if (mode === "option") {
      this.nodes["prompt-name"].textContent = "info-md:set";
      this.nodes["prompt-mark"].textContent = `${optionKey} >`;
      input.placeholder = "Enter 应用 · 留空取消";
    } else {
      this.nodes["prompt-name"].textContent = "info-md";
      this.nodes["prompt-mark"].textContent = ":";
      input.placeholder = COMMAND_PLACEHOLDER;
    }
    if (mode !== "search") {
      this.nodes["search-count"].hidden = true;
    }
  }
  focusCommand(): void {
    this.nodes.palette.hidden = true;
    this.nodes.settings.hidden = true;
    this.setMode("command");
    const input = this.nodes["app-command"] as HTMLInputElement;
    input.focus();
    input.select();
  }
  focusEditor(): void {
    if (this.mode !== "command") this.setMode("command");
    this.root.querySelector<HTMLElement>(".app-shell")!.dataset.mobilePanel = "editor";
    this.root
      .querySelectorAll<HTMLElement>("[data-mobile-target]")
      .forEach((button) =>
        button.setAttribute("aria-selected", String(button.dataset.mobileTarget === "editor")),
      );
    this.editor.focus();
  }
  updateCursor(): void {
    if (!this.editor) return;
    const position = this.editor.state.selection.main.head;
    const line = this.editor.state.doc.lineAt(position);
    this.nodes["cursor-position"].textContent = `Ln ${line.number},Col ${position - line.from + 1}`;
  }

  // ---- 搜索 / 替换 ----------------------------------------------------------

  enterSearch(): void {
    this.nodes.palette.hidden = true;
    this.nodes.settings.hidden = true;
    this.searchOrigin = this.editor.state.selection.main.from;
    this.setMode("search");
    const input = this.nodes["app-command"] as HTMLInputElement;
    input.value = this.searchText;
    input.focus();
    input.select();
    this.applyQuery(this.searchText, false);
  }
  applyQuery(text: string, jump: boolean): void {
    this.searchText = text;
    this.editor.dispatch({
      effects: setSearchQuery.of(new SearchQuery({ search: text, caseSensitive: false })),
    });
    // 像 less 那样继续输入时从搜索起点重新定位，而不是从当前匹配往后叠。
    if (jump && text) {
      this.editor.dispatch({ selection: { anchor: this.searchOrigin } });
      findNext(this.editor);
    }
    this.updateSearchCount();
  }
  updateSearchCount(): void {
    const badge = this.nodes["search-count"];
    if (this.mode !== "search") {
      badge.hidden = true;
      return;
    }
    badge.hidden = false;
    const query = getSearchQuery(this.editor.state);
    if (!query.valid) {
      badge.textContent = "无匹配";
      return;
    }
    const head = this.editor.state.selection.main.from;
    let total = 0;
    let current = 0;
    eachMatch(query.getCursor(this.editor.state), (match) => {
      total += 1;
      if (match.from <= head) current = total;
    });
    badge.textContent = total ? `${total} 处 · 第 ${current || 1} 处` : "无匹配";
  }
  findStep(delta: number): boolean {
    if (this.mode !== "search" || !this.searchText) {
      this.enterSearch();
      return true;
    }
    (delta > 0 ? findNext : findPrevious)(this.editor);
    this.updateSearchCount();
    return true;
  }
  exitSearch(): void {
    this.editor.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "" })) });
    this.nodes["search-count"].hidden = true;
    this.nodes["search-count"].textContent = "";
    (this.nodes["app-command"] as HTMLInputElement).value = "";
    this.setMode("command");
    // 焦点刻意留在命令行：下一个 Esc 才由外层焦点链送回编辑器。
  }
  replaceMatches(text: string, all: boolean): void {
    if (!this.searchText) throw new Error("替换前先用 Ctrl/⌘+F 或 :find 设定查找内容");
    const query = new SearchQuery({ search: this.searchText, replace: text, caseSensitive: false });
    this.editor.dispatch({ effects: setSearchQuery.of(query) });
    const done = (all ? replaceAllMatches : replaceNext)(this.editor);
    this.editor.dispatch({
      effects: setSearchQuery.of(new SearchQuery({ search: this.searchText, caseSensitive: false })),
    });
    this.editor.focus();
    if (!done) {
      this.showToast(`没有匹配「${this.searchText}」的文本`, "warning");
      return;
    }
    this.showToast(all ? `已替换全部「${this.searchText}」` : `已替换「${this.searchText}」`);
  }

  // ---- :set 选项表 ---------------------------------------------------------

  readOptions(): InfoOptions {
    try {
      return resolveOptions(this.getMarkdown());
    } catch {
      return resolveOptions("");
    }
  }
  renderSettings(): void {
    const list = this.nodes["settings-list"];
    list.replaceChildren();
    let options: InfoOptions;
    try {
      options = resolveOptions(this.getMarkdown());
    } catch (error) {
      const note = document.createElement("p");
      note.className = "settings-note";
      note.textContent = error instanceof Error ? error.message : String(error);
      list.append(note);
      return;
    }
    for (const field of SET_FIELDS) {
      const button = document.createElement("button");
      button.type = "button";
      button.id = `set-option-${field.key}`;
      button.className = "set-option";
      const key = document.createElement("span");
      key.className = "set-key";
      key.textContent = field.key;
      const value = document.createElement("span");
      value.className = "set-value";
      value.textContent = field.read(options);
      if (field.swatches) {
        const theme = themeOptions.find((candidate) => candidate.id === options.theme) || themeOptions[0];
        const swatches = document.createElement("span");
        swatches.className = "set-swatches";
        swatches.setAttribute("aria-hidden", "true");
        swatches.append(
          ...theme.swatches.map((color) => {
            const chip = document.createElement("i");
            chip.style.backgroundColor = color;
            return chip;
          }),
        );
        value.append(swatches);
      }
      const note = document.createElement("span");
      note.className = "set-note";
      note.textContent = field.note;
      button.append(key, value, note);
      button.addEventListener("click", () => this.startOption(field.key));
      list.append(button);
    }
  }
  startOption(key: string): void {
    const field = SET_FIELDS.find((candidate) => candidate.key === key);
    if (!field && key !== LINE_OPTION) throw new Error(`set: ${key}: 未知设置项`);
    this.nodes.palette.hidden = true;
    this.nodes.settings.hidden = true;
    this.setMode("option", key);
    const input = this.nodes["app-command"] as HTMLInputElement;
    input.value = field ? field.read(this.readOptions()) : "";
    input.focus();
    input.select();
  }
  exitOption(): void {
    (this.nodes["app-command"] as HTMLInputElement).value = "";
    this.setMode("command");
    this.focusEditor();
  }
  submitOption(raw: string): void {
    const key = this.optionKey;
    const field = SET_FIELDS.find((candidate) => candidate.key === key);
    this.exitOption();
    const text = raw.trim();
    if (key === LINE_OPTION) {
      if (!text) return;
      const number = Number(text);
      if (!Number.isSafeInteger(number) || number < 1) {
        this.showToast("用法：:line NUMBER", "error");
        return;
      }
      this.jumpToLine(number);
      return;
    }
    if (!text || !field) return;
    try {
      const source = updateInfoFrontMatter(this.getMarkdown(), field.write(text));
      // 复用转换器的校验：取值非法就抛错，不会写进 front matter。
      const options = resolveOptions(source);
      if (source !== this.getMarkdown()) this.setMarkdown(source);
      this.showToast(`${key} = ${field.read(options)}`);
    } catch (error) {
      this.showToast(error instanceof Error ? error.message : String(error), "error");
    }
  }

  // ---- 分页器 --------------------------------------------------------------

  filteredActions() {
    const query = (this.nodes["app-command"] as HTMLInputElement).value.trim().toLowerCase();
    return this.paletteActions.filter((action) =>
      `${action.label} ${action.hint}`.toLowerCase().includes(query),
    );
  }
  openPalette(drafts: DraftRecord[] | null = null): void {
    this.paletteDrafts = drafts;
    this.nodes.palette.setAttribute("aria-label", drafts ? "本地草稿" : "编辑器命令");
    this.nodes.settings.hidden = true;
    this.nodes.palette.hidden = false;
    const input = this.nodes["app-command"] as HTMLInputElement;
    input.value = "";
    this.paletteIndex = 0;
    this.setMode("command");
    input.placeholder = drafts ? "按文件名筛选草稿" : "输入筛选命令，或以 : 直接下命令";
    this.renderPalette();
    input.focus();
  }
  closeDialogs(): void {
    this.nodes.palette.hidden = true;
    this.nodes.settings.hidden = true;
    (this.nodes["app-command"] as HTMLInputElement).value = "";
    this.setMode("command");
    this.focusEditor();
  }
  invokeAction(action: (typeof this.paletteActions)[number]): void {
    this.closeDialogs();
    void Promise.resolve(action.run()).catch((error) => this.showToast(String(error), "error"));
  }
  renderPalette(): void {
    const list = this.nodes["palette-list"];
    list.replaceChildren();
    const items = this.filteredActions();
    const rail = () => {
      const span = document.createElement("span");
      span.className = "completion-rail";
      span.textContent = "│";
      return span;
    };
    items.forEach((action, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.id = `palette-action-${index}`;
      button.className = `completion-item${index === this.paletteIndex ? " selected" : ""}`;
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", String(index === this.paletteIndex));
      button.tabIndex = -1;
      const label = document.createElement("span");
      label.className = "completion-label";
      label.textContent = action.label;
      const hint = document.createElement("span");
      hint.className = "completion-description";
      hint.textContent = action.hint;
      button.append(rail(), label, hint, rail());
      button.addEventListener("click", () => this.invokeAction(action));
      list.append(button);
    });
    if (!items.length) list.textContent = "没有匹配命令";
    const selected = list.children[this.paletteIndex] as HTMLElement | undefined;
    if (selected) {
      this.nodes["app-command"].setAttribute("aria-activedescendant", selected.id);
      selected.scrollIntoView({ block: "nearest" });
    } else this.nodes["app-command"].removeAttribute("aria-activedescendant");
  }
  quit(): void {
    if (this.options.onExit) this.options.onExit();
    else this.showToast("独立模式下可关闭页面；未保存文件请先 :w 保存");
  }
  async runCommand(command: string): Promise<void> {
    await executeEditorCommand(command, {
      open: () => this.openFile(),
      save: () => this.saveFile(),
      copy: () => this.copyStorage(),
      export: async (format = "html") => {
        if (format === "html") await this.downloadHtml();
        else if (format === "md") {
          downloadText(
            this.getMarkdown(),
            escapeFilename(this.filename, ".md"),
            "text/markdown;charset=utf-8",
          );
          this.showToast("Markdown 已下载");
        } else throw new Error("用法：:export md|html");
      },
      writeFile: () => this.writeFile(),
      draft: (action, id) => this.draftCommand(action, id),
      help: () => this.openPalette(),
      edit: () => this.focusEditor(),
      find: () => this.enterSearch(),
      line: (value) => {
        const n = Number(value);
        if (!Number.isSafeInteger(n) || n < 1) throw new Error("用法：:line NUMBER");
        this.jumpToLine(n);
      },
      compile: () => this.compile(),
      preview: () => this.showResultTab("preview"),
      source: () => this.showResultTab("source"),
      settings: (key, value) => {
        if (!key) {
          this.toggleSettings(true);
          return;
        }
        this.startOption(key);
        if (value !== undefined) this.submitOption(value);
      },
      quit: () => this.quit(),
      replace: (text) => this.replaceMatches(text, false),
      replaceAll: (text) => this.replaceMatches(text, true),
    });
  }
  isDirty(): boolean {
    return this.getMarkdown() !== this.savedSource;
  }

  setMarkdown(source: string, options: { saved?: boolean; filename?: string } = {}): void {
    this.editor.dispatch({ changes: { from: 0, to: this.editor.state.doc.length, insert: source } });
    if (options.filename) this.filename = options.filename;
    if (options.saved) this.savedSource = source;
    this.renderSettings();
    this.updateDirtyState();
    this.scheduleCompile(0);
  }

  updateDirtyState(): void {
    const dirty = this.isDirty();
    if ((this.nodes["save-state"].dataset.state === "dirty") !== dirty) this.options.onDirtyChange?.(dirty);
    this.nodes.filename.textContent = this.filename;
    this.nodes["save-state"].textContent = dirty ? "[+]" : this.draftId ? "" : "[新]";
    this.nodes["save-state"].dataset.state = dirty ? "dirty" : "clean";
  }

  scheduleCompile(delay = 420): void {
    window.clearTimeout(this.compileTimer);
    this.compileVersion += 1;
    this.compileTimer = window.setTimeout(() => void this.compile(), delay);
    this.nodes["result-meta"].dataset.state = "pending";
    this.nodes["result-meta"].textContent = "待编译";
  }

  async compile(): Promise<CompileResult | null> {
    const version = ++this.compileVersion;
    window.clearTimeout(this.compileTimer);
    // 编译进度只写 #result-meta：消息槽是共用的，写进去会顶掉用户刚拿到的回执。
    this.nodes["result-meta"].dataset.state = "pending";
    this.nodes["result-meta"].textContent = "编译中";
    try {
      const result = await compileMarkdown(this.getMarkdown(), { renderMermaid: renderMermaidBrowser });
      if (version !== this.compileVersion || this.destroyed) return null;
      this.result = result;
      (this.nodes.preview as HTMLIFrameElement).srcdoc = result.previewHtml;
      (this.nodes.source as HTMLTextAreaElement).value = result.storageHtml;
      this.renderDiagnostics(result);
      this.nodes["result-meta"].dataset.state = result.ok
        ? result.diagnostics.length
          ? "warning"
          : "ok"
        : "error";
      this.nodes["result-meta"].textContent =
        `${result.stats.mermaidCount} 图 · ${formatBytes(result.stats.totalBytes)}`;
      if (!result.ok) this.showToast("Mermaid 渲染失败，已阻止复制和导出", "error");
      return result;
    } catch (error) {
      if (version !== this.compileVersion || this.destroyed) return null;
      this.result = null;
      const message = error instanceof Error ? error.message : String(error);
      this.nodes.diagnostics.hidden = false;
      this.nodes.diagnostics.textContent = message;
      this.nodes["result-meta"].dataset.state = "error";
      this.nodes["result-meta"].textContent = "编译失败";
      this.showToast(message, "error");
      return null;
    }
  }

  renderDiagnostics(result: CompileResult): void {
    const panel = this.nodes.diagnostics;
    panel.replaceChildren();
    panel.hidden = result.diagnostics.length === 0;
    for (const diagnostic of result.diagnostics) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `diagnostic ${diagnostic.severity}`;
      const range = diagnostic.lineStart ? `第 ${diagnostic.lineStart}-${diagnostic.lineEnd} 行 · ` : "";
      button.textContent = `${range}${diagnostic.message}`;
      if (diagnostic.lineStart)
        button.addEventListener("click", () => this.jumpToLine(diagnostic.lineStart!));
      panel.append(button);
    }
  }

  jumpToLine(lineNumber: number): void {
    const line = this.editor.state.doc.line(Math.max(1, Math.min(lineNumber, this.editor.state.doc.lines)));
    this.editor.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
    this.focusEditor();
  }

  toggleSettings(open: boolean): void {
    this.nodes.palette.hidden = true;
    this.nodes.settings.hidden = !open;
    if (!open) {
      this.focusEditor();
      return;
    }
    this.renderSettings();
    this.setMode("command");
    (this.root.querySelector<HTMLElement>("#set-option-theme") ?? this.nodes["close-settings"]).focus();
  }

  showResultTab(tab: "preview" | "source"): void {
    this.root.querySelector<HTMLElement>(".app-shell")!.dataset.mobilePanel = "result";
    this.root.querySelectorAll<HTMLElement>("[data-mobile-target]").forEach((button) => {
      button.setAttribute("aria-selected", String(button.dataset.mobileTarget === "result"));
    });
    const source = this.nodes.source;
    const preview = this.nodes.preview;
    source.hidden = tab !== "source";
    preview.hidden = tab === "source";
    this.nodes["preview-tab"].setAttribute("aria-selected", String(tab === "preview"));
    this.nodes["source-tab"].setAttribute("aria-selected", String(tab === "source"));
    if (tab === "source") source.focus();
    else (preview as HTMLIFrameElement).contentWindow?.focus();
  }

  async ensureCompiled(): Promise<CompileResult | null> {
    return this.result?.ok ? this.result : this.compile();
  }

  async copyStorage(): Promise<void> {
    const result = await this.ensureCompiled();
    if (!result?.ok) return;
    const method = await copyText(result.storageHtml);
    if (method === "manual") {
      this.showResultTab("source");
      (this.nodes.source as HTMLTextAreaElement).focus();
      (this.nodes.source as HTMLTextAreaElement).select();
      this.showToast("浏览器未允许自动复制，源码已全选，请手动复制", "error");
      return;
    }
    const warning = result.diagnostics.some((item) => item.code === "LARGE_OUTPUT") ? " · 体积较大" : "";
    this.showToast(
      `已复制 ${formatBytes(result.stats.totalBytes)} · ${result.stats.mermaidCount} 张 Mermaid PNG${warning}`,
    );
  }

  async downloadHtml(): Promise<void> {
    const result = await this.ensureCompiled();
    if (!result?.ok) return;
    downloadText(result.storageHtml, escapeFilename(this.filename, ".html"), "text/html;charset=utf-8");
    this.showToast("HTML 已下载");
  }

  async openFile(): Promise<void> {
    if (this.isDirty() && !window.confirm("当前 Markdown 有未保存修改。仍要打开另一个文件并替换缓冲区吗？"))
      return;
    const picker = (
      window as unknown as {
        showOpenFilePicker?: (options: {
          multiple?: boolean;
          types?: { description?: string; accept: Record<string, string[]> }[];
        }) => Promise<FileHandle[]>;
      }
    ).showOpenFilePicker;
    if (picker && window.isSecureContext) {
      try {
        const [handle] = await picker({
          multiple: false,
          types: [{ description: "Markdown", accept: { "text/markdown": [".md", ".markdown"] } }],
        });
        const file = await handle.getFile();
        const source = await file.text();
        this.detachDraft();
        this.fileHandle = handle;
        this.setMarkdown(source, { saved: true, filename: file.name });
        this.focusEditor();
        this.showToast(`已打开 ${file.name}`);
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
      }
    }
    (this.nodes["file-input"] as HTMLInputElement).click();
  }

  async readFallbackFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    this.detachDraft();
    this.fileHandle = null;
    this.setMarkdown(await file.text(), { saved: true, filename: file.name });
    this.focusEditor();
    input.value = "";
    this.showToast(`已打开 ${file.name}`);
  }

  detachDraft(): void {
    this.bufferEpoch++;
    this.draftId = undefined;
    this.draftRevision = 0;
  }
  async restoreDraft(filename?: string): Promise<void> {
    const epoch = this.bufferEpoch,
      source = this.getMarkdown();
    try {
      const records = await this.drafts.list();
      if (this.destroyed || this.bufferEpoch !== epoch || this.getMarkdown() !== source) return;
      const matches = filename
        ? records.filter((record) => record.filename === filename)
        : records.slice(0, 1);
      if (matches.length > 1) {
        this.showDraftList(matches);
        return;
      }
      if (matches[0]) this.loadDraft(matches[0]);
    } catch {
      this.showToast("无法读取本地草稿；仍可编辑和导出", "error");
    }
  }
  loadDraft(record: DraftRecord): void {
    this.bufferEpoch++;
    this.draftId = record.id;
    this.draftRevision = record.revision;
    this.fileHandle = null;
    this.setMarkdown(record.markdown, { saved: true, filename: record.filename });
  }
  async openNamedDraft(filename: string): Promise<void> {
    if (this.isDirty() && !confirm("当前草稿有未保存修改，仍要切换吗？")) return;
    const epoch = this.bufferEpoch,
      source = this.getMarkdown();
    try {
      const records = (await this.drafts.list()).filter((record) => record.filename === filename);
      if (this.destroyed || epoch !== this.bufferEpoch || this.getMarkdown() !== source) return;
      if (records.length > 1) {
        this.showDraftList(records);
        return;
      }
      if (records[0]) this.loadDraft(records[0]);
      else {
        this.detachDraft();
        this.fileHandle = null;
        this.setMarkdown("", { saved: true, filename });
      }
    } catch {
      this.showToast("无法读取本地草稿", "error");
    }
  }
  showDraftList(records: DraftRecord[]): void {
    this.openPalette(records);
    if (!records.length) this.nodes["palette-list"].textContent = "没有已保存的草稿";
  }
  async draftCommand(action = "list", id?: string): Promise<void> {
    if (action === "list" && !id) {
      this.showDraftList(await this.drafts.list());
      return;
    }
    if (!id || !["open", "rm"].includes(action))
      throw new Error("用法：:draft list | :draft open ID | :draft rm ID");
    const record = await this.drafts.get(id);
    if (!record) throw new Error("draft: " + id + ": 草稿不存在");
    if (action === "open") {
      if (this.isDirty() && !confirm("当前草稿有未保存修改，仍要切换吗？")) return;
      this.loadDraft(record);
      this.focusEditor();
      return;
    }
    const revision = this.draftId === id ? this.draftRevision : record.revision;
    const conflict = "草稿已被修改或删除，请用 :draft list 查看最新版本";
    if (revision !== record.revision) throw new Error(conflict);
    if (!confirm("删除草稿 " + record.filename + "？")) return;
    if (!(await this.drafts.remove(id, revision))) throw new Error(conflict);
    if (this.draftId === id) {
      this.detachDraft();
      this.updateDirtyState();
    }
    this.showToast("草稿已删除");
  }
  async saveFile(): Promise<void> {
    const markdown = this.getMarkdown(),
      epoch = this.bufferEpoch;
    const save = async () => {
      if (epoch !== this.bufferEpoch) return;
      try {
        const result = await this.drafts.save(
          { id: this.draftId, filename: this.filename, markdown },
          this.draftRevision,
        );
        if (epoch !== this.bufferEpoch) return;
        this.draftId = result.record.id;
        this.draftRevision = result.record.revision;
        this.filename = result.record.filename;
        this.savedSource = markdown;
        this.updateDirtyState();
        this.showToast(result.conflict ? "检测到其他页面的修改，已保存为冲突副本" : "草稿已保存");
      } catch {
        this.showToast("草稿保存失败；内容仍在编辑器中，可用 :export md 导出", "error");
      }
    };
    this.saveQueue = this.saveQueue.then(save, save);
    await this.saveQueue;
  }
  async writeFile(): Promise<void> {
    if (!this.fileHandle) throw new Error("write-file: 未通过文件选择器打开可写文件；可用 :export md 下载");
    const source = this.getMarkdown();
    const writable = await this.fileHandle.createWritable();
    await writable.write(source);
    await writable.close();
    this.showToast("已写回 " + this.filename);
  }

  showToast(message: string, tone: MessageTone = "info"): void {
    window.clearTimeout(this.messageTimer);
    const toast = this.nodes.toast;
    toast.textContent = message;
    toast.dataset.tone = tone;
    toast.hidden = !message;
    // 文本留着不清：测试与读屏都靠 textContent，隐藏只切 hidden。
    if (message)
      this.messageTimer = window.setTimeout(() => {
        toast.hidden = true;
      }, 2800);
  }

  getStorageHtml(): string {
    return this.result?.storageHtml || "";
  }

  destroy(): void {
    this.drafts.close();
    this.disco.destroy();
    this.destroyed = true;
    window.clearTimeout(this.compileTimer);
    window.clearTimeout(this.messageTimer);
    window.removeEventListener("beforeunload", this.beforeUnload);
    window.removeEventListener("keydown", this.captureShortcut, true);
    window.removeEventListener("keydown", this.keyDown);
    this.webMcpLifecycle?.abort();
    this.editor.destroy();
    this.root.replaceChildren();
  }
}

let activeInstance: InfoMarkdownEditor | null = null;

function registerWebMcp(instance: InfoMarkdownEditor): void {
  const context = document.modelContext;
  if (!context?.registerTool) return;
  const lifecycle = new AbortController();
  instance.webMcpLifecycle = lifecycle;
  const registration = context.registerTool(
    {
      name: "compile_info_markdown",
      title: "编译 INFO Markdown",
      description:
        "把给定 Markdown 放入可见编辑器，并编译为可直接粘贴到 INFO 源码编辑器的 HTML；Mermaid 会内联为 PNG。",
      inputSchema: {
        type: "object",
        properties: {
          markdown: { type: "string", description: "要编译的完整 Markdown 源文档" },
          filename: { type: "string", description: "可选的 Markdown 文件名" },
        },
        required: ["markdown"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, untrustedContentHint: true },
      async execute(input) {
        if (
          !input ||
          typeof input !== "object" ||
          typeof (input as { markdown?: unknown }).markdown !== "string"
        ) {
          throw new TypeError("markdown 必须是字符串");
        }
        if (activeInstance !== instance || instance.destroyed) throw new Error("编辑器实例已销毁");
        const value = input as { markdown: string; filename?: unknown };
        if (value.filename !== undefined && typeof value.filename !== "string")
          throw new TypeError("filename 必须是字符串");
        instance.setMarkdown(value.markdown, { filename: value.filename as string | undefined });
        const result = await instance.compile();
        if (!result?.ok) {
          const message = result?.diagnostics.map((item) => item.message).join("\n") || "编译失败";
          throw new Error(message);
        }
        return { storageHtml: result.storageHtml, stats: result.stats, diagnostics: result.diagnostics };
      },
    },
    { signal: lifecycle.signal },
  );
  void Promise.resolve(registration).catch(() => lifecycle.abort());
}

const api = {
  mount(root: HTMLElement, options?: MountOptions) {
    activeInstance?.destroy();
    activeInstance = new InfoMarkdownEditor(root, options);
    registerWebMcp(activeInstance);
    return activeInstance;
  },
  setMarkdown(source: string, options?: { saved?: boolean; filename?: string }) {
    activeInstance?.setMarkdown(source, options);
  },
  compile() {
    return activeInstance?.compile() ?? Promise.resolve(null);
  },
  getStorageHtml() {
    return activeInstance?.getStorageHtml() || "";
  },
  destroy() {
    activeInstance?.destroy();
    activeInstance = null;
  },
};

declare global {
  interface Window {
    InfoMdApp: typeof api;
  }
  interface Document {
    readonly modelContext?: ModelContext;
  }
}
window.InfoMdApp = api;
const mountPoint = document.getElementById("info-md-app");
if (mountPoint) api.mount(mountPoint);
