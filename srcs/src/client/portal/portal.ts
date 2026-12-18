import { bootCopy } from "../../shared/reader/boot-copy";
import { terminalLogin } from "../../shared/terminal/portal-commands";
import { suppressNativeControlTitles } from "../figures/layout/native-control-descriptions";
import { lsGet, lsSet, ssGet, ssSet } from "../util";
import { CommandAssist, completionToken } from "./terminal/command-assist";
import { hasSelectionRange } from "../util";
import { terminalTable, TERMINAL_CELL_GAP, type TerminalRow } from "../../shared/terminal/terminal-table";
import { layoutTree, type TreeNode } from "../../shared/terminal/terminal-tree";
import { portalCatalogRows } from "../../shared/terminal/portal-catalog";
import { PUBLIC_CONFIG } from "../../shared/public-config";
const terminalConfig = PUBLIC_CONFIG.terminal;
const mathConfig = PUBLIC_CONFIG.math;
import { PORTAL_BRAND_ART } from "../../portal-brand";
import { portalProfile } from "../../../scripts/portal/portal-profile.mjs";
import { createInfoMdApplication } from "./portal-info-md";
import {
  TERMINAL_THEMES,
  TERMINAL_STORAGE_KEY,
  persistentTheme,
  type TerminalTheme,
} from "../../shared/terminal/terminal-themes";
import { installDiscoEffects } from "../../shared/terminal/disco-effects";
import { parseOpenArguments, type OpenMode } from "./portal-open";
import { SHORTCUTS, matches } from "../reader/shortcuts";
import { installTerminalInputCapture } from "./terminal/terminal-input";
import { createLazyToyManager } from "./toys/portal-lazy-toys";
import { decodePortalSource, prefetchPortalOptional, portalOptionalReady } from "./portal-optional-runtime";
import { decodeTreeProjection, outlineFor, outlineToTree, type TreeProjection } from "./portal-tree";
import {
  MATH_CONSTANT_NAMES,
  MATH_FUNCTION_NAMES,
  compileMath,
  differentiateMath,
  evaluateMath,
  formatMath,
  integrateMath,
} from "./portal-math";
import {
  ambiguousShortcuts,
  childDirectories,
  mountNames,
  PORTAL_DOC_ROOT,
  PORTAL_HOME,
  SCENE_DIRECTORY,
  isSafePortalUrl,
  mountPath,
  normalizeVirtualPath,
  recoverVirtualCwd,
  resolveVirtualDirectory,
  resolveVirtualFile,
  scenePathName,
  shadowedDirectories,
} from "./portal-filesystem";
import { sceneStore } from "./toys/portal-scene-store";
import { SHELL_LIMITS, ShellSyntaxError, boundedHistory, tokenizeCommand } from "./portal-shell";
import {
  SITE_COMMANDS,
  PORTAL_COMMAND_BY_NAME,
  PORTAL_COMMAND_GROUPS,
  PORTAL_COMMAND_NAMES,
  PORTAL_COMMANDS,
  PORTAL_LOCALES,
  PORTAL_THEME_NAMES,
  type LocalizedText,
  type PortalCommandSpec,
  type PortalProgram,
  type BuiltinCommandName,
  type PortalCommandName,
  type PortalLocale,
} from "./portal-command-registry";
import type {
  PortalDocument,
  PortalManifest as Manifest,
  PortalSystem,
} from "../../shared/terminal/portal-types";
import {
  longestCommonPrefix,
  portalCompletionCandidates,
  type PortalCompletion as Completion,
} from "./portal-completions";
import {
  nearestChoices,
  resolveSimulaVerb,
  simulaHelpLines,
  suggestedChoices,
  TOY_IDS,
  SIMULA_COMMAND_NAMES,
} from "./toys/portal-toy-registry";

type Locale = PortalLocale;
type Theme = TerminalTheme;
type Localized = LocalizedText;
type Bookmark = { path: string; title: string; url: string };
type SessionState = {
  locale: Locale;
  theme: Theme;
  fontSize: number;
  notes: string[];
  bookmarks: Bookmark[];
};
const TERMINAL_FONT_MIN = 10;
const TERMINAL_FONT_MAX = 24;
const TERMINAL_FONT_DEFAULT = 14;

suppressNativeControlTitles(document);

const terminal = document.getElementById("terminal") as HTMLElement;
const scroll = document.getElementById("terminal-scroll") as HTMLElement;
const output = document.getElementById("terminal-output") as HTMLElement;
const form = document.getElementById("terminal-form") as HTMLFormElement;
const input = document.getElementById("terminal-input") as HTMLInputElement;
const paint = document.getElementById("terminal-input-paint") as HTMLElement;
const cwdNode = document.getElementById("terminal-cwd") as HTMLElement;
const langNode = document.getElementById("terminal-lang");
const completionPager = document.getElementById("terminal-completions") as HTMLElement;
const completionGrid = document.getElementById("completion-grid") as HTMLElement;
const completionRuleTop = document.getElementById("completion-rule-top") as HTMLElement;
const completionRuleBottom = document.getElementById("completion-rule-bottom") as HTMLElement;
// PRE and PROD serve the same artifact at sibling publication roots.
const portalDirectory = new URL(location.href);
const portalFilename = portalDirectory.pathname.split("/").at(-1) ?? "";
const hasPortalFilename = /\.html$/iu.test(portalFilename);
const portalEntry = hasPortalFilename ? portalFilename : "index.html";
if (hasPortalFilename) portalDirectory.pathname = portalDirectory.pathname.slice(0, -portalFilename.length);
else if (!portalDirectory.pathname.endsWith("/")) portalDirectory.pathname += "/";
const isPre = portalDirectory.pathname.endsWith("/pre/");
const productionPortal = isPre ? new URL("../", portalDirectory) : portalDirectory;
const portalEnvironment =
  document.documentElement.dataset.portalPreview || portalDirectory.protocol === "file:"
    ? "local"
    : isPre
      ? "pre"
      : "prod";
const environmentNode = document.getElementById("terminal-environment");
if (environmentNode) {
  environmentNode.textContent = portalEnvironment.toUpperCase();
  environmentNode.dataset.environment = portalEnvironment;
}
/* 横线本身只写一份（在 JSX 里），JS 只负责在这条线上插指示位。 */
const completionRules = {
  top: completionRuleTop.textContent ?? "",
  bottom: completionRuleBottom.textContent ?? "",
};
/* `candidateCount` 是**可见行数**（框开多高），不是候选上限 —— 候选一律全量可达。 */
document.documentElement.style.setProperty("--completion-rows", String(terminalConfig.candidateCount));
const manifestNode = document.getElementById("portal-manifest");
const isSafeDocumentId = (value: string): boolean =>
  Boolean(value) &&
  !value.startsWith("/") &&
  !value.includes("\\") &&
  value.split("/").every((part) => Boolean(part) && part !== "." && part !== "..");
/* 终端运行时保留 Git 版本，门户页面版本取自当前 HTML。 */
let manifest: Manifest = { schema: 1, version: "", systems: [] };
let manifestError = "";
try {
  const candidate = JSON.parse(manifestNode?.textContent ?? "{}") as Partial<Manifest>;
  if (candidate.schema !== 1 || typeof candidate.version !== "string" || !Array.isArray(candidate.systems))
    throw new Error("invalid schema");
  if (candidate.systems.length > 64) throw new Error("too many systems");
  if (candidate.intro !== undefined) {
    const intro = candidate.intro;
    if (
      !intro ||
      typeof intro.id !== "string" ||
      !isSafeDocumentId(intro.id) ||
      typeof intro.title !== "string" ||
      intro.title.length > 500 ||
      typeof intro.url !== "string" ||
      !isSafePortalUrl(intro.url, location.href)
    )
      throw new Error("invalid standalone intro");
  }
  const collections = new Set<string>();
  for (const system of candidate.systems) {
    if (
      !system ||
      typeof system.collection !== "string" ||
      typeof system.title !== "string" ||
      !Array.isArray(system.documents) ||
      typeof system.entryId !== "string" ||
      typeof system.entryUrl !== "string" ||
      !isSafePortalUrl(system.entryUrl, location.href)
    )
      throw new Error("invalid system record");
    /* 集合 id 就是 src 下的相对路径，可以带 `/`（`team/main`），所以它按文档 id 的
       形状校验而不是按单段名字；短名（末段）由 mountNames 推导，不再单独声明。 */
    if (!isSafeDocumentId(system.collection) || collections.has(system.collection))
      throw new Error("unsafe or duplicate collection");
    collections.add(system.collection);
    if (
      system.documents.length > 10_000 ||
      system.documents.some(
        (doc) =>
          !doc ||
          typeof doc.id !== "string" ||
          !isSafeDocumentId(doc.id) ||
          typeof doc.title !== "string" ||
          doc.title.length > 500 ||
          typeof doc.url !== "string" ||
          !isSafePortalUrl(doc.url, location.href),
      )
    )
      throw new Error("invalid document record");
    if (!system.documents.some((doc) => doc.id === system.entryId))
      throw new Error("entry document is missing");
  }
  /* 目录树是事实，快捷方式只是入口：推导出来的短名与真实目录重名时 `cd <名字>` 解析
     到目录 —— 解析顺序本身是确定的（目录先于快捷方式），只是那个快捷方式从此走不通。
     和一堆集合抢同一个短名一样是取名问题，报出来即可，不该让整个门户打不开。 */
  const shadowed = shadowedDirectories(candidate.systems as PortalSystem[]);
  if (shadowed.length)
    console.warn(`[portal] shortcut shadows a directory: ${shadowed.join(", ")}; \`cd <名字>\` 解析为目录`);
  manifest = candidate as Manifest;
} catch (error) {
  manifestError = error instanceof Error ? error.message : "invalid manifest";
}
const systems = manifest.systems;
const intro = manifest.intro;
if (intro && !portalProfile.catalog && (location.hash || new URLSearchParams(location.search).has("find"))) {
  const reader = new URL(intro.url, location.href);
  reader.search = location.search;
  reader.hash = location.hash;
  location.replace(reader);
}
const storageKey = portalProfile.storageKey || TERMINAL_STORAGE_KEY;
const localeValues: readonly Locale[] = PORTAL_LOCALES;
const themeValues = PORTAL_THEME_NAMES;
const runtimeVersion = manifest.version;
const portalVersionSlot = document.getElementById("portal-version");
const brandArt = portalProfile.art || PORTAL_BRAND_ART;
const DOC_ROOT = portalProfile.catalog ? PORTAL_DOC_ROOT : "";
const infoMd = portalProfile.editor
  ? createInfoMdApplication(terminal, (filename) => {
      appendLine(`info-md: ${filename}`, "term-line term-dim");
      scrollToPrompt();
      input.focus({ preventScroll: true });
    })
  : null;

const text = (zh: string, en: string, jp: string): Localized => ({ zh, en, jp });
const commandSpecs = PORTAL_COMMAND_BY_NAME;
const commandNames = PORTAL_COMMAND_NAMES;
const commandList: readonly PortalCommandSpec[] = PORTAL_COMMANDS;
function isPortalCommand(value: string): value is PortalCommandName {
  return commandNames.includes(value as PortalCommandName);
}
/* 这台机器上真的没实现的写命令：回一句「只读挂载」比「command not found」更接近
   它的真相。可写范围本身由路径决定（见 filesystem 的 scenePathName），不是这张名单。 */
const reservedCommands = new Set(["touch", "mkdir", "rmdir", "chmod", "chown", "ln"]);
const aliases = new Map<string, PortalSystem>();
const aliasConflicts = ambiguousShortcuts(systems);
for (const system of systems)
  for (const name of mountNames(system)) {
    if (!aliasConflicts.has(name.toLowerCase())) aliases.set(name.toLowerCase(), system);
  }

function isLocale(value: unknown): value is Locale {
  return localeValues.includes(value as Locale);
}
function isTheme(value: unknown): value is Theme {
  return themeValues.includes(value as Theme);
}
function loadState(): SessionState {
  const fallback: SessionState = {
    locale: isLocale(portalProfile.defaultLocale) ? portalProfile.defaultLocale : "zh",
    theme: themeValues[0],
    fontSize: TERMINAL_FONT_DEFAULT,
    notes: [],
    bookmarks: [],
  };
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Partial<SessionState>;
    const notes = Array.isArray(value.notes)
      ? value.notes
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.slice(0, SHELL_LIMITS.noteLength))
          .slice(0, SHELL_LIMITS.noteCount)
      : [];
    const knownDocuments = new Map(
      allKnownDocuments().map(({ doc, path }) => [doc.url, { path, title: doc.title, url: doc.url }]),
    );
    const bookmarks = Array.isArray(value.bookmarks)
      ? value.bookmarks.flatMap((item) => {
          if (!item || typeof item !== "object" || typeof item.url !== "string") return [];
          const trusted = knownDocuments.get(item.url);
          return trusted ? [trusted] : [];
        })
      : [];
    const fontSize = value.fontSize;
    return {
      locale: isLocale(value.locale) ? value.locale : fallback.locale,
      theme: isTheme(value.theme) && persistentTheme(value.theme) ? value.theme : fallback.theme,
      fontSize:
        typeof fontSize === "number" &&
        Number.isInteger(fontSize) &&
        fontSize >= TERMINAL_FONT_MIN &&
        fontSize <= TERMINAL_FONT_MAX
          ? fontSize
          : fallback.fontSize,
      notes,
      bookmarks: [...new Map(bookmarks.map((item) => [item.url, item])).values()].slice(
        0,
        allKnownDocuments().length,
      ),
    };
  } catch {
    return fallback;
  }
}

