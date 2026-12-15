import { siteCommands } from "../../shared/terminal/portal-commands";
import { MATH_CONSTANT_NAMES, MATH_FUNCTION_NAMES } from "./portal-math";
import { PORTAL_DOC_ROOT, PORTAL_HOME } from "./portal-filesystem";
export { PORTAL_THEME_NAMES } from "../../shared/terminal/terminal-themes";
import { portalProfile } from "../../../scripts/portal/portal-profile.mjs";

export type PortalLocale = "zh" | "en" | "jp";
export type LocalizedText = Record<PortalLocale, string>;
export type PortalCommandGroup = "catalog" | "math" | "lab" | "workspace" | "shell";
export type CompletionKind = "cmd" | "arg" | "dir" | "path" | "opt";

export type CompletionSeed = {
  value: string;
  kind: CompletionKind;
  description: LocalizedText;
};

export type PortalCommandSpec = {
  name: string;
  usage: string;
  group: PortalCommandGroup;
  description: LocalizedText;
  examples: readonly string[];
  briefOrder?: number;
  commonExamples?: boolean;
  completion?: {
    seeds?: readonly CompletionSeed[];
    commandNames?: boolean;
    locales?: boolean;
    themes?: boolean;
    toys?: boolean;
    mathSymbols?: boolean;
    paths?: {
      documents: boolean;
      homeFiles?: boolean;
      after?: readonly string[];
    };
  };
};

export interface PortalProgram {
  name: string;
  verbs: Readonly<Record<string, string>>;
  arguments?(verb: string): readonly string[];
  /** Returning false closes the foreground program and restores the shell prompt. */
  execute(args: string[]): boolean;
}
export interface SiteCommand extends PortalCommandSpec {
  run(
    args: string[],
    append: (node: HTMLElement) => void,
    connect: () => void,
  ): void | PortalProgram | Promise<void | PortalProgram>;
}
export const SITE_COMMANDS: readonly SiteCommand[] = siteCommands;

const text = (zh: string, en: string, jp: string): LocalizedText => ({ zh, en, jp });
const seed = (value: string, kind: CompletionKind, zh: string, en: string, jp: string): CompletionSeed => ({
  value,
  kind,
  description: text(zh, en, jp),
});
const choices = (
  values: readonly string[],
  zh: string,
  en: string,
  jp: string,
  kind: CompletionKind = "arg",
): CompletionSeed[] => values.map((value) => seed(value, kind, zh, en, jp));

/**
 * Single source of truth for the interactive docs shell. Help, examples,
 * completion and the typed executor table all derive from this registry.
 */
