import { completionToken, rankCandidates } from "./terminal/command-assist";
import { TERMINAL_THEMES } from "../../shared/terminal/terminal-themes";
import type { PortalDocument, PortalSystem } from "../../shared/terminal/portal-types";
import {
  PORTAL_COMMAND_BY_NAME,
  PORTAL_COMMAND_NAMES,
  PORTAL_LOCALES,
  PORTAL_MATH_CONSTANTS,
  PORTAL_MATH_FUNCTIONS,
  PORTAL_THEME_NAMES,
  type CompletionKind,
  type PortalCommandName,
  type PortalLocale,
} from "./portal-command-registry";
import {
  PORTAL_DOC_ROOT,
  PORTAL_HOME,
  SCENE_DIRECTORY,
  childDirectories,
  mountPath,
  mountNames,
  ambiguousShortcuts,
} from "./portal-filesystem";
import { tokenizeCommand } from "./portal-shell";
import { toyCompletionCandidates } from "./toys/portal-toy-completion";

export type PortalCompletion = {
  value: string;
  kind: CompletionKind;
  description: string;
  start?: number;
  end?: number;
};

const isCommand = (value: string): value is PortalCommandName =>
  PORTAL_COMMAND_NAMES.includes(value as PortalCommandName);
const translated = (value: Record<PortalLocale, string>, locale: PortalLocale): string => value[locale];
const localeText = (locale: PortalLocale, zh: string, en: string, jp: string): string =>
  translated({ zh, en, jp }, locale);