let state = loadState();
// Keep the saved theme intact even if font or language changes during the effect.
let discoTimer: number | undefined;
let discoExit: HTMLButtonElement | undefined;
const activeTheme = () => (discoTimer === undefined ? state.theme : "disco");
let locale = state.locale;
let cwd = DOC_ROOT;
let previousCwd = DOC_ROOT;
let history: string[] = [];
let historyIndex = 0;
let draft = "";
let foreground: PortalProgram | undefined;
let finishLogin: (() => void) | undefined;
let contactSession: AbortController | undefined;
function stopContact() {
  finishLogin?.();
  contactSession?.abort();
  contactSession = undefined;
}
let shellHistory: string[] = [];
function setForeground(program?: PortalProgram) {
  if (program) {
    shellHistory = history;
    history = [];
  } else history = shellHistory;
  foreground = program;
  historyIndex = history.length;
  draft = "";
  const prompt = form.querySelector<HTMLElement>(".prompt-user");
  const mark = form.querySelector<HTMLElement>(".prompt-mark");
  const colon = form.querySelector<HTMLElement>(".prompt-colon");
  if (prompt) prompt.textContent = program?.name ?? portalProfile.prompt;
  if (mark) mark.textContent = program ? ">" : "$";
  if (colon) colon.hidden = Boolean(program);
  cwdNode.hidden = Boolean(program) || !portalProfile.catalog;
}
function currentCommands(): readonly string[] {
  return foreground ? Object.keys(foreground.verbs) : commandNames;
}

let suggestion = "";
let completions: Completion[] = [];
let completionIndex = 0;
let predictionSuppressed = false;

function tr(value: Localized): string {
  return value[locale];
}
function say(zh: string, en: string, jp: string): string {
  return tr({ zh, en, jp });
}
function saveState(): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    /* private storage may be unavailable */
  }
  updateChrome();
}
function updateChrome(): void {
  document.documentElement.lang = locale === "zh" ? "zh-CN" : locale === "jp" ? "ja" : "en";
  terminal.dataset.terminalTheme = activeTheme();
  if (discoExit) {
    discoExit.hidden = discoTimer === undefined;
    discoExit.textContent = say("退出 Disco", "Stop Disco", "Disco を終了");
  }
  terminal.style.setProperty("--term-font-size", `${state.fontSize}px`);
  if (langNode) langNode.textContent = locale.toUpperCase();
  const activity = document.getElementById("terminal-activity");
  if (activity)
    activity.textContent = infoMd?.isActive()
      ? "info-md"
      : finishLogin
        ? "satbus0"
        : (foreground?.name ?? toys?.activity ?? "shell");
  const theme = document.getElementById("terminal-theme");
  if (theme) theme.textContent = activeTheme();
  const channel = terminal.querySelector<HTMLElement>(".header-channel");
  if (channel && !infoMd?.isActive()) {
    const location = portalProfile.catalog ? cwd : portalProfile.channel;
    channel.textContent = location;
    channel.setAttribute("aria-description", location);
  }
  input.setAttribute("aria-label", say("终端命令输入", "Terminal command input", "端末コマンド入力"));
  completionGrid.setAttribute("aria-label", say("补全候选", "Completion candidates", "補完候補"));
}

function appendLine(value = "", className = "term-line"): HTMLElement {
  const line = document.createElement("div");
  line.className = className;
  line.textContent = value;
  appendOutput(line);
  return line;
}
function appendBlank(): void {
  appendLine("", "term-blank");
}
function appendPre(value: string, className: string): HTMLElement {
  const node = document.createElement("pre");
  node.className = className;
  node.textContent = value;
  appendOutput(node);
  return node;
}
function appendOutput(node: Node): void {
  output.append(node);
  while (output.childElementCount > SHELL_LIMITS.outputNodes) {
    const retired = output.firstElementChild;
    if (retired) toys?.retireNode(retired);
    retired?.remove();
  }
}
function appendPlotGrid(grid: string[][], from: number, to: number, yMin: number, yMax: number): void {
  const width = grid[0]?.length ?? 0;
  const xMid = (from + to) / 2;
  const yMid = (yMin + yMax) / 2;
  const coordinate = (x: number, y: number) => `(${formatMath(x, 6)}, ${formatMath(y, 6)})`;
  const figure = document.createElement("figure");
  figure.className = "term-plot-figure";
  figure.style.setProperty("--plot-columns", String(width));
  figure.setAttribute(
    "aria-label",
    `x from ${formatMath(from)} to ${formatMath(to)}, y from ${formatMath(yMin)} to ${formatMath(yMax)}`,
  );
  const scale = (left: string, center: string, right: string, className: string) => {
    const row = document.createElement("div");
    row.className = `term-plot-scale ${className}`;
    row.append(span(left), span(center), span(right));
    return row;
  };
  figure.append(
    scale(coordinate(from, yMax), coordinate(xMid, yMax), coordinate(to, yMax), "term-plot-scale-top"),
  );
  const body = document.createElement("div");
  body.className = "term-plot-body";
  body.append(span(coordinate(from, yMid), "term-plot-side"));
  const canvas = document.createElement("div");
  canvas.className = "term-plot";
  for (const cells of grid) {
    const row = document.createElement("div");
    row.className = "term-plot-row";
    let activeClass = "";
    let buffer = "";
    const flush = () => {
      if (!buffer) return;
      row.append(span(buffer, activeClass));
      buffer = "";
    };
    for (const cell of cells) {
      const className =
        cell === "•"
          ? "term-plot-curve"
          : cell === "┼"
            ? "term-plot-origin"
            : cell === "─" || cell === "│"
              ? "term-plot-axis"
              : "";
      if (className !== activeClass) {
        flush();
        activeClass = className;
      }
      buffer += cell;
    }
    flush();
    canvas.append(row);
  }
  body.append(canvas, span(coordinate(to, yMid), "term-plot-side term-plot-side-right"));
  figure.append(body);
  figure.append(
    scale(coordinate(from, yMin), coordinate(xMid, yMin), coordinate(to, yMin), "term-plot-scale-bottom"),
  );
  appendOutput(figure);
}
function addParts(parts: Array<string | Node>, className = "term-line"): HTMLElement {
  const line = document.createElement("div");
  line.className = className;
  line.append(...parts);
  appendOutput(line);
  return line;
}
function span(value: string, className = ""): HTMLSpanElement {
  const node = document.createElement("span");
  node.textContent = value;
  if (className) node.className = className;
  return node;
}
function link(value: string, url: string): HTMLAnchorElement {
  const node = document.createElement("a");
  node.className = "term-link";
  node.href = url;
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  node.textContent = value;
  return node;
}
function helpRows(specs: readonly PortalCommandSpec[]): void {
  const table = appendTable([
    [{ text: "COMMAND" }, { text: say("说明", "DESCRIPTION", "説明") }],
    ...specs.map((spec) => [
      { text: portalProfile.briefCommands.length ? spec.name : spec.usage, className: "ansi-cyan" },
      { text: tr(spec.description) },
    ]),
  ]);
  table.classList.add("term-command-table");
}
function scrollToPrompt(): void {
  requestAnimationFrame(() => {
    scroll.scrollTop = scroll.scrollHeight;
  });
}
function clearOutput(): void {
  stopContact();
  toys?.destroy();
  output.replaceChildren();
}
let wargamesSource: Promise<string> | null = null;
const toys = createLazyToyManager({
  terminal,
  input,
  runtimeVersion,
  line: appendLine,
  chrome: updateChrome,
  scrollToEnd: scrollToPrompt,
  wargamesSource: () =>
    (wargamesSource ??= decodePortalSource("wargames").catch((error) => {
      wargamesSource = null;
      throw error;
    })),
});

function normalizePath(value: string): string {
  return normalizeVirtualPath(value, cwd);
}
/* 集合 id 可以带 `/`（`team/main`），所以从整条路径往里逐段收缩着找，而不是只看第一段：
   `/usr/share/doc/site/team/main/24-STS：临时凭据的签发、保存与网关鉴权` 应当命中 `team/main` 并剩 `24-STS：临时凭据的签发、保存与网关鉴权`。 */