const commandDefinitions = [
  {
    name: "ls",
    usage: "ls [-laR] [PATH]",
    group: "catalog",
    briefOrder: 1,
    commonExamples: true,
    description: text("列出目录内容。", "List directory contents.", "ディレクトリの内容を表示します。"),
    examples: ["ls", "ls core", `ls ${PORTAL_HOME}`],
    completion: {
      seeds: [
        seed("-l", "opt", "长格式", "long format", "詳細表示"),
        seed("-a", "opt", "包含隐藏项", "include hidden entries", "隠し項目を含む"),
        seed("-la", "opt", "长格式并包含隐藏项", "long format with hidden entries", "隠し項目を含む詳細表示"),
        seed("--long", "opt", "长格式", "long format", "詳細表示"),
        seed("--all", "opt", "包含隐藏项", "include hidden entries", "隠し項目を含む"),
        seed(
          "-R",
          "opt",
          "递归列出子目录",
          "list subdirectories recursively",
          "サブディレクトリを再帰的に表示",
        ),
      ],
      paths: { documents: true, homeFiles: true },
    },
  },
  {
    name: "cd",
    usage: "cd [PATH|-]",
    group: "catalog",
    briefOrder: 2,
    description: text(
      "切换目录；- 返回上个目录。",
      "Change directory; - returns to the previous directory.",
      "ディレクトリを変更します。- は前のディレクトリへ戻ります。",
    ),
    examples: ["cd core", `cd ${PORTAL_HOME}`, "cd ..", "cd -"],
    completion: {
      seeds: [seed("-", "arg", "返回上个目录", "previous directory", "前のディレクトリ")],
      paths: { documents: false },
    },
  },
  {
    name: "cat",
    usage: "cat FILE...",
    group: "catalog",
    briefOrder: 3,
    description: text(
      "显示场景文件或工作区文件的内容。",
      "Print scene or workspace file contents.",
      "シーン／ワークスペースファイルの内容を表示します。",
    ),
    examples: ["cat scenes/pool.json", "cat notes.txt"],
    completion: { paths: { documents: true, homeFiles: true } },
  },
  {
    name: "cp",
    usage: "cp SOURCE DEST",
    group: "catalog",
    description: text("复制场景文件。", "Copy a scene file.", "シーンファイルを複製します。"),
    examples: ["cp scenes/cornell.json scenes/mine.json"],
    completion: { paths: { documents: false, homeFiles: true } },
  },
  {
    name: "mv",
    usage: "mv SOURCE DEST",
    group: "catalog",
    description: text("重命名场景文件。", "Rename a scene file.", "シーンファイルの名前を変更します。"),
    examples: ["mv scenes/draft.json scenes/pool.json"],
    completion: { paths: { documents: false, homeFiles: true } },
  },
  {
    name: "rm",
    usage: "rm FILE...",
    group: "catalog",
    description: text("删除场景文件。", "Remove scene files.", "シーンファイルを削除します。"),
    examples: ["rm scenes/old.json"],
    completion: { paths: { documents: false, homeFiles: true } },
  },
  {
    name: "find",
    usage: "find [PATH] [-name GLOB]",
    group: "catalog",
    briefOrder: 4,
    commonExamples: true,
    description: text("按名称查找文档。", "Find documents by name.", "名前で文書を検索します。"),
    examples: [`find ${PORTAL_DOC_ROOT} -name '*gateway*'`, "find core 01"],
    completion: {
      seeds: [seed("-name", "opt", "按名称匹配", "match by name", "名前で一致")],
      paths: { documents: true, homeFiles: true },
    },
  },
  {
    name: "tree",
    usage: "tree [PATH] [-L N]",
    group: "catalog",
    briefOrder: 5,
    description: text(
      "以树形显示文档的章节结构。",
      "Show the section structure of documents as a tree.",
      "文書の節構造をツリー表示します。",
    ),
    examples: ["tree", "tree core", 'tree "core/01-全局地图"', "tree core -L 2"],
    completion: {
      seeds: [seed("-L", "opt", "限制展开层级", "limit tree depth", "展開する階層を制限")],
      paths: { documents: true, homeFiles: true },
    },
  },
  {
    name: "xdg-open",
    usage: "xdg-open [--here|--tab|--background] [TARGET...]",
    group: "catalog",
    briefOrder: 6,
    commonExamples: true,
    description: text(
      "打开文档；默认新开标签页，--here 替换当前页（在阅读器终端标签里即替换阅读器）。省略目标时打开当前目录入口。",
      "Open documents in a new tab by default; --here replaces the current page (the reader, inside its terminal tab). Omit the target to open the current directory entry.",
      "文書を新しいタブで開きます。--here は現在のページ（リーダーの端末タブ内ではリーダー）を置き換えます。対象を省略すると現在のディレクトリの入口を開きます。",
    ),
    examples: portalProfile.catalog
      ? [
          "xdg-open core",
          "xdg-open",
          "xdg-open --here audit",
          "xdg-open core/{01-全局地图,02-全模块巡览}",
          "xdg-open --background all",
        ]
      : ["xdg-open --here", "xdg-open"],
    completion: {
      seeds: [
        seed("--here", "opt", "在当前页打开", "open in this tab", "現在のタブで開く"),
        seed("--tab", "opt", "打开新标签页并切换", "open and focus a new tab", "新しいタブを開いて移動"),
        seed(
          "--background",
          "opt",
          "在后台新标签页打开",
          "open in background tabs",
          "バックグラウンドタブで開く",
        ),
      ],
      paths: { documents: true, homeFiles: true },
    },
  },
  {
    name: "calc",
    usage: "calc EXPRESSION [--precision N]",
    group: "math",
    commonExamples: true,
    description: text("计算表达式。", "Evaluate an expression.", "式を計算します。"),
    examples: ["calc arcsin(0.5)", "calc 2pi + 5!", "calc logn(1024,2)", "calc ans^2 --precision 15"],
    completion: {
      mathSymbols: true,
      seeds: [seed("--precision", "opt", "有效数字位数", "significant digits", "有効数字")],
    },
  },
  {
    name: "solve",
    usage: "solve EQUATION [--from A --to B]",
    group: "math",
    commonExamples: true,
    description: text("求解一元方程。", "Solve a one-variable equation.", "一変数方程式を解きます。"),
    examples: ["solve x^2=2 --from -3 --to 3", "solve sin(x)=0 --from -pi --to pi"],
    completion: {
      mathSymbols: true,
      seeds: [
        seed("--from", "opt", "区间起点", "range start", "区間開始"),
        seed("--to", "opt", "区间终点", "range end", "区間終了"),
      ],
    },
  },
  {
    name: "plot",
    usage: "plot EXPRESSION [--from A --to B] [--width N --height N]",
    group: "math",
    commonExamples: true,
    description: text("绘制函数图。", "Plot a function.", "関数を描画します。"),
    examples: ["plot sin(x) --from -pi --to pi", "plot x^2-4 --from -3 --to 3"],
    completion: {
      mathSymbols: true,
      seeds: [
        seed("--from", "opt", "区间起点", "range start", "区間開始"),
        seed("--to", "opt", "区间终点", "range end", "区間終了"),
        seed("--width", "opt", "绘图列数", "plot columns", "描画列数"),
        seed("--height", "opt", "绘图行数", "plot rows", "描画行数"),
      ],
    },
  },
  {
    name: "integrate",
    usage: "integrate EXPRESSION --from A --to B [--steps N]",
    group: "math",
    description: text("计算定积分。", "Compute a definite integral.", "定積分を計算します。"),
    examples: ["integrate sin(x) --from 0 --to pi", "integrate exp(-x^2) --from -3 --to 3 --steps 8192"],
    completion: {
      mathSymbols: true,
      seeds: [
        seed("--from", "opt", "区间起点", "range start", "区間開始"),
        seed("--to", "opt", "区间终点", "range end", "区間終了"),
        seed("--steps", "opt", "Simpson 分段数", "Simpson subdivisions", "Simpson 分割数"),
      ],
    },
  },
  {
    name: "diff",
    usage: "diff EXPRESSION --at X [--order 1|2]",
    group: "math",
    description: text("计算数值导数。", "Compute a numerical derivative.", "数値微分を計算します。"),
    examples: ["diff sin(x) --at pi/3", "diff x^3 --at 2 --order 2"],
    completion: {
      mathSymbols: true,
      seeds: [
        seed("--at", "opt", "求导点", "evaluation point", "評価点"),
        seed("--order", "opt", "导数阶数 1 或 2", "derivative order 1 or 2", "微分階数 1 または 2"),
      ],
    },
  },
  {
    name: "simula",
    usage: "simula <EXPERIMENT|ACTION> [PRESET] [OPTIONS]",
    group: "lab",
    briefOrder: 7,
    commonExamples: true,
    description: text(
      "进入可复现的全屏模拟器与游戏。",
      "Enter a reproducible full-screen simulator or game.",
      "再現可能な全画面シミュレーターやゲームを起動します。",
    ),
    examples: [
      "simula list",
      "simula raytrace cornell --seed 42",
      "simula wargames --mode joshua --seed 1983",
      "simula focus",
      "simula snapshot",
    ],
    completion: { toys: true },
  },
  {
    name: "info-md",
    usage: "info-md [FILENAME.md]",
    group: "workspace",
    briefOrder: 8,
    description: text(
      "恢复或编辑 Markdown 草稿。",
      "Resume or edit Markdown drafts.",
      "Markdown の下書きを復元・編集します。",
    ),
    examples: ["info-md", "info-md plan.md"],
  },
  {
    name: "bookmark",
    usage: "bookmark <add|list|open|rm|clear> [TARGET|OPEN_MODE]",
    group: "workspace",
    commonExamples: true,
    description: text("管理本地书签。", "Manage local bookmarks.", "ローカルブックマークを管理します。"),
    examples: ["bookmark add core/01-全局地图", "bookmark list", "bookmark open --tab", "bookmark rm 1"],
    completion: {
      seeds: [
        ...choices(["add", "list", "open", "rm", "clear"], "书签操作", "bookmark action", "ブックマーク操作"),
        ...choices(["--here", "--tab", "--background"], "打开方式", "open mode", "表示方法", "opt"),
      ],
      paths: { documents: true, after: ["add"] },
    },
  },
  {
    name: "note",
    usage: "note <add|list|rm|clear> [TEXT]",
    group: "workspace",
    commonExamples: true,
    description: text("管理本地笔记。", "Manage local notes.", "ローカルメモを管理します。"),
    examples: ["note add 复查 gateway 的重试路径", "note list", "note rm 1"],
    completion: { seeds: choices(["add", "list", "rm", "clear"], "笔记操作", "note action", "メモ操作") },
  },
  {
    name: "copy",
    usage: "copy <cwd|output|url|path> [TARGET]",
    group: "workspace",
    description: text(
      "复制路径、终端输出或文档地址。",
      "Copy a path, terminal output, or document URL.",
      "パス、端末出力、文書 URL をコピーします。",
    ),
    examples: ["copy cwd", "copy url core", "copy output"],
    completion: {
      seeds: choices(["cwd", "output", "url", "path"], "复制对象", "copy target", "コピー対象"),
      paths: { documents: true, after: ["url", "path"] },
    },
  },
  {
    name: "export",
    usage: "export <session|notes|bookmarks>",
    group: "workspace",
    description: text(
      "导出会话、笔记或书签。",
      "Export the session, notes, or bookmarks.",
      "セッション、メモ、ブックマークを書き出します。",
    ),
    examples: ["export session", "export notes"],
    completion: {
      seeds: choices(["session", "notes", "bookmarks"], "导出对象", "export target", "書き出し対象"),
    },
  },
  {
    name: "session",
    usage: "session [status|clear]",
    group: "workspace",
    description: text(
      "显示或清除本地会话数据。",
      "Show or clear local session data.",
      "ローカルセッションデータを表示または消去します。",
    ),
    examples: ["session", "session clear"],
    completion: { seeds: choices(["status", "clear"], "会话操作", "session action", "セッション操作") },
  },
  {
    name: "theme",
    usage: "theme [--list|NAME]",
    group: "workspace",
    description: text("显示或切换配色。", "Show or change the color scheme.", "配色を表示または変更します。"),
    examples: [
      "theme --list",
      ...(
        (portalProfile.themes.length
          ? portalProfile.themes
          : ["linux", "gruvbox", "disco", "blueprint"]) as string[]
      ).map((name) => "theme " + name),
    ],
    completion: {
      themes: true,
      seeds: [seed("--list", "opt", "列出全部配色", "list all palettes", "全配色を表示")],
    },
  },
  {
    name: "font",
    usage: "font [SIZE|--reset]",
    group: "workspace",
    description: text(
      "显示或调整终端字号（10–24px）。",
      "Show or change the terminal font size (10–24px).",
      "端末の文字サイズを表示または変更します（10–24px）。",
    ),
    examples: ["font", "font 16", "font 20", "font --reset"],
    completion: {
      seeds: [
        ...choices(
          ["12", "14", "16", "18", "20", "22", "24"],
          "终端字号",
          "terminal font size",
          "端末の文字サイズ",
        ),
        seed("--reset", "opt", "恢复默认字号", "restore default size", "既定のサイズに戻す"),
      ],
    },
  },
  {
    name: "lang",
    usage: "lang [zh|en|jp]",
    group: "workspace",
    description: text(
      "显示或切换界面语言。",
      "Show or change the interface language.",
      "表示言語を表示または変更します。",
    ),
    examples: ["lang zh", "lang en", "lang jp"],
    completion: { locales: true },
  },
  {
    name: "env",
    usage: "env [pre|prod]",
    group: "shell",
    briefOrder: 10,
    commonExamples: true,
    description: text(
      "查看当前发布环境，或前往 PRE／PROD 入口。",
      "Show the current environment or open the PRE or PROD portal.",
      "現在の公開環境を表示するか、PRE または PROD の入口へ移動します。",
    ),
    examples: ["env", "env pre", "env prod"],
    completion: {
      seeds: [
        seed("pre", "arg", "预发布入口", "pre-release portal", "先行公開の入口"),
        seed("prod", "arg", "正式入口", "production portal", "正式公開の入口"),
      ],
    },
  },
  {
    name: "help",
    usage: "help [-v|-e|-ev] [COMMAND]",
    group: "shell",
    description: text("显示命令帮助。", "Show command help.", "コマンドヘルプを表示します。"),
    examples: ["help", "help -e", "help -v", "help -ev", "help calc"],
    completion: {
      commandNames: true,
      seeds: [
        seed("-e", "opt", "常用示例", "common examples", "一般的な例"),
        seed("-v", "opt", "全部命令", "all commands", "全コマンド"),
        seed("-ev", "opt", "全部命令及示例", "all commands and examples", "全コマンドと例"),
        seed("--examples", "opt", "常用示例", "common examples", "一般的な例"),
        seed("--verbose", "opt", "全部命令", "all commands", "全コマンド"),
      ],
    },
  },
  {
    name: "clear",
    usage: "clear",
    group: "shell",
    description: text("清屏。", "Clear the screen.", "画面を消去します。"),
    examples: ["clear"],
  },
  {
    name: "exit",
    usage: "exit",
    group: "shell",
    briefOrder: 9,
    description: text("关闭终端。", "Close the terminal.", "端末を閉じます。"),
    examples: ["exit"],
  },
  {
    name: "reset",
    usage: "reset",
    group: "shell",
    description: portalProfile.catalog
      ? text(
          `重置并返回 ${PORTAL_DOC_ROOT}。`,
          `Reset and return to ${PORTAL_DOC_ROOT}.`,
          `リセットして ${PORTAL_DOC_ROOT} に戻ります。`,
        )
      : text("重置终端显示。", "Reset terminal display.", "端末画面をリセットします。"),
    examples: ["reset"],
  },
] as const satisfies readonly PortalCommandSpec[];