export function portalCompletionCandidates(
  value: string,
  cursor: number,
  context: {
    cwd: string;
    locale: PortalLocale;
    systems: PortalSystem[];
    intro?: PortalDocument;
    scenes?: readonly string[];
  },
): PortalCompletion[] {
  const { cwd, locale, systems, intro, scenes = [] } = context;
  const beforeCursor = value.slice(0, cursor);
  const tokens = tokenizeCommand(beforeCursor, { partial: true });
  if (tokens.length <= 1 && !/\s$/u.test(beforeCursor)) {
    const current = (tokens[0] ?? "").toLowerCase();
    return rankCandidates(
      PORTAL_COMMAND_NAMES.map((name) => ({
        value: name,
        kind: "cmd",
        description: translated(PORTAL_COMMAND_BY_NAME[name].description, locale),
      })),
      current,
    ) as PortalCompletion[];
  }
  const current = completionToken(value, cursor).current;
  const name = tokens[0]?.toLowerCase();
  if (!name || !isCommand(name)) return [];
  const values: PortalCompletion[] = [];
  const add = (item: string, kind: CompletionKind, description: string) =>
    values.push({ value: item, kind, description });
  const completion = PORTAL_COMMAND_BY_NAME[name].completion;
  if (completion?.toys)
    values.push(...toyCompletionCandidates(tokens, current, beforeCursor, locale, { scenes }));
  completion?.seeds?.forEach((item) => add(item.value, item.kind, translated(item.description, locale)));
  /* `-h`/`--help` 由分派器发给每一条命令（见 portal.ts 的 execute），不是逐命令声明的
     能力 —— 候选也在这里统一加，加命令的人不会漏掉它。 */
  add(
    "--help",
    "opt",
    localeText(locale, "查看该命令的手册", "show this command's manual", "このコマンドのマニュアルを表示"),
  );
  if (completion?.commandNames) {
    PORTAL_COMMAND_NAMES.forEach((item) =>
      add(item, "cmd", translated(PORTAL_COMMAND_BY_NAME[item].description, locale)),
    );
  }
  if (completion?.locales) {
    PORTAL_LOCALES.forEach((item) =>
      add(item, "arg", localeText(locale, "界面语言", "interface language", "表示言語")),
    );
  }
  if (completion?.themes) {
    PORTAL_THEME_NAMES.forEach((item) => add(item, "arg", TERMINAL_THEMES[item].description[locale]));
  }
  if (completion?.mathSymbols) {
    PORTAL_MATH_FUNCTIONS.forEach((item) =>
      add(`${item}(x)`, "arg", localeText(locale, "数学函数", "math function", "数学関数")),
    );
    PORTAL_MATH_CONSTANTS.forEach((item) =>
      add(
        item,
        "arg",
        localeText(
          locale,
          "数学常量或上次结果",
          "math constant or previous result",
          "数学定数または前回結果",
        ),
      ),
    );
  }
  const pathCompletion = completion?.paths;
  const pathContextMatches =
    pathCompletion && (!pathCompletion.after || pathCompletion.after.includes(tokens[1] ?? ""));
  if (pathCompletion && pathContextMatches) {
    ["all", "/", PORTAL_DOC_ROOT, PORTAL_HOME].forEach((item) =>
      add(
        item,
        item.startsWith("/") ? "dir" : "arg",
        localeText(locale, "文档路径", "documentation path", "文書パス"),
      ),
    );
    const conflicts = ambiguousShortcuts(systems);
    if (pathCompletion.documents && intro) {
      add(intro.id, "path", intro.title);
    }
    /* 同一个目标只给一种拼写：`team/main` 与 `/usr/share/doc/site/team/main` 解析到同一个
       目录，`team/main/01-map` 与它的绝对镜像解析到同一篇文档 —— 两种都列出来只是让候选表
       翻倍，用户还得自己认出哪两条是一回事。目录保留叶名快捷方式与完整集合 id（前者是从
       任意 cwd 都能用的书签），文档用集合前缀形式；cwd 正好是某个集合目录时它自己的文档改用
       裸 id，`ls` 打在屏幕上的就是那个名字。 */
    const currentMount = systems.find((system) => mountPath(system.collection) === cwd);
    systems.forEach((system) => {
      const entry = system.documents.find((doc) => doc.id === system.entryId);
      const entryLabel = entry
        ? localeText(locale, `入口 · ${entry.title}`, `entry · ${entry.title}`, `entry · ${entry.title}`)
        : system.title;
      for (const name of mountNames(system))
        if (!conflicts.has(name.toLowerCase())) add(name, "dir", entryLabel);
      if (pathCompletion.documents)
        for (const doc of system.documents)
          add(system === currentMount ? doc.id : `${system.collection}/${doc.id}`, "path", doc.title);
    });
    /* 分组层（`/usr/share/doc/site/team`）补下一级目录名 —— 集合 id 含 `/`，所以按整条路径
       等比，不切第一段。cwd 是集合目录本身时它的文档已由上面的循环给出，这里不再插一手。 */
    if (pathCompletion.documents && !currentMount && cwd.startsWith(`${PORTAL_DOC_ROOT}/`))
      childDirectories(cwd, systems).forEach((name) =>
        add(name, "dir", localeText(locale, "目录", "directory", "ディレクトリ")),
      );
    if (pathCompletion.homeFiles && cwd === PORTAL_HOME) {
      add("notes.txt", "path", localeText(locale, "本地笔记", "local notes", "ローカルメモ"));
      add("bookmarks.txt", "path", localeText(locale, "本地书签", "local bookmarks", "ローカルブックマーク"));
      add(
        "scenes",
        "dir",
        localeText(locale, "光追场景文件", "raytracing scene files", "レイトレーシングのシーンファイル"),
      );
    }
    /* 场景文件的名字只有存储知道（它们是用户建的），所以列表由调用方传进来 ——
       补全模块本身不碰浏览器存储。 */
    if (pathCompletion.homeFiles && cwd === SCENE_DIRECTORY) {
      scenes.forEach((name) =>
        add(name, "path", localeText(locale, "场景文件", "scene file", "シーンファイル")),
      );
    }
  }
  const range = completionToken(value, cursor);
  return rankCandidates(values, current).map((item) => ({
    ...item,
    start: range.start,
    end: range.end,
  })) as PortalCompletion[];
}

export function longestCommonPrefix(values: string[]): string {
  if (!values.length) return "";
  let prefix = values[0];
  for (const value of values.slice(1)) {
    while (prefix && !value.toLowerCase().startsWith(prefix.toLowerCase())) prefix = prefix.slice(0, -1);
  }
  return prefix;
}