function systemAndRest(segments: string[]): { system: PortalSystem | null; rest: string[] } {
  for (let take = segments.length; take >= 1; take -= 1) {
    const system = aliases.get(segments.slice(0, take).join("/").toLowerCase());
    if (system) return { system, rest: segments.slice(take) };
  }
  return { system: null, rest: segments };
}
function pathUnderRoot(value: string): string {
  return value === DOC_ROOT
    ? ""
    : value.startsWith(`${DOC_ROOT}/`)
      ? value.slice(DOC_ROOT.length + 1)
      : value.replace(/^\//u, "");
}
function systemFrom(value: string): PortalSystem | null {
  const direct = aliases.get(value.trim().replace(/\/$/u, "").toLowerCase());
  if (direct) return direct;
  return systemAndRest(pathUnderRoot(normalizePath(value)).split("/").filter(Boolean)).system;
}
function systemPath(system: PortalSystem): string {
  return mountPath(system.collection);
}
function normalizeCatalogPath(value: string): string {
  if (!value.startsWith("/") && !value.startsWith(".")) {
    /* 名字可以带 `/`（集合 id 就是 `team/main`），按最长前缀匹配：`core/01-x` 走别名，
       `team/main/01-x` 走集合路径。整名相等时它是目录，交给 normalizePath 处理。 */
    const folded = value.toLowerCase();
    const match = [...aliases]
      .filter(([name]) => folded.startsWith(`${name}/`))
      .sort(([left], [right]) => right.length - left.length)[0];
    if (match) return `${systemPath(match[1])}/${value.slice(match[0].length + 1)}`;
  }
  return normalizePath(value);
}
type ResolvedDocument = { system: PortalSystem | null; doc: PortalDocument; path: string };
/* 挂载集合里的文档一定有归属集合，只有独立介绍页没有 —— 所以这里不收 null。 */
type MountedDocument = { system: PortalSystem; doc: PortalDocument; path: string };
function allDocuments(): MountedDocument[] {
  return systems.flatMap((system) =>
    system.documents.map((doc) => ({ system, doc, path: `${systemPath(system)}/${doc.id}` })),
  );
}
function standaloneDocuments(): ResolvedDocument[] {
  return intro ? [{ system: null, doc: intro, path: intro.id }] : [];
}
function allKnownDocuments(): ResolvedDocument[] {
  return [...allDocuments(), ...standaloneDocuments()];
}
function entryDocument(system: PortalSystem): PortalDocument | undefined {
  return system.documents.find((doc) => doc.id === system.entryId) ?? system.documents[0];
}

function appendTable(rows: TerminalRow[], right: number[] = [], heading = true): HTMLElement {
  const table = terminalTable(rows, right);
  const pre = document.createElement("pre");
  pre.className = "term-table";
  pre.style.setProperty("--term-table-columns", String(table.columns));
  table.rows.forEach((row, i) => {
    const line = document.createElement("span");
    if (heading && i === 0) line.className = "term-table-heading";
    row.forEach((cell, j) => {
      line.append(cell.href ? link(cell.text, cell.href) : span(cell.text, cell.className));
      if (j < row.length - 1) line.append(TERMINAL_CELL_GAP);
    });
    line.append("\n");
    pre.append(line);
  });
  appendOutput(pre);
  return pre;
}
function listSystems(): void {
  appendTable(portalCatalogRows(DOC_ROOT, systems), [1]);
}
function listDocuments(system: PortalSystem, matches = system.documents, long = false): void {
  appendLine(`${systemPath(system)}:`, "term-line term-dim");
  if (long) {
    listDocumentRows(matches);
    return;
  }
  const rows: TerminalRow[] = [];
  for (let index = 0; index < matches.length; index += 3) {
    rows.push(matches.slice(index, index + 3).map((doc) => ({ text: doc.id, href: doc.url })));
  }
  appendTable(rows, [], false);
}
function listDocumentRows(documents: PortalDocument[]): void {
  appendTable([
    [{ text: "FILE" }, { text: "TITLE" }],
    ...documents.map((doc) => [{ text: `${doc.id}.html`, href: doc.url }, { text: doc.title }]),
  ]);
}
/* `ls -R`：与 `ls` 看同一棵目录树，但按 POSIX 的形状逐目录分段（每段先写目录名）。
   这里不套表格 —— 每层都顶一张带表头的表，层级反而看不出来，而 `-R` 的存在意义
   正是让人看见层级。 */
function listRecursive(path: string, long: boolean): void {
  const children = childDirectories(path, systems);
  appendLine(`${path}:`, "term-line term-dim");
  const system = systems.find((item) => systemPath(item) === path);
  if (system) {
    if (long) listDocumentRows(system.documents);
    else appendLine(system.documents.map((doc) => doc.id).join("  "));
  } else if (path === PORTAL_HOME) listHome();
  else if (path === SCENE_DIRECTORY) listScenes(long);
  else appendLine(children.map((name) => `${name}/`).join("  "), "term-line ansi-cyan");
  for (const name of children) {
    appendLine();
    listRecursive(`${path}/${name}`, long);
  }
}
function listHome(long = false): void {
  if (!long) {
    appendLine("bookmarks.txt  notes.txt  scenes/");
    return;
  }
  appendTable(
    [
      [{ text: "FILE" }, { text: "ENTRIES" }],
      [{ text: "notes.txt" }, { text: String(state.notes.length) }],
      [{ text: "bookmarks.txt" }, { text: String(state.bookmarks.length) }],
      [{ text: "scenes/", className: "ansi-cyan" }, { text: String(sceneStore.list().length) }],
    ],
    [1],
  );
}

function tokenized(source: string): string[] {
  return tokenizeCommand(source, { partial: true });
}

function resolveDocument(value: string): ResolvedDocument[] {
  const raw = value.replace(/\.(?:html|md)$/iu, "");

  if (intro && [intro.id, intro.title].some((name) => name.toLowerCase() === raw.toLowerCase())) {
    return [{ system: null, doc: intro, path: intro.id }];
  }

  const directSystem = aliases.get(raw.toLowerCase());
  if (directSystem) {
    const entry = entryDocument(directSystem);
    return entry
      ? [{ system: directSystem, doc: entry, path: `${systemPath(directSystem)}/${entry.id}` }]
      : [];
  }
  if (raw.toLowerCase() === "all") {
    return systems.flatMap((system) => {
      const entry = entryDocument(system);
      return entry ? [{ system, doc: entry, path: `${systemPath(system)}/${entry.id}` }] : [];
    });
  }
  const path = normalizeCatalogPath(raw);
  const { system, rest } = systemAndRest(pathUnderRoot(path).split("/").filter(Boolean));
  const query = rest.join("/") || (cwd.startsWith(`${DOC_ROOT}/`) ? raw : "");
  if (system && !query) {
    const entry = entryDocument(system);
    return entry ? [{ system, doc: entry, path: `${systemPath(system)}/${entry.id}` }] : [];
  }
  const pool = system
    ? system.documents.map((doc) => ({ system, doc, path: `${systemPath(system)}/${doc.id}` }))
    : allDocuments();
  const folded = query.toLowerCase();
  if (!folded) return [];
  const exact = pool.filter(
    ({ doc }) => doc.id.toLowerCase() === folded || doc.title.toLowerCase() === folded,
  );
  if (exact.length) return exact;
  return pool.filter(({ doc }) => doc.id.toLowerCase().startsWith(folded));
}

function printExamples(names: string[]): void {
  for (const name of names) {
    const examples = commandSpecs[name as PortalCommandName]?.examples ?? [];
    if (!examples.length) continue;
    appendLine(`${name}`, "term-line term-section");
    for (const example of examples) appendLine(`  $ ${example}`, "term-line term-dim");
  }
}

function printHelp(verbose = false, examples = false): void {
  appendLine(portalProfile.banner, "term-line term-strong");
  if (examples && !verbose) {
    appendLine(say("EXAMPLES / 示例", "EXAMPLES", "EXAMPLES / 例"), "term-line term-section");
    printExamples(commandList.filter((spec) => spec.commonExamples).map((spec) => spec.name));
    return;
  }
  if (!verbose) {
    const selected = portalProfile.briefCommands as string[];
    const essentials = selected.length
      ? selected.filter(isPortalCommand).map((name) => commandSpecs[name])
      : commandList
          .filter((spec) => spec.briefOrder !== undefined)
          .sort((left, right) => left.briefOrder! - right.briefOrder!);
    helpRows(essentials);
    if (portalProfile.briefHint) appendLine(tr(portalProfile.briefHint), "term-line term-dim");
    appendLine(
      say(
        "help -v  全部命令\nhelp -e  使用示例",
        "help -v  all commands\nhelp -e  examples",
        "help -v  全コマンド\nhelp -e  使用例",
      ),
      "term-line term-dim",
    );
    return;
  }
  const groupLabels: Record<(typeof PORTAL_COMMAND_GROUPS)[number], Localized> = {
    catalog: text("CATALOG / 文档导航", "CATALOG / DOCUMENT NAVIGATION", "CATALOG / 文書ナビゲーション"),
    math: text("MATH / 数值与绘图", "MATH / NUMERICS AND PLOTTING", "MATH / 数値計算と描画"),
    lab: text("LAB / 科学计算实验", "LAB / COMPUTATIONAL EXPERIMENTS", "LAB / 科学計算実験"),
    workspace: text("WORKSPACE / 本地工作区", "WORKSPACE / LOCAL ACTIONS", "WORKSPACE / ローカル操作"),
    shell: text("SHELL / 会话控制", "SHELL / SESSION CONTROL", "SHELL / セッション制御"),
  };
  for (const group of PORTAL_COMMAND_GROUPS) {
    const specs = commandList.filter((item) => item.group === group);
    if (!specs.length) continue;
    appendLine(tr(groupLabels[group]), "term-line term-section");
    helpRows(specs);
    for (const spec of specs) {
      if (examples) {
        for (const example of spec.examples)
          appendLine(`    $ ${example}`, "term-line term-dim term-help-example");
      }
    }
  }
  appendLine(say("KEYS / 键盘", "KEYS / KEYBOARD", "KEYS / キーボード"), "term-line term-section");
  appendLine(
    say(
      "  ↑/↓     选择候选或查阅历史\n  Tab     确定补全\n  →       接受预测\n  Ctrl+L  清屏\n  Ctrl+C  取消",
      "  ↑/↓     select candidate or history\n  Tab     accept completion\n  →       accept suggestion\n  Ctrl+L  clear screen\n  Ctrl+C  interrupt",
      "  ↑/↓     候補または履歴を選択\n  Tab     補完を確定\n  →       予測を採用\n  Ctrl+L  消去\n  Ctrl+C  取消",
    ),
    "term-line term-dim",
  );
  appendLine("  help COMMAND", "term-line term-dim");
}

function printManual(topic: string): void {
  const wanted = topic.toLowerCase();
  if (isPortalCommand(wanted)) {
    renderManual(wanted);
    return;
  }
  const prefixed = commandNames.filter((name) => name.startsWith(wanted));
  if (prefixed.length === 1) {
    renderManual(prefixed[0]);
    return;
  }
  /* 不是外壳命令就去 simula 里找：`help raytrace` 与 `simula help raytrace` 该是同一份，
     而且 `rt` 这类是别名而不是笔误，必须能在编辑距离之前命中。 */
  if (portalProfile.experiments && wanted.length >= 2 && resolveSimulaVerb(wanted)) {
    printSimulaHelp(wanted);
    return;
  }
  if (wanted.length >= 2) {
    const [near] = nearestChoices(wanted, commandNames, 1);
    if (near) {
      renderManual(near as PortalCommandName);
      return;
    }
  }
  appendLine(
    say(
      `help: “${topic || "(缺少命令)"}”没有帮助条目`,
      `help: no entry for ${topic || "(missing command)"}`,
      `help: ${topic || "(コマンド未指定)"} の項目はありません`,
    ),
    "term-line term-error",
  );
  /* 报完「没有」还得给方向：前缀命中（`help c` → 一堆 c 开头的）优先，
     否则按编辑距离列最像的几个。 */
  const guesses = prefixed.length
    ? prefixed
    : suggestedChoices(
        wanted,
        portalProfile.experiments ? [...commandNames, ...TOY_IDS, ...SIMULA_COMMAND_NAMES] : commandNames,
        4,
      );
  if (guesses.length)
    appendLine(
      `  ${say("你是不是想找", "did you mean", "もしかして")}: ${guesses.join("  ")}`,
      "term-line term-dim",
    );
}

/** `simula` 的帮助有第二层（实验与子命令），所以它不出通用手册，而是交给玩具那份渲染器 ——
    `help simula`、`simula --help`、`simula help` 从此是同一份。 */
function renderManual(name: PortalCommandName): void {
  if (name === "simula") {
    printSimulaHelp();
    return;
  }
  const spec = commandSpecs[name];
  appendLine(`${name.toUpperCase()}(1)`, "term-line term-strong");
  appendLine("SYNOPSIS", "term-line term-section");
  appendLine(`  ${spec.usage}`, "term-line ansi-cyan");
  appendLine("DESCRIPTION", "term-line term-section");
  appendLine(`  ${tr(spec.description)}`);
  if (spec.group === "math") {
    appendLine("EXPRESSION ENGINE", "term-line term-section");
    appendLine(
      say(
        "  运算符: + - * / % ^ !。支持 2pi、3(x+1)、π、0xff、0b1010 和 ans。角度函数使用弧度。",
        "  Operators: + - * / % ^ !. Supports 2pi, 3(x+1), π, 0xff, 0b1010, and ans. Angular functions use radians.",
        "  演算子: + - * / % ^ !。2pi、3(x+1)、π、0xff、0b1010、ans に対応。角度関数はラジアンです。",
      ),
    );
    appendLine(`  constants: ${[...MATH_CONSTANT_NAMES, "ans"].join("  ")}`, "term-line term-dim");
    appendLine(`  functions: ${MATH_FUNCTION_NAMES.join("  ")}`, "term-line term-dim");
  }
  if (spec.examples?.length) {
    appendLine("EXAMPLES", "term-line term-section");
    for (const example of spec.examples) appendLine(`  $ ${example}`, "term-line term-dim");
  }
}

function printSimulaHelp(topic?: string): void {
  for (const line of simulaHelpLines(topic)) appendLine(line.text, line.className ?? "term-line");
}

/**
 * 用法错误只有一个出口：`usage:` 从注册表取（手写的用法串会与 spec.usage 漂移），
 * 并且永远附上「去看 help」—— 报错不指出下一步，用户只能猜。
 */
function usageError(name: PortalCommandName, detail?: string): void {
  appendLine(
    `${name}: ${detail ?? say("用法错误", "invalid usage", "使い方が正しくありません")}`,
    "term-line term-error",
  );
  appendLine(`usage: ${commandSpecs[name].usage}`, "term-line term-dim");
  appendLine(`  $ help ${name}`, "term-line term-dim");
}

function printBanner(): void {
  appendPre(brandArt, "terminal-ascii");
  const banner: Array<string | Node> = [portalProfile.banner];
  if (portalVersionSlot) banner.push(" ", portalVersionSlot);
  addParts(banner, "term-line term-strong");
  if (manifestError && portalProfile.catalog)
    appendLine(
      say(
        "docs-cli: 无法读取文档列表",
        "docs-cli: cannot read document list",
        "docs-cli: 文書一覧を読み込めません",
      ),
      "term-line term-error",
    );
  appendLine(
    say(
      "输入 help 查看命令，输入 help -e 查看示例。",
      "Type 'help' for commands or 'help -e' for examples.",
      "help でコマンド一覧、help -e で使用例を表示します。",
    ),
  );
  if (portalProfile.catalog) {
    appendBlank();
    listSystems();
  } else if (intro) {
    const entry = link(bootCopy.title || intro.title, intro.url);
    entry.target = readerHost ? "_parent" : "_self";
    addParts([entry, span(`  xdg-open --here ${intro.id}`, "term-dim")]);
  }
  appendBlank();
}

function echoHistory(command: string): void {
  addParts([
    span(foreground?.name ?? portalProfile.prompt, "prompt-user"),
    ...(portalProfile.catalog && !foreground ? [span(":", "prompt-colon"), span(cwd, "prompt-path")] : []),
    span(foreground ? "> " : "$ ", "prompt-mark"),
    span(command, "term-history-command"),
  ]);
}

const LOGIN_STAMP_KEY = portalProfile.namespace + ":last-login";
const LOGIN_PRINTED_KEY = portalProfile.namespace + ":login-printed";
const LOGIN_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const LOGIN_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** ssh 的 Last login 是 C locale 的固定写法，不随界面语言变。 */
function loginStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${LOGIN_WEEKDAYS[date.getDay()]} ${LOGIN_MONTHS[date.getMonth()]} ${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${date.getFullYear()}`;
}

/**
 * 开场先演一遍登录。ssh 行每次加载都印 —— 它就是「这次会话是这么进来的」；
 * `Last login` 只在标签页首次加载出现：刷新是又 ssh 了一次，不是又开了一个会话。
 * 时间值跨会话记在 localStorage 里，所以它是真的上一次访问时间。
 */
function printLogin(echo = true): void {
  if (echo)
    addParts([
      span(portalProfile.prompt, "prompt-user"),
      span(":", "prompt-colon"),
      span("~", "prompt-path"),
      span("$ ", "prompt-mark"),
      span("ssh " + portalProfile.prompt, "term-history-command"),
    ]);
  if (!ssGet(LOGIN_PRINTED_KEY)) {
    const previous = lsGet(LOGIN_STAMP_KEY);
    appendLine(
      previous
        ? `Last login: ${previous}`
        : say("Last login: 首次登录", "Last login: first login", "Last login: 初回ログイン"),
    );
  }
  ssSet(LOGIN_PRINTED_KEY, "1");
  lsSet(LOGIN_STAMP_KEY, loginStamp(new Date()));
}

type OpenResult = { requested: number; opened: number; blocked: number };
/* 「当前页」是读者眼里的那一页。门户装在阅读器的终端标签里时，那一页是外面
   的阅读器，只换掉 iframe 会让文档挤在终端标签里打开；所以同源宿主是阅读器时
   换宿主。其他嵌入方式（例如外部页面中的跨域 iframe）读不到 frameElement，
   照旧只换门户自己所在的这一帧，不去抢别人的页面。 */
const readerHost = ((): (Window & { __airiSourceWorkspace?: { toggleTerminal(): void } }) | null => {
  try {
    return window.parent !== window && window.frameElement?.closest(".reader-terminal-shell")
      ? (window.parent as any)
      : null;
  } catch {
    return null; // cross-origin embedding keeps its own frame
  }
})();
function replaceHostPage(url: string): void {
  (readerHost ?? window).location.assign(url);
}
function environmentCommand(args: string[]): void {
  const target = args[0]?.toLowerCase();
  if (!args.length || (args.length === 1 && target === portalEnvironment)) {
    appendLine(portalEnvironment.toUpperCase());
    return;
  }
  if (args.length !== 1 || (target !== "pre" && target !== "prod")) {
    printManual("env");
    return;
  }
  if (portalEnvironment === "local") {
    appendLine(
      say(
        "请从已发布的入口切换 PRE 和 PROD。",
        "Open a published portal to switch between PRE and PROD.",
        "PRE と PROD を切り替えるには、公開済みの入口を開いてください。",
      ),
      "term-line term-dim",
    );
    return;
  }
  const entry = (target === "pre" ? "pre/" : "") + portalEntry;
  replaceHostPage(new URL("./" + entry, productionPortal).href);
}
// 终端标签里按 Cmd/Super+T 时键盘在 iframe 内，交回宿主阅读器关闭标签。
if (readerHost)
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.repeat || !matches(SHORTCUTS.openTerminal, event)) return;
      event.preventDefault();
      event.stopPropagation();
      readerHost.__airiSourceWorkspace?.toggleTerminal();
    },
    { capture: true },
  );
function openResolved(items: ResolvedDocument[], mode: OpenMode): OpenResult {
  if (document.documentElement.dataset.portalPreview) {
    appendLine(
      "门户预览不包含文章页面；simula 与 info-md 可正常使用。请在完整站点打开文档。",
      "term-line term-dim",
    );
    return { requested: 0, opened: 0, blocked: 0 };
  }
  const unique = [...new Map(items.map((item) => [item.doc.url, item])).values()];
  if (mode === "replace") {
    if (unique[0]) replaceHostPage(new URL(unique[0].doc.url, location.href).href);
    return { requested: unique[0] ? 1 : 0, opened: unique[0] ? 1 : 0, blocked: 0 };
  }
  let openedCount = 0;
  const limited = unique.slice(0, SHELL_LIMITS.batchTargets);
  for (const item of limited) {
    const opened = window.open(item.doc.url, "_blank");
    if (!opened) continue;
    openedCount += 1;
    try {
      opened.opener = null;
    } catch {
      /* browser owns tab focus */
    }
  }
  return { requested: limited.length, opened: openedCount, blocked: limited.length - openedCount };
}
function expandBraceTargets(values: string[]): { targets: string[]; truncated: boolean } {
  const expanded: string[] = [];
  for (const value of values) {
    const match = /^(.*)\{([^{}]+)\}(.*)$/u.exec(value);
    if (!match) {
      if (expanded.length >= SHELL_LIMITS.batchTargets) return { targets: expanded, truncated: true };
      expanded.push(value);
      continue;
    }
    for (const item of match[2]
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)) {
      if (expanded.length >= SHELL_LIMITS.batchTargets) return { targets: expanded, truncated: true };
      expanded.push(`${match[1]}${item}${match[3]}`);
    }
  }
  return { targets: expanded, truncated: false };
}
function resolveOpenTarget(value: string): ResolvedDocument[] {
  if (!/[?*]/u.test(value)) return resolveDocument(value);
  const raw = value.replace(/\.(?:html|md)$/iu, "");
  const matcher = globRegex(raw);
  const absoluteMatcher = globRegex(normalizePath(raw));
  return allDocuments().filter(({ system, doc }) => {
    const relative = `${system.collection}/${doc.id}`;
    const absolute = `${systemPath(system)}/${doc.id}`;
    return matcher.test(relative) || matcher.test(absolute) || absoluteMatcher.test(absolute);
  });
}
function openTargets(args: string[]): void {
  let mode: OpenMode;
  let values: string[];
  try {
    ({ mode, targets: values } = parseOpenArguments(args));
  } catch (error) {
    appendLine(`xdg-open: ${(error as Error).message}`, "term-line term-error");
    return;
  }
  if (!values.length) {
    const system = systemFrom(cwd);
    const target = system && cwd !== DOC_ROOT ? system.collection : systems.length === 0 ? intro?.id : null;
    if (!target) {
      appendLine(
        say(
          "xdg-open: 当前目录没有唯一入口，请指定文档或目录",
          "xdg-open: the current directory has no unique entry; specify a document or directory",
          "xdg-open: 現在のディレクトリには一意の入口がありません。文書またはディレクトリを指定してください",
        ),
        "term-line term-error",
      );
      return;
    }
    values = [target];
  }
  const resolved: ResolvedDocument[] = [];
  const expanded = expandBraceTargets(values);
  if (expanded.truncated) {
    appendLine(
      say(
        `xdg-open: 单次最多处理 ${SHELL_LIMITS.batchTargets} 个目标`,
        `xdg-open: at most ${SHELL_LIMITS.batchTargets} targets are allowed per invocation`,
        `xdg-open: 1 回につき最大 ${SHELL_LIMITS.batchTargets} 件までです`,
      ),
      "term-line term-error",
    );
    return;
  }
  for (const value of expanded.targets) {
    const matches = resolveOpenTarget(value);
    if (matches.length === 0)
      appendLine(
        say(
          `xdg-open: ${value}: 文档不存在`,
          `xdg-open: ${value}: no such document`,
          `xdg-open: ${value}: 文書が見つかりません`,
        ),
        "term-line term-error",
      );
    else if (matches.length > 1 && !/[?*]/u.test(value)) {
      appendLine(
        say(
          `xdg-open: ${value}: 匹配到 ${matches.length} 个文档，请输入更完整的路径`,
          `xdg-open: ${value}: ambiguous (${matches.length} matches)`,
          `xdg-open: ${value}: ${matches.length} 件に一致しました。パスを追加してください`,
        ),
        "term-line term-warn",
      );
      for (const match of matches.slice(0, terminalConfig.candidateCount))
        appendLine(`  ${match.path}`, "term-line term-dim");
    } else resolved.push(...matches);
  }
  const unique = [...new Map(resolved.map((item) => [item.doc.url, item])).values()];
  if (!unique.length) return;
  if (mode === "background") {
    appendLine("xdg-open: 无法自动创建后台标签页；请使用下列链接。", "term-line term-warn");
    for (const { doc } of unique) {
      const link = document.createElement("a");
      link.href = doc.url;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = doc.title;
      link.className = "term-link term-line";
      appendOutput(link);
    }
    return;
  }
  if (mode === "replace") {
    if (unique.length > 1) {
      appendLine("xdg-open --here: 当前页只能打开一个目标；批量请用 --tab", "term-line term-error");
      return;
    }
    appendLine(`xdg-open: ${unique[0].path}`, "term-line term-ok");
    openResolved(unique, mode);
    return;
  }
  const result = openResolved(unique, mode);
  appendLine(
    `xdg-open: ${result.opened}/${result.requested}`,
    result.opened ? "term-line term-ok" : "term-line term-error",
  );
  if (result.blocked)
    appendLine(
      say(
        `浏览器拦截了 ${result.blocked} 个新标签页；请允许本站打开多个标签页。`,
        `the browser blocked ${result.blocked} new tab${result.blocked === 1 ? "" : "s"}; allow popups for this site`,
        `ブラウザが ${result.blocked} 件の新規タブを遮断しました。このサイトのポップアップを許可してください`,
      ),
      "term-line term-warn",
    );
}
function globRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*/gu, ".*")
    .replace(/\?/gu, ".");
  return new RegExp(`^${escaped}$`, "iu");
}
function documentsBelowDirectory(
  value: string,
): { path: string; items: Array<{ system: PortalSystem; doc: PortalDocument }> } | null {
  const path = resolveVirtualDirectory(value, cwd, systems);
  if (!path) return null;
  const system = systems.find((item) => systemPath(item) === path);
  if (system) return { path, items: system.documents.map((doc) => ({ system, doc })) };
  /* 目录也可以是分组层（`/usr/share/doc/site/team`）或挂载点之上的系统目录
     （`/usr/share/doc`）：两者都是某几个挂载点的前缀，`find` 就该看到那些文档，
     与 `ls` 看到的目录树一致。 */
  const prefix = path === "/" ? "/" : `${path}/`;
  return { path, items: allDocuments().filter(({ system: item }) => systemPath(item).startsWith(prefix)) };
}
function findMatches(args: string[]): void {
  const unknownOption = args.find((arg) => arg.startsWith("-") && arg !== "-name");
  if (unknownOption) {
    usageError("find", `${unknownOption}: ${say("未知选项", "unknown option", "不明なオプション")}`);
    return;
  }
  const pathArg = args[0] && args[0] !== "-name" ? args[0] : cwd;
  const nameIndex = args.indexOf("-name");
  if (nameIndex >= 0 && !args[nameIndex + 1]) {
    usageError("find", "-name: " + say("缺少匹配式", "missing pattern", "パターンがありません"));
    return;
  }
  const query =
    nameIndex >= 0
      ? args[nameIndex + 1]
      : args.slice(pathArg === cwd ? 0 : 1).find((arg) => !arg.startsWith("-"));
  const directory = documentsBelowDirectory(pathArg);
  if (!directory) {
    appendLine(
      say(
        `find: “${pathArg}”：目录不存在`,
        `find: '${pathArg}': no such directory`,
        `find: '${pathArg}': ディレクトリがありません`,
      ),
      "term-line term-error",
    );
    return;
  }
  const pool = directory.items;
  const matcher = query ? globRegex(query.includes("*") || query.includes("?") ? query : `*${query}*`) : null;
  const matches = pool.filter(
    ({ doc }) =>
      !matcher || matcher.test(doc.id) || matcher.test(`${doc.id}.html`) || matcher.test(doc.title),
  );
  matches.forEach(({ system: item, doc }) => addParts([link(`${systemPath(item)}/${doc.id}.html`, doc.url)]));
  appendLine(
    say(
      `${matches.length} 个匹配项`,
      `${matches.length} match${matches.length === 1 ? "" : "es"}`,
      `${matches.length} 件一致`,
    ),
    "term-line term-dim",
  );
}

function bookmarkCommand(args: string[]): void {
  const action = (args.shift() ?? "list").toLowerCase();
  if (action === "list") {
    if (!state.bookmarks.length) {
      appendLine(
        say(
          "没有已保存的书签。使用 bookmark add TARGET 添加。",
          "No saved bookmarks. Use bookmark add TARGET.",
          "保存済みブックマークはありません。bookmark add TARGET で追加できます。",
        ),
        "term-line term-dim",
      );
      return;
    }
    appendTable(
      [
        [{ text: "ID" }, { text: "PATH" }, { text: "TITLE" }],
        ...state.bookmarks.map((item, index) => [
          { text: String(index + 1) },
          { text: item.path, href: item.url },
          { text: item.title },
        ]),
      ],
      [0],
    );
    return;
  }
  if (action === "add") {
    if (!args.length) {
      usageError("bookmark", say("add 需要一个目标", "add needs a TARGET", "add には TARGET が必要です"));
      return;
    }
    let added = 0;
    for (const target of args) {
      const matches = resolveDocument(target);
      if (matches.length !== 1) {
        appendLine(
          say(
            `bookmark: ${target}: 目标不存在或不唯一`,
            `bookmark: ${target}: target is missing or ambiguous`,
            `bookmark: ${target}: 対象がないか一意ではありません`,
          ),
          "term-line term-warn",
        );
        continue;
      }
      const { doc, path } = matches[0];
      if (state.bookmarks.some((item) => item.url === doc.url)) continue;
      state.bookmarks.push({ path, title: doc.title, url: doc.url });
      added += 1;
    }
    saveState();
    appendLine(`bookmark: +${added}`, "term-line term-ok");
    return;
  }
  if (action === "open") {
    openTargets([...args, ...state.bookmarks.map((item) => item.path)]);
    return;
  }
  if (action === "rm") {
    const index = Number.parseInt(args[0] ?? "", 10) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= state.bookmarks.length) {
      usageError(
        "bookmark",
        say("rm 需要一个已存在的序号", "rm needs an existing INDEX", "rm には既存の INDEX が必要です"),
      );
      return;
    }
    const [removed] = state.bookmarks.splice(index, 1);
    saveState();
    appendLine(`bookmark: - ${removed.path}`, "term-line term-ok");
    return;
  }
  if (action === "clear") {
    const count = state.bookmarks.length;
    state.bookmarks = [];
    saveState();
    appendLine(`bookmark: cleared ${count}`, "term-line term-ok");
    return;
  }
  usageError("bookmark");
}

function noteCommand(args: string[]): void {
  const action = (args.shift() ?? "list").toLowerCase();
  if (action === "list") {
    if (!state.notes.length) {
      appendLine(
        say(
          "没有工作笔记。使用 note add TEXT 添加。",
          "No work notes. Use note add TEXT.",
          "作業メモはありません。note add TEXT で追加できます。",
        ),
        "term-line term-dim",
      );
      return;
    }
    state.notes.forEach((item, index) => appendLine(`${String(index + 1).padStart(3)}  ${item}`));
    return;
  }
  if (action === "add") {
    const value = args.join(" ").trim();
    if (!value) {
      usageError("note", say("add 需要文本", "add needs TEXT", "add には TEXT が必要です"));
      return;
    }
    if (value.length > SHELL_LIMITS.noteLength) {
      appendLine(
        say(
          `note: 单条笔记不能超过 ${SHELL_LIMITS.noteLength} 个字符`,
          `note: entries are limited to ${SHELL_LIMITS.noteLength} characters`,
          `note: 1 件は ${SHELL_LIMITS.noteLength} 文字までです`,
        ),
        "term-line term-error",
      );
      return;
    }
    if (state.notes.length >= SHELL_LIMITS.noteCount) {
      appendLine(
        say(
          `note: 最多保存 ${SHELL_LIMITS.noteCount} 条笔记`,
          `note: at most ${SHELL_LIMITS.noteCount} entries may be stored`,
          `note: 最大 ${SHELL_LIMITS.noteCount} 件まで保存できます`,
        ),
        "term-line term-error",
      );
      return;
    }
    state.notes.push(value);
    saveState();
    appendLine(`note: #${state.notes.length}`, "term-line term-ok");
    return;
  }
  if (action === "rm") {
    const index = Number.parseInt(args[0] ?? "", 10) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= state.notes.length) {
      usageError(
        "note",
        say("rm 需要一个已存在的序号", "rm needs an existing INDEX", "rm には既存の INDEX が必要です"),
      );
      return;
    }
    state.notes.splice(index, 1);
    saveState();
    appendLine(`note: removed #${index + 1}`, "term-line term-ok");
    return;
  }
  if (action === "clear") {
    const count = state.notes.length;
    state.notes = [];
    saveState();
    appendLine(`note: cleared ${count}`, "term-line term-ok");
    return;
  }
  usageError("note");
}

