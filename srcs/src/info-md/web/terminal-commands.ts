export type TerminalActions = {
  open(): Promise<void>;
  save(): Promise<void>;
  copy(): Promise<void>;
  export(format?: string): Promise<void>;
  writeFile(): Promise<void>;
  draft(action?: string, id?: string): Promise<void>;
  compile(): Promise<unknown>;
  preview(): void;
  source(): void;
  settings(key?: string, value?: string): void;
  quit(): void;
  edit(): void;
  find(): void;
  line(number?: string): void;
  help(): void;
  replace?: (text: string) => void;
  replaceAll?: (text: string) => void;
};
type EditorCommandSpec = {
  name: string;
  aliases: readonly string[];
  action: keyof TerminalActions;
  help: string;
  label: string;
  hint?: string;
  args?: readonly string[];
  maxArgs?: number;
  rawLine?: boolean;
};
export const EDITOR_COMMANDS: readonly EditorCommandSpec[] = [
  { name: "help", aliases: ["h"], action: "help", help: ":help", label: "查看命令" },
  {
    name: "open",
    aliases: ["e"],
    action: "open",
    help: ":open",
    label: "打开 Markdown 文件",
    hint: "Ctrl/⌘+O",
  },
  { name: "write", aliases: ["w"], action: "save", help: ":w", label: "保存草稿", hint: "Ctrl/⌘+S" },
  {
    name: "draft",
    aliases: [],
    action: "draft",
    help: ":draft list|open ID|rm ID",
    label: "浏览草稿",
    args: ["list", "open", "rm"],
    maxArgs: 2,
  },
  {
    name: "write-file",
    aliases: [],
    action: "writeFile",
    help: ":write-file",
    label: "写回已打开的本地文件",
  },
  { name: "copy", aliases: [], action: "copy", help: ":copy", label: "复制 INFO 源码", hint: "Ctrl/⌘+Enter" },
  {
    name: "export",
    aliases: [],
    action: "export",
    help: ":export [md|html]",
    label: "导出文件",
    args: ["md", "html"],
    maxArgs: 1,
  },
  { name: "compile", aliases: [], action: "compile", help: ":compile", label: "编译文档" },
  {
    name: "preview",
    aliases: [],
    action: "preview",
    help: ":preview",
    label: "查看 INFO 效果",
    hint: "Alt+2",
  },
  { name: "source", aliases: [], action: "source", help: ":source", label: "查看 INFO 源码", hint: "Alt+3" },
  {
    name: "set",
    aliases: [],
    action: "settings",
    help: ":set [KEY VALUE]",
    label: "文档与 Mermaid 设置",
    maxArgs: 2,
  },
  { name: "quit", aliases: ["q"], action: "quit", help: ":q", label: "返回终端", hint: "Ctrl+Z" },
  { name: "edit", aliases: [], action: "edit", help: ":edit", label: "返回 Markdown 编辑", hint: "Alt+1" },
  { name: "find", aliases: [], action: "find", help: ":find", label: "查找文本", hint: "Ctrl/⌘+F" },
  {
    name: "replace",
    aliases: [],
    action: "replace",
    help: ":replace TEXT",
    label: "替换当前匹配",
    rawLine: true,
  },
  {
    name: "replace-all",
    aliases: [],
    action: "replaceAll",
    help: ":replace-all TEXT",
    label: "替换全部匹配",
    rawLine: true,
  },
  { name: "line", aliases: [], action: "line", help: ":line NUMBER", label: "跳转行号", maxArgs: 1 },
];
export const EDITOR_COMMAND_NAMES = EDITOR_COMMANDS.map((command) => command.name);
export function editorCompletions(input: string): string[] {
  const value = input.trimStart().replace(/^:/, "");
  const parts = value.split(/\s+/);
  if (parts.length === 1)
    return EDITOR_COMMAND_NAMES.filter((name) => name.startsWith(value)).map((name) => ":" + name);
  const spec = EDITOR_COMMANDS.find(
    (command) => command.name === parts[0] || command.aliases.includes(parts[0]),
  );
  if (parts.length === 2)
    return (spec?.args || [])
      .filter((arg) => arg.startsWith(parts[1]))
      .map((arg) => ":" + parts[0] + " " + arg);
  return [];
}
export async function executeEditorCommand(command: string, actions: TerminalActions): Promise<string> {
  const body = command.trim().replace(/^:/, "");
  const [raw, ...args] = body.split(/\s+/);
  if (!raw) return "";
  const name = raw.toLowerCase();
  const spec = EDITOR_COMMANDS.find(
    (candidate) => candidate.name === name || candidate.aliases.includes(name),
  );
  if (!spec) throw new Error(`未知命令：${raw}。输入 :help 查看命令。`);
  // 自由文本命令收整行原文，才能替换带空格的字符串。
  if (spec.rawLine) {
    const text = body.slice(raw.length).trim();
    if (spec.action === "replace") actions.replace?.(text);
    else actions.replaceAll?.(text);
    return "";
  }
  if (args.length > (spec.maxArgs || 0)) throw new Error("用法：" + spec.help);
  if (spec.action === "export") await actions.export(args[0]);
  else if (spec.action === "draft") await actions.draft(args[0], args[1]);
  else if (spec.action === "line") actions.line(args[0]);
  else if (spec.action === "settings") actions.settings(args[0], args[1]);
  else await (actions[spec.action] as () => unknown)();
  return "";
}