export type BuiltinCommandName = (typeof commandDefinitions)[number]["name"];
export type PortalCommandName = BuiltinCommandName | (typeof siteCommands)[number]["name"];
const shellCommands = new Set(["help", "clear", "exit", "reset", "theme", "font", "lang"]);
const builtinCommands = commandDefinitions.filter((spec) => {
  if (spec.name === "simula") return portalProfile.experiments;
  if (spec.name === "info-md") return portalProfile.editor;
  if (spec.name === "xdg-open") return portalProfile.catalog || Boolean(portalProfile.exitHref);
  return portalProfile.catalog || spec.group === "math" || shellCommands.has(spec.name);
});
export const PORTAL_COMMANDS: readonly PortalCommandSpec[] = [...builtinCommands, ...siteCommands];
export const PORTAL_COMMAND_BY_NAME = Object.fromEntries(
  PORTAL_COMMANDS.map((spec) => [spec.name, spec]),
) as unknown as Record<PortalCommandName, PortalCommandSpec>;
export const PORTAL_COMMAND_NAMES = PORTAL_COMMANDS.map((spec) => spec.name) as PortalCommandName[];
export const PORTAL_COMMAND_GROUPS: readonly PortalCommandGroup[] = [
  "catalog",
  "math",
  "lab",
  "workspace",
  "shell",
];
export const PORTAL_LOCALES = ["zh", "en", "jp"] as const;
export const PORTAL_MATH_FUNCTIONS = MATH_FUNCTION_NAMES;
export const PORTAL_MATH_CONSTANTS = [...MATH_CONSTANT_NAMES, "ans"] as const;