async function writeClipboard(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    try {
      const field = document.createElement("textarea");
      field.value = value;
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.append(field);
      field.select();
      const copied = document.execCommand("copy");
      field.remove();
      input.focus({ preventScroll: true });
      return copied;
    } catch {
      return false;
    }
  }
}
async function copyCommand(args: string[]): Promise<void> {
  const action = (args.shift() ?? "cwd").toLowerCase();
  let value: string;
  if (action === "cwd") value = cwd;
  else if (action === "output") value = output.innerText;
  else if (action === "url" || action === "path") {
    const match = resolveDocument(args[0] ?? "");
    if (match.length !== 1) {
      usageError(
        "copy",
        say(
          `${action} 需要一个唯一的目标`,
          `${action} needs one unambiguous TARGET`,
          `${action} には一意な TARGET が必要です`,
        ),
      );
      return;
    }
    value = action === "url" ? match[0].doc.url : match[0].path;
  } else {
    usageError("copy");
    return;
  }
  const copied = await writeClipboard(value);
  appendLine(
    copied
      ? `copy: ${action}`
      : say(
          "复制失败：浏览器或 iframe 权限策略拒绝了剪贴板访问",
          "copy failed: browser or iframe permissions policy denied clipboard access",
          "コピー失敗: ブラウザまたは iframe の権限ポリシーにより拒否されました",
        ),
    copied ? "term-line term-ok" : "term-line term-error",
  );
}
function download(name: string, content: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), terminalConfig.revokeUrlMs);
}
function exportCommand(args: string[]): void {
  const target = (args[0] ?? "session").toLowerCase();
  if (target === "session")
    download(
      "airis-session.json",
      `${JSON.stringify({ exportedAt: new Date().toISOString(), ...state }, null, 2)}\n`,
      "application/json",
    );
  else if (target === "notes")
    download(
      "airis-notes.md",
      `# Airis Notes\n\n${state.notes.map((item, index) => `${index + 1}. ${item}`).join("\n")}\n`,
      "text/markdown",
    );
  else if (target === "bookmarks")
    download(
      "airis-bookmarks.md",
      `# Airis Bookmarks\n\n${state.bookmarks.map((item) => `- [${item.title}](${item.url}) — \`${item.path}\``).join("\n")}\n`,
      "text/markdown",
    );
  else {
    usageError("export");
    return;
  }
  appendLine(`export: ${target}`, "term-line term-ok");
}
function sessionCommand(args: string[]): void {
  const action = (args[0] ?? "status").toLowerCase();
  if (action === "status") {
    appendTable([
      [{ text: "SETTING" }, { text: "VALUE" }],
      ...[
        ["language", locale],
        ["theme", activeTheme()],
        ["font", `${state.fontSize}px`],
        ["notes", String(state.notes.length)],
        ["bookmarks", String(state.bookmarks.length)],
        ["history", String(history.length)],
      ].map(([key, value]) => [{ text: key }, { text: value }]),
    ]);
  } else if (action === "clear") {
    state = { locale, theme: state.theme, fontSize: state.fontSize, notes: [], bookmarks: [] };
    saveState();
    appendLine("session: cleared", "term-line term-ok");
  } else usageError("session");
}
function stopDisco() {
  if (discoTimer === undefined) return;
  clearTimeout(discoTimer);
  discoTimer = undefined;
  updateChrome();
  toys.refresh();
}
function themeCommand(args: string[]): void {
  const target = (args[0] ?? "").toLowerCase();
  if (!target || target === "--list") {
    appendTable([
      [{ text: "" }, { text: "THEME" }, { text: say("说明", "DESCRIPTION", "説明") }],
      ...themeValues.map((name) => [
        { text: name === activeTheme() ? "*" : " " },
        { text: name },
        { text: TERMINAL_THEMES[name].description[locale] },
      ]),
    ]);
    return;
  }
  if (!isTheme(target)) {
    appendLine(
      `theme: ${target}: ${say("未知配色", "unknown palette", "不明なパレット")}`,
      "term-line term-error",
    );
    return;
  }
  clearTimeout(discoTimer);
  discoTimer = undefined;
  if (!persistentTheme(target)) {
    const seconds = portalProfile.discoSeconds;
    discoTimer = window.setTimeout(stopDisco, seconds * 1000);
    updateChrome();
    toys.refresh();
    appendLine(`theme: disco · ${seconds}s · Esc ${say("退出", "to exit", "で終了")}`, "term-line term-ok");
    return;
  }
  state.theme = target;
  saveState();
  toys.refresh();
  appendLine(`theme: ${target}`, "term-line term-ok");
}
function fontCommand(args: string[]): void {
  const target = (args[0] ?? "").toLowerCase();
  if (!target) {
    appendLine(`font: ${state.fontSize}px  (${TERMINAL_FONT_MIN}-${TERMINAL_FONT_MAX}px, --reset)`);
    return;
  }
  let next = TERMINAL_FONT_DEFAULT;
  if (!["--reset", "reset"].includes(target)) {
    const parsed = Number(target.endsWith("px") ? target.slice(0, -2) : target);
    if (!Number.isInteger(parsed) || parsed < TERMINAL_FONT_MIN || parsed > TERMINAL_FONT_MAX) {
      appendLine(
        `font: ${target}: ${say(
          `字号须为 ${TERMINAL_FONT_MIN}-${TERMINAL_FONT_MAX} 的整数`,
          `font size must be an integer from ${TERMINAL_FONT_MIN} to ${TERMINAL_FONT_MAX}`,
          `文字サイズは ${TERMINAL_FONT_MIN}-${TERMINAL_FONT_MAX} の整数です`,
        )}`,
        "term-line term-error",
      );
      return;
    }
    next = parsed;
  }
  state.fontSize = next;
  saveState();
  appendLine(`font: ${next}px`, "term-line term-ok");
}
function langCommand(args: string[]): void {
  const target = (args[0] ?? "").toLowerCase();
  if (!target) {
    appendLine(`${locale}  (${localeValues.join(" | ")})`);
    return;
  }
  if (!isLocale(target)) {
    appendLine(
      `lang: ${target}: ${say("不支持的语言", "unsupported language", "未対応の言語")}`,
      "term-line term-error",
    );
    return;
  }
  if (target === locale) {
    appendLine(`lang: ${target}`, "term-line term-dim");
    return;
  }
  locale = target;
  state.locale = target;
  saveState();
  appendLine(`lang: ${target}`, "term-line term-ok");
  setTimeout(() => location.reload(), terminalConfig.reloadMs);
}

let lastMathAnswer = 0;
function mathArguments(args: string[]): { expression: string; options: Map<string, string> } {
  const expression: string[] = [];
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (
      ["--from", "--to", "--width", "--height", "--steps", "--at", "--order", "--precision"].includes(arg)
    ) {
      const value = args[index + 1];
      if (!value) throw new Error(`${arg} requires a value`);
      options.set(arg, value);
      index += 1;
    } else if (arg.startsWith("--")) throw new Error(`unknown option '${arg}'`);
    else expression.push(arg);
  }
  return { expression: expression.join(" "), options };
}
function optionNumber(options: Map<string, string>, name: string, fallback: number): number {
  const source = options.get(name);
  const value = source === undefined ? fallback : evaluateMath(source, { ans: lastMathAnswer });
  if (!Number.isFinite(value)) throw new Error(`${name} must be finite`);
  return value;
}
function calcCommand(args: string[]): void {
  try {
    const parsed = mathArguments(args);
    const precision = optionNumber(parsed.options, "--precision", mathConfig.precision);
    const value = evaluateMath(parsed.expression, { ans: lastMathAnswer });
    lastMathAnswer = value;
    addParts([span("= ", "term-result-label"), span(formatMath(value, precision), "term-math-value")]);
  } catch (error) {
    appendLine(`calc: ${(error as Error).message}`, "term-line term-error");
  }
}
function solveCommand(args: string[]): void {
  try {
    const parsed = mathArguments(args);
    const separator = parsed.expression.indexOf("=");
    const left = separator >= 0 ? parsed.expression.slice(0, separator) : parsed.expression;
    const right = separator >= 0 ? parsed.expression.slice(separator + 1) : "0";
    const from = optionNumber(parsed.options, "--from", mathConfig.solve.from);
    const to = optionNumber(parsed.options, "--to", mathConfig.solve.to);
    if (!(from < to)) throw new Error("--from must be smaller than --to");
    const leftExpression = compileMath(left, ["x", "ans"]);
    const rightExpression = compileMath(right, ["x", "ans"]);
    const fn = (x: number): number =>
      leftExpression.evaluate({ x, ans: lastMathAnswer }) -
      rightExpression.evaluate({ x, ans: lastMathAnswer });
    const roots: number[] = [];
    const pushRoot = (value: number): void => {
      if (
        Number.isFinite(value) &&
        !roots.some(
          (root) =>
            Math.abs(root - value) <
            Math.max(mathConfig.solve.zeroTolerance, (to - from) / mathConfig.solve.mergeDivisor),
        )
      )
        roots.push(value);
    };
    const steps = mathConfig.solve.steps;
    let x0 = from;
    let y0 = fn(x0);
    if (Math.abs(y0) < mathConfig.solve.zeroTolerance) pushRoot(x0);
    for (let step = 1; step <= steps; step += 1) {
      const x1 = from + ((to - from) * step) / steps;
      const y1 = fn(x1);
      if (Number.isFinite(y1) && Math.abs(y1) < mathConfig.solve.zeroTolerance) pushRoot(x1);
      if (Number.isFinite(y0) && Number.isFinite(y1) && y0 * y1 < 0) {
        let low = x0;
        let high = x1;
        let lowValue = y0;
        for (let iteration = 0; iteration < mathConfig.solve.iterations; iteration += 1) {
          const middle = (low + high) / 2;
          const middleValue = fn(middle);
          if (lowValue * middleValue <= 0) high = middle;
          else {
            low = middle;
            lowValue = middleValue;
          }
        }
        const root = (low + high) / 2;
        if (Math.abs(fn(root)) < mathConfig.solve.rootTolerance) pushRoot(root);
      }
      x0 = x1;
      y0 = y1;
    }
    roots.sort((a, b) => a - b);
    if (roots.length === 1) lastMathAnswer = roots[0];
    appendLine(`${left.trim()} = ${right.trim()}`, "term-line term-strong");
    appendLine(
      roots.length
        ? `x = ${roots.map((root) => formatMath(root)).join(", ")}`
        : say(
            `区间 [${formatMath(from)}, ${formatMath(to)}] 内未找到实根`,
            `no real roots found in [${formatMath(from)}, ${formatMath(to)}]`,
            `区間 [${formatMath(from)}, ${formatMath(to)}] に実根がありません`,
          ),
      roots.length ? "term-line term-math-value" : "term-line term-dim",
    );
  } catch (error) {
    appendLine(`solve: ${(error as Error).message}`, "term-line term-error");
  }
}
function plotCommand(args: string[]): void {
  try {
    const parsed = mathArguments(args);
    const from = optionNumber(parsed.options, "--from", mathConfig.plot.from);
    const to = optionNumber(parsed.options, "--to", mathConfig.plot.to);
    const availableWidth = Math.floor(Math.max(24, output.clientWidth) / mathConfig.plot.cellWidthPx);
    const width = Math.max(
      mathConfig.plot.minWidth,
      Math.min(
        mathConfig.plot.maxWidth,
        Math.round(optionNumber(parsed.options, "--width", Math.min(mathConfig.plot.width, availableWidth))),
      ),
    );
    const height = Math.max(
      mathConfig.plot.minHeight,
      Math.min(
        mathConfig.plot.maxHeight,
        Math.round(optionNumber(parsed.options, "--height", mathConfig.plot.height)),
      ),
    );
    if (!parsed.expression || !(from < to)) throw new Error("expression and a valid x range are required");
    const compiled = compileMath(parsed.expression, ["x", "ans"]);
    const samples = Array.from({ length: width }, (_, column) =>
      compiled.evaluate({ x: from + ((to - from) * column) / (width - 1), ans: lastMathAnswer }),
    );
    const finite = samples.filter(Number.isFinite).sort((a, b) => a - b);
    if (!finite.length) throw new Error("expression has no finite values in this range");
    let yMin = finite[Math.floor((finite.length - 1) * mathConfig.plot.lowerQuantile)];
    let yMax = finite[Math.ceil((finite.length - 1) * mathConfig.plot.upperQuantile)];
    if (yMin === yMax) {
      yMin -= 1;
      yMax += 1;
    }
    const grid = Array.from({ length: height }, () => Array.from({ length: width }, () => " "));
    const xAxis = yMin <= 0 && yMax >= 0 ? Math.round((yMax / (yMax - yMin)) * (height - 1)) : -1;
    const yAxis = from <= 0 && to >= 0 ? Math.round((-from / (to - from)) * (width - 1)) : -1;
    if (xAxis >= 0) for (let column = 0; column < width; column += 1) grid[xAxis][column] = "─";
    if (yAxis >= 0) for (let row = 0; row < height; row += 1) grid[row][yAxis] = "│";
    if (xAxis >= 0 && yAxis >= 0) grid[xAxis][yAxis] = "┼";
    samples.forEach((value, column) => {
      if (!Number.isFinite(value) || value < yMin || value > yMax) return;
      const row = Math.round(((yMax - value) / (yMax - yMin)) * (height - 1));
      grid[row][column] = "•";
    });
    appendLine(`f(x) = ${parsed.expression}`, "term-line term-strong");
    appendPlotGrid(grid, from, to, yMin, yMax);
    const rejected = samples.length - finite.length;
    appendLine(
      `viewport=${width}×${height}  finite=${finite.length}/${samples.length}${rejected ? `  domain-clipped=${rejected}` : ""}`,
      "term-line term-dim",
    );
  } catch (error) {
    appendLine(`plot: ${(error as Error).message}`, "term-line term-error");
  }
}

function integrateCommand(args: string[]): void {
  try {
    const parsed = mathArguments(args);
    if (!parsed.options.has("--from") || !parsed.options.has("--to"))
      throw new Error("--from and --to are required");
    const from = optionNumber(parsed.options, "--from", 0);
    const to = optionNumber(parsed.options, "--to", 1);
    const steps = optionNumber(parsed.options, "--steps", mathConfig.integration.steps);
    if (!parsed.expression || from === to)
      throw new Error("expression and a non-empty interval are required");
    const compiled = compileMath(parsed.expression, ["x", "ans"]);
    const value = integrateMath((x) => compiled.evaluate({ x, ans: lastMathAnswer }), from, to, steps);
    lastMathAnswer = value;
    appendLine(`∫[${formatMath(from)}, ${formatMath(to)}] ${parsed.expression} dx`, "term-line term-strong");
    addParts([
      span("= ", "term-result-label"),
      span(formatMath(value), "term-math-value"),
      span(
        `  Simpson n=${Math.max(mathConfig.integration.minSteps, Math.min(mathConfig.integration.maxSteps, Math.round(steps / 2) * 2))}`,
        "term-dim",
      ),
    ]);
  } catch (error) {
    appendLine(`integrate: ${(error as Error).message}`, "term-line term-error");
  }
}

function diffCommand(args: string[]): void {
  try {
    const parsed = mathArguments(args);
    if (!parsed.options.has("--at")) throw new Error("--at is required");
    const at = optionNumber(parsed.options, "--at", 0);
    const order = optionNumber(parsed.options, "--order", 1);
    if (!parsed.expression) throw new Error("expression is required");
    const compiled = compileMath(parsed.expression, ["x", "ans"]);
    const value = differentiateMath((x) => compiled.evaluate({ x, ans: lastMathAnswer }), at, order);
    lastMathAnswer = value;
    appendLine(
      `d${order === 2 ? "²" : ""}/dx${order === 2 ? "²" : ""} ${parsed.expression}  @ x=${formatMath(at)}`,
      "term-line term-strong",
    );
    addParts([span("= ", "term-result-label"), span(formatMath(value), "term-math-value")]);
  } catch (error) {
    appendLine(`diff: ${(error as Error).message}`, "term-line term-error");
  }
}

async function infoMdCommand(args: string[]): Promise<void> {
  if (
    args.length > 1 ||
    (args[0] && (!/^[^/\\]+\.(md|markdown)$/iu.test(args[0]) || args[0].startsWith("-")))
  ) {
    usageError(
      "info-md",
      `${args[0] ?? ""}: ${say("需要一个 .md 文件名", "expects a .md filename", ".md ファイル名が必要です")}`,
    );
    return;
  }
  try {
    if (!portalOptionalReady("info")) appendLine("info-md: 正在准备编辑器…", "term-line term-dim");
    await infoMd?.open(args[0]);
  } catch (error) {
    appendLine(`info-md: ${error instanceof Error ? error.message : error}`, "term-line term-error");
  }
}

async function toyCommand(args: string[]): Promise<void> {
  try {
    if (!portalOptionalReady("toy")) appendLine("simula: 正在准备运行时…", "term-line term-dim");
    await toys.command(args);
  } catch (error) {
    const message = `simula: ${error instanceof Error ? error.message : String(error)}`;
    toys.notify(message);
    if (!toys.hasActive()) appendLine(message, "term-line term-error");
  }
}

function helpCommand(args: string[]): void {
  const topic = args.find((arg) => !arg.startsWith("-"));
  const verbose = args.some((arg) => arg === "--verbose" || /^-[ev]*v[ev]*$/u.test(arg));
  const examples = args.some((arg) => arg === "--examples" || /^-[ev]*e[ev]*$/u.test(arg));
  if (topic) printManual(topic.toLowerCase());
  else printHelp(verbose, examples);
}

function cdCommand(args: string[]): void {
  if (args.length > 1) {
    usageError("cd", say("参数过多", "too many arguments", "引数が多すぎます"));
    return;
  }
  const rawTarget = args[0] ?? PORTAL_HOME;
  if (rawTarget === "-") {
    [cwd, previousCwd] = [previousCwd, cwd];
    cwd = recoverVirtualCwd(cwd, systems);
    cwdNode.textContent = cwd;
    appendLine(cwd);
    return;
  }
  const target = resolveVirtualDirectory(rawTarget, cwd, systems);
  if (!target) {
    appendLine(
      say(
        `cd: ${rawTarget}: 目录不存在`,
        `cd: ${rawTarget}: no such directory`,
        `cd: ${rawTarget}: ディレクトリがありません`,
      ),
      "term-line term-error",
    );
    return;
  }
  previousCwd = cwd;
  cwd = target;
  cwdNode.textContent = cwd;
}

function lsCommand(args: string[]): void {
  const optionArgs = args.filter((arg) => arg.startsWith("-"));
  const unknownOption = optionArgs.find(
    (arg) => arg !== "--all" && arg !== "--long" && !/^-[alR]+$/u.test(arg),
  );
  if (unknownOption) {
    usageError("ls", `${unknownOption}: ${say("未知选项", "unknown option", "不明なオプション")}`);
    return;
  }
  const paths = args.filter((arg) => !arg.startsWith("-"));
  if (paths.length > 1) {
    usageError("ls", say("一次只能指定一个路径", "specify one path at a time", "パスを一つ指定してください"));
    return;
  }
  const long = optionArgs.some((arg) => arg === "--long" || arg.includes("l"));
  const recursive = optionArgs.some((arg) => arg.includes("R"));
  const target = paths[0] ?? cwd;
  const path = resolveVirtualDirectory(target, cwd, systems);
  if (!path) {
    const file = resolveVirtualFile(target, cwd, systems);
    if (!file) {
      appendLine(
        say(
          `ls: 无法访问 “${target}”：路径不存在`,
          `ls: cannot access '${target}': no such file or directory`,
          `ls: '${target}' にアクセスできません: パスがありません`,
        ),
        "term-line term-error",
      );
      return;
    }
    // 场景文件的存在性只有存储知道，所以这里要问一次，否则 `ls scenes/没写过的.json` 会假装成功。
    if (file.type === "scene") {
      const name = scenePathName(file.path);
      if (name === null || sceneStore.read(name) === null) {
        appendLine(
          say(
            `ls: 无法访问 “${target}”：路径不存在`,
            `ls: cannot access '${target}': no such file or directory`,
            `ls: '${target}' にアクセスできません: パスがありません`,
          ),
          "term-line term-error",
        );
        return;
      }
      appendLine(`${name}.json`);
      return;
    }
    const document = file.type === "document" ? resolveDocument(file.path)[0] : null;
    const label = file.path.slice(file.path.lastIndexOf("/") + 1);
    if (document && long) listDocumentRows([document.doc]);
    else if (document) addParts([link(label, document.doc.url)]);
    else appendLine(label);
    return;
  }
  // 递归时不再走下面按目录类型分派的表格输出：listRecursive 从这一段起逐目录打印。
  if (recursive) {
    listRecursive(path, long);
    return;
  }
  /* 目录层级不再逐级枚举：静态层（home/usr）与挂载点派生的分组层用同一条子目录
     规则，集合目录本身列文档。 */
  if (path === PORTAL_HOME) {
    listHome(long);
    return;
  }
  if (path === SCENE_DIRECTORY) {
    listScenes(long);
    return;
  }
  if (path === DOC_ROOT) {
    listSystems();
    return;
  }
  const system = systems.find((item) => systemPath(item) === path);
  if (system) {
    listDocuments(system, system.documents, long);
    return;
  }
  const children = childDirectories(path, systems);
  if (children.length) {
    appendLine(children.map((name) => `${name}/`).join("  "), "term-line ansi-cyan");
    return;
  }
  appendLine(
    say(
      `ls: 无法访问 “${target}”：路径不存在`,
      `ls: cannot access '${target}': no such file or directory`,
      `ls: '${target}' にアクセスできません: パスがありません`,
    ),
    "term-line term-error",
  );
}

/* ---------- tree ----------
   `ls` 到文档为止，`find` 只按名字搜，章节结构此前没有任何命令能看。树把它一次
   摊开：目录 → 文档 → 章节。规则只有一条 —— **显示给定路径里的东西**：给目录就
   列目录，给文档就列它的章节，不给就看整个挂载点。 */

/* 单次输出的行预算。终端对输出节点数有硬上限，且超了是从**头部**丢弃，正好丢掉
   树根；留出余量自己收住，并在末尾如实说还有多少行没显示。 */
const TREE_LINE_BUDGET = Math.floor(SHELL_LIMITS.outputNodes * 0.4);

/** 目录子树：集合目录挂文档，文档挂章节；中间层挂子目录。 */
function treeNodes(path: string, projection: TreeProjection): TreeNode[] | null {
  const system = systems.find((item) => systemPath(item) === path);
  if (system)
    return system.documents.map((doc) => ({
      label: doc.id,
      children: outlineToTree(outlineFor(projection, system.collection, doc.id)),
    }));
  const children = childDirectories(path, systems);
  if (!children.length) return null;
  return children.map((name) => ({
    label: `${name}/`,
    children: treeNodes(`${path}/${name}`, projection) ?? [],
  }));
}

async function treeCommand(args: string[]): Promise<void> {
  let depthLimit = Number.POSITIVE_INFINITY;
  const paths: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    // `-L N` 与合写的 `-LN` 都收，前者是文档里的写法，后者是敲起来顺手的那个。
    const value = arg === "-L" ? (args[index + 1] ?? "") : /^-L(\d+)$/u.exec(arg)?.[1];
    if (value !== undefined) {
      if (!/^\d+$/u.test(value) || Number(value) < 1) {
        usageError(
          "tree",
          `${value || arg}: ${say("需要一个正整数层级", "expects a positive depth", "正の整数の階層が必要です")}`,
        );
        return;
      }
      depthLimit = Number(value);
      if (arg === "-L") index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      usageError("tree", `${arg}: ${say("未知选项", "unknown option", "不明なオプション")}`);
      return;
    }
    paths.push(arg);
  }
  if (paths.length > 1) {
    usageError(
      "tree",
      say("一次只能指定一个路径", "specify one path at a time", "パスを一つ指定してください"),
    );
    return;
  }
  const target = paths[0] ?? cwd;
  const directory = resolveVirtualDirectory(target, cwd, systems);
  const file = directory ? null : resolveVirtualFile(target, cwd, systems);
  if (!directory && !file) {
    appendLine(
      say(
        `tree: 无法访问 “${target}”：路径不存在`,
        `tree: cannot access '${target}': no such file or directory`,
        `tree: '${target}' にアクセスできません: パスがありません`,
      ),
      "term-line term-error",
    );
    return;
  }
  try {
    if (!portalOptionalReady("tree")) appendLine("tree: 正在准备文档结构…", "term-line term-dim");
    const projection = decodeTreeProjection(await decodePortalSource("tree"));
    let nodes: TreeNode[] | null;
    if (directory) {
      nodes = treeNodes(directory, projection);
    } else if (file?.type === "document" && file.collection && file.documentId) {
      // 集合与文档 id 由解析器给出，不再拿拼好的路径去反查 —— 那会多一份路径格式事实。
      nodes = outlineToTree(outlineFor(projection, file.collection, file.documentId));
    } else {
      // 工作区文件与场景文件没有章节可言，说出来比给一棵空树好。
      appendLine(
        say(
          `tree: ${target}: 不是文档`,
          `tree: ${target}: not a document`,
          `tree: ${target}: 文書ではありません`,
        ),
        "term-line term-error",
      );
      return;
    }
    if (!nodes || !nodes.length) {
      appendLine(
        say("（没有可显示的条目）", "(nothing to show)", "（表示できる項目がありません）"),
        "term-line term-dim",
      );
      return;
    }
    const { lines, omitted } = layoutTree(nodes, { depthLimit, budget: TREE_LINE_BUDGET });
    for (const { text } of lines) appendLine(text);
    if (omitted)
      appendLine(
        say(
          `…… 还有 ${omitted} 行未显示；用 -L <层级> 收窄，或 tree <路径> 只看一部分`,
          `… ${omitted} more lines; narrow with -L <depth> or tree <path>`,
          `… 残り ${omitted} 行。 -L <階層> か tree <パス> で絞り込めます`,
        ),
        "term-line term-dim",
      );
  } catch (error) {
    appendLine(`tree: ${error instanceof Error ? error.message : String(error)}`, "term-line term-error");
  }
}

type CommandHandler = (args: string[]) => void | Promise<void>;

/* ---------- 工作区里的写命令 ----------
   只认 `${PORTAL_HOME}/scenes/*.json`：`scenePathName` 非 null 就是可写，其余路径一律
   「只读」。判据是路径本身，所以加命令时不会有人忘了补名单，也不会有人误开了文档树。 */

function listScenes(long: boolean): void {
  const scenes = sceneStore.list();
  if (!long) {
    appendLine(scenes.map((scene) => `${scene.name}.json`).join("  "), "term-line ansi-cyan");
    return;
  }
  appendTable(
    [
      [{ text: "FILE" }, { text: "BYTES" }, { text: "UPDATED" }],
      ...scenes.map((scene) => [
        { text: `${scene.name}.json`, className: "ansi-cyan" },
        { text: String(new TextEncoder().encode(scene.text).length) },
        { text: scene.updatedAt ? new Date(scene.updatedAt).toLocaleString() : "—" },
      ]),
    ],
    [1, 2],
  );
}

/** 参数 → 场景名；不是场景目录下的合法文件名就报错并返回 null。 */
function sceneArgument(command: string, value: string): string | null {
  const name = scenePathName(normalizePath(value));
  if (name) return name;
  appendLine(
    `${command}: ${value}: ${say(`只读；可写的是 ${SCENE_DIRECTORY}/*.json`, `read-only; only ${SCENE_DIRECTORY}/*.json is writable`, `読み取り専用です。書き込めるのは ${SCENE_DIRECTORY}/*.json だけです`)}`,
    "term-line term-error",
  );
  return null;
}

function noOption(command: PortalCommandName, args: string[]): boolean {
  const unknown = args.find((arg) => arg.startsWith("-"));
  if (!unknown) return false;
  usageError(command, `${unknown}: ${say("未知选项", "unknown option", "不明なオプション")}`);
  return true;
}

function catCommand(args: string[]): void {
  if (noOption("cat", args)) return;
  if (!args.length) {
    appendLine(
      `cat: ${say("缺少文件名", "missing file operand", "ファイル名を指定してください")}`,
      "term-line term-error",
    );
    return;
  }
  for (const arg of args) {
    const path = normalizePath(arg);
    const name = scenePathName(path);
    if (name) {
      const text = sceneStore.read(name);
      if (text === null) {
        appendLine(
          `cat: ${arg}: ${say("没有这个文件", "no such file", "そのファイルはありません")}`,
          "term-line term-error",
        );
        continue;
      }
      appendPre(text.replace(/\n$/u, ""), "term-pre");
      continue;
    }
    if (path === `${PORTAL_HOME}/notes.txt` || path === `${PORTAL_HOME}/bookmarks.txt`) {
      const lines = path.endsWith("notes.txt")
        ? state.notes
        : state.bookmarks.map((bookmark) => `${bookmark.title}  ${bookmark.url}`);
      lines.forEach((line) => appendLine(line));
      continue;
    }
    /* 文档是生成出来的页面，不是文本文件 —— 说清楚该用什么打开，比吐一屏标记有用。 */
    const message =
      resolveVirtualFile(arg, cwd, systems)?.type === "document"
        ? say(
            "文档是页面，用 xdg-open 打开",
            "documents are pages; open one with xdg-open",
            "文書はページです。xdg-open で開いてください",
          )
        : say("没有这个文件", "no such file", "そのファイルはありません");
    appendLine(`cat: ${arg}: ${message}`, "term-line term-error");
  }
}

function rmCommand(args: string[]): void {
  if (noOption("rm", args)) return;
  if (!args.length) {
    appendLine(
      `rm: ${say("缺少文件名", "missing file operand", "ファイル名を指定してください")}`,
      "term-line term-error",
    );
    return;
  }
  for (const arg of args) {
    const name = sceneArgument("rm", arg);
    if (!name) continue;
    if (!sceneStore.remove(name)) {
      appendLine(
        `rm: ${arg}: ${say("没有这个文件", "no such file", "そのファイルはありません")}`,
        "term-line term-error",
      );
      continue;
    }
    /* 删掉正在被 `--scene` 用的那个文件，下次启动就是「场景文件不见了」——
       这里没有更强的联动（渲染中的画面不该因为一次 shell 操作就换掉）。 */
    appendLine(`rm: ${arg}`);
  }
}

/** `cp` / `mv` 共用一条：都是「把场景原文写到另一个名字下」，区别只在源是否留下。 */
function transferCommand(command: "cp" | "mv", args: string[]): void {
  if (noOption(command, args)) return;
  const sources = args;
  if (sources.length !== 2) {
    usageError(
      command,
      say(`需要 SOURCE 与 DEST 两个文件名`, `expects SOURCE and DEST`, `SOURCE と DEST の二つが必要です`),
    );
    return;
  }
  const [from, to] = sources;
  const source = sceneArgument(command, from);
  const target = sceneArgument(command, to);
  if (!source || !target) return;
  const text = sceneStore.read(source);
  if (text === null) {
    appendLine(
      `${command}: ${from}: ${say("没有这个文件", "no such file", "そのファイルはありません")}`,
      "term-line term-error",
    );
    return;
  }
  // `cp` 覆盖已有文件是它的正常语义（不是 `-i` 的场合），静默覆盖即可。
  sceneStore.write(target, text);
  if (command === "mv") sceneStore.remove(source);
  appendLine(`${from} -> ${to}`);
}

function exitTerminal(args: string[]): void {
  if (args.length) {
    appendLine("usage: exit", "term-line term-error");
    return;
  }
  if (window.parent !== window && new URLSearchParams(location.search).get("reader-terminal") === "1") {
    window.parent.postMessage("airi:terminal-exit", window.origin === "null" ? "*" : window.origin);
    return;
  }
  if (portalProfile.exitHref) {
    location.assign(portalProfile.exitHref);
    return;
  }
  if (window.parent === window) window.close();
  setTimeout(() => {
    if (!window.closed)
      appendLine(
        say("请手动关闭此标签页。", "Close this tab manually.", "このタブを手動で閉じてください。"),
        "term-line term-dim",
      );
  }, 0);
}

const builtinHandlers: Record<BuiltinCommandName, CommandHandler> = {
  simula: toyCommand,
  "info-md": infoMdCommand,
  help: helpCommand,
  env: environmentCommand,
  cd: cdCommand,
  ls: lsCommand,
  cat: catCommand,
  rm: rmCommand,
  cp: (args) => transferCommand("cp", args),
  mv: (args) => transferCommand("mv", args),
  find: findMatches,
  tree: treeCommand,
  "xdg-open": openTargets,
  calc: calcCommand,
  solve: solveCommand,
  plot: plotCommand,
  integrate: integrateCommand,
  diff: diffCommand,
  bookmark: bookmarkCommand,
  note: noteCommand,
  copy: copyCommand,
  export: exportCommand,
  session: sessionCommand,
  theme: themeCommand,
  font: fontCommand,
  lang: langCommand,
  clear: clearOutput,
  exit: exitTerminal,
  reset: () => {
    cwd = DOC_ROOT;
    previousCwd = DOC_ROOT;
    cwdNode.textContent = cwd;
    clearOutput();
    printBanner();
  },
};

function appendProgramOutput(node: HTMLElement) {
  const following = scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2;
  appendOutput(node);
  if (following) scroll.scrollTop = scroll.scrollHeight;
}
const commandHandlers = new Map<string, CommandHandler>(Object.entries(builtinHandlers));
for (const command of SITE_COMMANDS)
  commandHandlers.set(command.name, async (args) => {
    const program = await command.run(args, appendProgramOutput, () => startContact("command"));
    if (program) setForeground(program);
  });

async function execute(command: string): Promise<void> {
  if (portalProfile.catalog) {
    cwd = recoverVirtualCwd(cwd, systems);
    cwdNode.textContent = cwd;
  }
  let args: string[];
  try {
    args = tokenizeCommand(command);
  } catch (error) {
    const message =
      error instanceof ShellSyntaxError
        ? error.message
        : say("无法解析命令", "unable to parse command", "コマンドを解析できません");
    appendLine(
      `${portalProfile.title}: ${say("语法错误", "syntax error", "構文エラー")}: ${message}`,
      "term-line term-error",
    );
    return;
  }
  if (foreground) {
    if (!foreground.execute(args)) {
      stopContact();
      setForeground();
    }
    return;
  }
  const name = (args.shift() ?? "").toLowerCase();
  if (!name) return;
  if (portalProfile.catalog && reservedCommands.has(name)) {
    appendLine(
      `${name}: ${say(`只读挂载；可写的是 ${SCENE_DIRECTORY}`, `read-only mount; ${SCENE_DIRECTORY} is writable`, `読み取り専用です。書き込めるのは ${SCENE_DIRECTORY} だけです`)}`,
      "term-line term-error",
    );
    return;
  }
  const handler = isPortalCommand(name) ? commandHandlers.get(name) : null;
  /* `-h` / `--help` 在分派器上统一发放：判据是「参数里有它」，不是一份认它的命令名单 ——
     新命令自动获得，没人会漏写。两个例外都有各自的理由：`help` 自己已经用 -v/-e 表达别的
     意思；`simula` 的帮助有第二层（实验与子命令），得由玩具那层按动词渲染，
     `simula snapshot -h` 才不会被这一句吞成总览。 */
  if (
    handler &&
    name !== "help" &&
    name !== "simula" &&
    args.some((arg) => arg === "-h" || arg === "--help")
  ) {
    printManual(name);
    return;
  }
  if (["cd", "ls", "find", "tree", "xdg-open", "bookmark", "copy"].includes(name)) {
    for (const arg of args) {
      /* 别名可以带 `/`（`team/review`），所以逐段收缩着查冲突表 —— 与解析时用的是
         同一条规则，只看第一段会漏掉多段的冲突别名。 */
      const parts = arg
        .replace(/\.(?:html|md)$/iu, "")
        .replace(/^\/+/u, "")
        .split("/")
        .filter(Boolean);
      let owners: string[] | undefined;
      for (let take = parts.length; take >= 1 && !owners; take -= 1)
        owners = aliasConflicts.get(parts.slice(0, take).join("/").toLowerCase());
      if (owners) {
        appendLine(
          `${name}: ${arg}: ${say("名称不唯一，请使用完整路径", "ambiguous name; use a full path", "名前が一意ではありません。完全なパスを指定してください")}`,
          "term-line term-error",
        );
        owners.forEach((owner) =>
          appendLine(systemPath(systems.find((system) => system.collection === owner)!)),
        );
        return;
      }
    }
  }
  if (handler) await handler(args);
  else {
    appendLine(
      `${name}: ${say("未找到命令", "command not found", "コマンドが見つかりません")}`,
      "term-line term-error",
    );
    appendLine(
      say(
        "输入 help 查看可用命令。",
        "Run help to list available commands.",
        "help で利用可能なコマンドを確認してください。",
      ),
      "term-line term-dim",
    );
  }
}

const commandAssist = new CommandAssist();
function completionCandidates(value: string): Completion[] {
  if (foreground) {
    const token = completionToken(value, input.selectionStart ?? value.length);
    const first = token.index === 0;
    const values = first
      ? Object.keys(foreground.verbs)
      : token.index === 1
        ? (foreground.arguments?.(token.tokens[0]?.value) ?? [])
        : [];
    return values
      .filter((word) => word.startsWith(token.current.toLowerCase()))
      .map((word) => ({
        value: word,
        kind: first ? "cmd" : "arg",
        description: first ? foreground!.verbs[word] : "",
      }));
  }
  return portalCompletionCandidates(value, input.selectionStart ?? value.length, {
    cwd,
    locale,
    systems,
    intro,
    scenes: portalProfile.catalog ? sceneStore.list().map((scene) => `${scene.name}.json`) : [],
  });
}
function replaceCurrentToken(replacement: string): void {
  const cursor = input.selectionStart ?? input.value.length;
  const result = commandAssist.accept(input.value, cursor, { value: replacement, description: "" });
  input.value = result.value;
  input.setSelectionRange(result.cursor, result.cursor);
  closeCompletions();
  renderInput();
}
/* 只为 DOM 成本封顶，与「可见行数」无关：`candidateCount` 决定框开多高，不决定有多少候选。
   以前这里按 `candidateCount` 截断，于是第 9 个候选永远够不到，方向键只在 8 项里绕圈。 */
const COMPLETION_MAX = 400;
/**
 * 「上面/下面还有多少条」写在边框线上。滚动条也会出现，但它被主题压得很细，
 * 而且──跟其它输出挤在一起时根本看不见。N 按**整行**算，半行露着的算可见。
 */
function updateCompletionIndicator(): void {
  if (completionPager.hidden) return;
  const top = completionGrid.scrollTop;
  const bottom = top + completionGrid.clientHeight;
  let above = 0,
    below = 0;
  for (const row of completionGrid.children) {
    const element = row as HTMLElement;
    if (element.offsetTop + element.offsetHeight <= top + 1) above += 1;
    else if (element.offsetTop >= bottom - 1) below += 1;
  }
  completionRuleTop.textContent = `${above ? `▲ ${above} ` : ""}${completionRules.top}`;
  completionRuleBottom.textContent = `${below ? `▼ ${below} ` : ""}${completionRules.bottom}`;
}
function renderCompletions(allItems: Completion[]): void {
  const items = allItems.slice(0, COMPLETION_MAX);
  commandAssist.items = items;
  commandAssist.open = !!items.length;
  completions = items;
  completionIndex = Math.min(completionIndex, Math.max(0, items.length - 1));
  completionGrid.replaceChildren();
  if (!items.length) {
    completionPager.hidden = true;
    return;
  }
  items.forEach((item, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `completion-item${index === completionIndex ? " selected" : ""}`;
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(index === completionIndex));
    const rails = [span("│", "completion-rail"), span("│", "completion-rail")];
    rails.forEach((rail) => rail.setAttribute("aria-hidden", "true"));
    button.append(
      rails[0],
      span(item.value, "completion-label"),
      span(item.description, "completion-description"),
      rails[1],
    );
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => replaceCurrentToken(item.value));
    completionGrid.append(button);
  });
  completionPager.hidden = false;
  updateCompletionIndicator();
}
function closeCompletions(suppress = false): void {
  commandAssist.close();
  completions = [];
  completionIndex = 0;
  predictionSuppressed = suppress;
  completionPager.hidden = true;
  completionGrid.replaceChildren();
}
function moveCompletion(direction: -1 | 1): void {
  if (!completions.length) return;
  commandAssist.index = completionIndex;
  commandAssist.move(direction);
  completionIndex = commandAssist.index;
  renderInput();
  completionGrid.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  updateCompletionIndicator();
}
function completeInput(): void {
  const candidates = completionCandidates(input.value);
  if (!candidates.length) return;
  if (candidates.length === 1) {
    replaceCurrentToken(candidates[0].value);
    return;
  }
  const prefix = longestCommonPrefix(candidates.map((item) => item.value));
  const current = completionToken(input.value, input.selectionStart ?? input.value.length).current;
  if (prefix.length > current.length) replaceCurrentToken(prefix);
  else renderCompletions(candidates);
}
function bestSuggestion(value: string, candidates: Completion[]): string {
  commandAssist.items = candidates;
  commandAssist.index = completionIndex;
  return commandAssist.predict(
    value,
    input.selectionStart ?? value.length,
    history.filter((entry) => currentCommands().includes(tokenized(entry)[0]?.toLowerCase() || "")),
  );
}
function currentToken(): string {
  return completionToken(input.value, input.selectionStart ?? input.value.length).current;
}
function renderInput(): void {
  const value = input.value;
  const tokens = value.match(/(?:"[^"]*"|'[^']*'|\S+|\s+)/gu) ?? [];
  const name = tokenized(value)[0]?.toLowerCase() ?? "";
  const names = currentCommands();
  const known =
    !name || names.includes(name) || (!foreground && (reservedCommands.has(name) || name === "sudo"));
  const partial = names.some((command) => command.startsWith(name));
  paint.replaceChildren();
  let firstWord = true;
  for (const token of tokens) {
    if (/^\s+$/u.test(token)) paint.append(document.createTextNode(token));
    else if (firstWord) {
      paint.append(span(token, `paint-command${known || partial ? "" : " invalid"}`));
      firstWord = false;
    } else if (token === ">" || token === "|" || token === "&&") paint.append(span(token, "paint-operator"));
    else if (token.startsWith("-")) paint.append(span(token, "paint-option"));
    else if (token.startsWith("/") || token.startsWith("./") || token.startsWith("../"))
      paint.append(span(token, "paint-path"));
    else paint.append(span(token, "paint-string"));
  }
  const candidates = completionCandidates(value);
  suggestion = bestSuggestion(value, candidates);
  if (suggestion) paint.append(span(suggestion, "paint-suggestion"));
  paint.style.transform = `translateX(${-input.scrollLeft}px)`;
  const exactCommand =
    !/\s$/u.test(value) && tokenized(value).length === 1 && names.includes(value.trim().toLowerCase());
  const exactOnly =
    candidates.length === 1 && candidates[0].value.toLowerCase() === currentToken().toLowerCase();
  if (!predictionSuppressed && value.trim() && !exactCommand && !exactOnly && candidates.length)
    renderCompletions(candidates);
  else if (!predictionSuppressed) closeCompletions();
}

let commandQueue = Promise.resolve();
form.addEventListener("submit", (event) => {
  event.preventDefault();
  const command = input.value.trim();
  if (!command) return;
  finishLogin?.();
  input.value = "";
  closeCompletions();
  renderInput();
  const job = commandQueue.then(() => {
    echoHistory(command);
    history = boundedHistory(history, command);
    historyIndex = history.length;
    draft = "";
    return execute(command);
  });
  commandQueue = job.catch(() => {});
  void job
    .catch((error) => appendLine(`docsh: ${String(error)}`, "term-line term-error"))
    .finally(() => {
      updateChrome();
      if (!infoMd?.isActive() && !toys.hasActive() && !toys.isEditingSceneFile()) {
        scrollToPrompt();
        input.focus({ preventScroll: true });
      }
    });
});
input.addEventListener("input", (event) => {
  if ((event as InputEvent).isComposing) return;
  predictionSuppressed = false;
  renderInput();
});
input.addEventListener("scroll", renderInput);
input.addEventListener("compositionstart", () => closeCompletions(true));
input.addEventListener("compositionend", () => {
  predictionSuppressed = false;
  renderInput();
});
/* 滚轮也能翻候选；滚动后「上下还剩几条」得跟着改。 */
completionGrid.addEventListener("scroll", updateCompletionIndicator, { passive: true });
function handlePromptKey(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Tab") {
    if (event.shiftKey) {
      closeCompletions(true);
      return;
    }
    event.preventDefault();
    if (completions.length) replaceCurrentToken(completions[completionIndex].value);
    else completeInput();
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    if (completions.length) {
      moveCompletion(-1);
      return;
    }
    if (historyIndex === history.length) draft = input.value;
    historyIndex = Math.max(0, historyIndex - 1);
    input.value = history[historyIndex] ?? draft;
    input.setSelectionRange(input.value.length, input.value.length);
    renderInput();
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    if (completions.length) {
      moveCompletion(1);
      return;
    }
    historyIndex = Math.min(history.length, historyIndex + 1);
    input.value = historyIndex === history.length ? draft : (history[historyIndex] ?? "");
    input.setSelectionRange(input.value.length, input.value.length);
    renderInput();
    return;
  }
  if (event.key === "ArrowRight" && suggestion && input.selectionStart === input.value.length) {
    event.preventDefault();
    input.value += suggestion;
    input.setSelectionRange(input.value.length, input.value.length);
    renderInput();
  }
  if (
    event.key === "ArrowRight" &&
    !suggestion &&
    completions.length &&
    input.selectionStart === input.value.length
  ) {
    event.preventDefault();
    replaceCurrentToken(completions[completionIndex].value);
  }
  if (event.key === "Escape") {
    closeCompletions(true);
  }
}
input.addEventListener("keydown", handlePromptKey);
/* 应用接管屏幕期间外壳一律不接键：此时 `#terminal-input` 是隐藏的，输入捕获层把焦点
   抢回来就会让卡片刚拿到的键盘瞬间丢失；而外壳自己的 Ctrl+L/Ctrl+C 也会去动用户退出后
   才要看的输出。判据用 `hasActive()` —— 只要实验还在跑，屏幕就归它。 */
const focusTerminalOnDesktop = installTerminalInputCapture(input, () =>
  Boolean(infoMd?.isActive() || toys.hasActive() || toys.isEditingSceneFile()),
);
document.addEventListener("keydown", (event) => {
  if (infoMd?.isActive() || toys.isEditingSceneFile()) return;
  if (toys.key(event)) return;
  if (toys.hasActive()) return;
  if (event.isComposing || event.keyCode === 229) return;
  const target = event.target as HTMLElement | null;
  if (
    target !== input &&
    (target?.isContentEditable || target?.closest('input,textarea,select,[role="textbox"]'))
  )
    return;
  if (
    event.target !== input &&
    document.activeElement === input &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey
  ) {
    handlePromptKey(event);
    if (event.key === "Enter" && !event.defaultPrevented) {
      event.preventDefault();
      form.requestSubmit();
    }
  }
  if (event.ctrlKey || event.metaKey) {
    const selection = window.getSelection();
    const hasPageSelection = hasSelectionRange(selection);
    if (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "l") {
      event.preventDefault();
      clearOutput();
      closeCompletions();
      scrollToPrompt();
    } else if (
      event.key.toLowerCase() === "c" &&
      document.activeElement === input &&
      input.selectionStart === input.selectionEnd &&
      !hasPageSelection
    ) {
      event.preventDefault();
      stopContact();
      terminal.dispatchEvent(new Event("terminal-interrupt", { bubbles: true }));
      echoHistory(`${input.value}^C`);
      input.value = "";
      closeCompletions();
      renderInput();
      scrollToPrompt();
    }
    return;
  }
});
terminal.addEventListener("click", (event) => {
  if (infoMd?.isActive() || toys.hasActive() || toys.isEditingSceneFile()) return;
  if (event instanceof PointerEvent && event.pointerType === "touch") return;
  const target = event.target as HTMLElement;
  if (toys.ownsElement(target)) return;
  if (target.closest("a, button, input, textarea, select")) return;
  const selection = window.getSelection();
  if (hasSelectionRange(selection)) return;
  input.focus({ preventScroll: true });
});

updateChrome();
if (themeValues.includes("disco")) {
  installDiscoEffects(terminal);
  if (portalProfile.discoSeconds) {
    discoExit = document.createElement("button");
    discoExit.type = "button";
    discoExit.className = "terminal-disco-exit";
    discoExit.hidden = true;
    discoExit.addEventListener("click", stopDisco);
    terminal.append(discoExit);
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.isComposing) stopDisco();
    });
    window.addEventListener("pagehide", stopDisco);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) stopDisco();
    });
  }
}
clearOutput();
function startContact(mode: "login" | "command") {
  if (!terminalLogin) return;
  stopContact();
  const session = new AbortController();
  contactSession = session;
  const promptUser = form.querySelector<HTMLElement>(".prompt-user")!;
  const previous = promptUser.textContent;
  promptUser.textContent = "tty0";
  const finish = (monitoring = false) => {
    if (session.signal.aborted) return;
    finishLogin = undefined;
    if (!monitoring) {
      session.abort();
      contactSession = undefined;
    }
    promptUser.textContent = previous;
    updateChrome();
    if (mode === "login") {
      printLogin(false);
      printBanner();
    }
  };
  finishLogin = finish;
  updateChrome();
  terminalLogin(appendOutput, finish, session.signal, mode === "login", true);
}
if (terminalLogin)
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) stopContact();
  });
if (terminalLogin && !readerHost) startContact("login");
else {
  printLogin();
  printBanner();
}
// The server-rendered form must not natively submit while this bundle loads.
input.disabled = false;
const inputMode = document.getElementById("terminal-input-mode");
if (inputMode) inputMode.textContent = "INS";
focusTerminalOnDesktop();
renderInput();

// Keep optional downloads out of ordinary directory browsing. A command
// prefix can warm its runtime while the reader types the remaining arguments.
input.addEventListener("input", (event) => {
  if ((event as InputEvent).isComposing || document.hidden) return;
  const command = input.value.trimStart();
  if (portalProfile.experiments && /^simula\s/iu.test(command)) prefetchPortalOptional("toy");
});
