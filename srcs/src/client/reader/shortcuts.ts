/**
 * shortcuts.ts —— 快捷键唯一事实源。
 *
 * 所有 handler（app/search/reticle）、AppShell 帮助面板与按钮 title 都从本
 * 文件读取。改键只改这里：修饰键组合集中在 DEFAULT_MODS，单个快捷键可用
 * mods 覆盖；输入框内部导航键集中在 INPUT_KEYS。
 *
 * 本模块必须是纯数据 + 纯函数（不访问 window/document），才能同时被 Astro
 * SSR 的 AppShell 与客户端 bundle 引用（与 defaults.ts 同模式）。
 */

type Mods = { alt?: boolean; shift?: boolean; ctrl?: boolean; meta?: boolean };

export interface ShortcutDef {
  /** 优先用 e.code（与键盘布局无关，如 "KeyT"、"NumpadAdd"）。 */
  code?: string | readonly string[];
  /** 需要时用 e.key（如 "="、"+"、"-"、"0"、"Enter"）。 */
  key?: string | readonly string[];
  /** 覆盖 DEFAULT_MODS 的修饰键要求；未声明的修饰键按 false（必须未按下）。 */
  mods?: Mods;
  /** true = 输入框/可编辑区聚焦时也生效（仅在需要的快捷键上显式开启）。 */
  always?: boolean;
  /** 覆盖自动生成的组合键文案；如字号 = / − / 0 无法从 code 反推。 */
  label?: string;
}

/**
 * macOS 上 Option+Shift 会进入特殊字符/输入法层，Cmd 组合又被浏览器与系统大量
 * 占用。阅读器统一改用 Control+Shift：在 Mac 键盘上位置固定，不产生文本，
 * 同时保留一套清楚的助记字母。输入控件内仍完全不接管。
 */
const DEFAULT_MODS: Mods = { ctrl: true, shift: true };

export const SHORTCUTS = {
  toggleTheme: { code: "KeyT" },
  toggleTocSummary: { code: "KeyD" },
  toggleTocSymbols: { code: "KeyS" },
  toggleLeftPane: { code: "BracketLeft", label: "Ctrl+Shift+[" },
  toggleRightPane: { code: "BracketRight", label: "Ctrl+Shift+]" },
  tocTitleSearch: { code: "KeyK" },
  pageSearch: { code: "KeyF", always: true },
  globalSearch: { code: "KeyG", always: true },
  fontSizeUp: {
    code: ["Equal", "NumpadAdd"],
    label: "Ctrl+Shift+= / +",
  },
  fontSizeDown: {
    code: ["Minus", "NumpadSubtract"],
    label: "Ctrl+Shift+− / -",
  },
  fontSizeReset: { code: ["Digit0", "Numpad0"], label: "Ctrl+Shift+0" },
  // These combinations never insert text. They remain available while search,
  // sliders or another editor control owns focus.
  toggleReticle: { code: "KeyV", always: true },
  toggleAutoLock: { code: "KeyA", always: true },
  toggleSight: { code: "KeyC", always: true },
  toggleBookmarks: { code: "KeyB" },
  returnBookmark: { code: "KeyU" },
  // Cmd（Windows/Linux 上的 Super）+T 在阅读器里打开内部终端标签。浏览器若在
  // 页面之前占用了这个组合，仍可点顶栏 CLI 按钮。
  openTerminal: { code: "KeyT", mods: { meta: true }, always: true, label: "Cmd/Super+T" },
} as const;

/**
 * 浏览器原生查找键位，接管后导向本章搜索。
 *
 * 必须接管：正文分片之后，离屏内容不在 DOM 里，原生查找只能扫到已物化的那
 * 几屏，读者会得到「明明有这个词却找不到」的错觉 —— 比慢更糟。内置搜索走的是
 * 构建期的完整语料（种子索引），命中后再按需物化，覆盖的是整篇。
 *
 * 两条定义而不是一条：Windows/Linux 是 Ctrl+F，macOS 是 Cmd+F，而 modsMatch
 * 要求修饰键精确相等，一条 def 表达不了「二者之一」。
 */
export const NATIVE_FIND: readonly ShortcutDef[] = [
  { code: "KeyF", mods: { ctrl: true }, always: true, label: "Ctrl+F" },
  { code: "KeyF", mods: { meta: true }, always: true, label: "Cmd+F" },
];

export const INPUT_KEYS = {
  next: { key: "Enter", mods: { shift: false }, label: "Enter" },
  prev: { key: "Enter", mods: { shift: true }, label: "⇧Enter" },
  nextLine: { key: "ArrowDown", mods: {}, label: "↓" },
  prevLine: { key: "ArrowUp", mods: {}, label: "↑" },
  close: { key: "Escape", mods: {}, label: "Esc" },
} as const;

function asList<T>(v: T | readonly T[] | undefined): readonly T[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? (v as readonly T[]) : [v as T];
}

function modsMatch(
  mods: Mods,
  e: { altKey: boolean; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean },
): boolean {
  return (
    e.altKey === !!mods.alt &&
    e.shiftKey === !!mods.shift &&
    e.ctrlKey === !!mods.ctrl &&
    e.metaKey === !!mods.meta
  );
}

/** 按键 + 修饰键是否命中该快捷键定义。 */
export const matches = (def: ShortcutDef, e: KeyboardEvent): boolean => {
  if (!modsMatch(def.mods ?? DEFAULT_MODS, e)) return false;
  const codes = asList(def.code);
  if (codes.some((c) => c === e.code)) return true;
  const keys = asList(def.key);
  return keys.some((k) => k === e.key);
};

/** 生成组合键显示文案（供 title / 帮助面板）；定义自带 label 时直接返回。 */
export const shortcutLabel = (def: ShortcutDef): string => {
  if (def.label) return def.label;
  const mods = def.mods ?? DEFAULT_MODS;
  const parts: string[] = [];
  if (mods.alt) parts.push("Alt/Option");
  if (mods.ctrl) parts.push("Ctrl");
  if (mods.shift) parts.push("Shift");
  if (mods.meta) parts.push("Cmd");
  const keyParts = asList(def.code).map((c) => c.replace(/^Key/, ""));
  const keys = keyParts.length ? keyParts : asList(def.key);
  return [...parts, ...keys].join("+");
};

export interface HelpRow {
  keys: string;
  desc: string;
  /** true = 非键位条目（鼠标/手势），帮助面板不包 <kbd>。 */
  plain?: boolean;
  /** DOM id，供 requires 生效时摘除该行。 */
  id?: string;
  /**
   * 这一行承诺的功能依附于哪个界面元素。该元素被 SSR 摘掉时，这一行也必须消失 ——
   * 否则浮层会承诺一个按不出效果的键位。声明依赖关系而不是另记一份「要删哪些行」的
   * 名单：名单漏一项就是静默的假承诺，而依赖写在承诺它的那一行旁边。
   */
  requires?: string;
  sectionControl?: boolean;
}

/**
 * 帮助面板行。字母键行用 shortcutLabel(SHORTCUTS.*) 派生，随配置同步；
 * 符号/手势行（箭头、Enter、Esc、鼠标中键等）在此显式书写。
 */
export const SHORTCUT_HELP: readonly HelpRow[] = [
  { keys: shortcutLabel(SHORTCUTS.toggleLeftPane), desc: "本章目录 开/关" },
  {
    keys: shortcutLabel(SHORTCUTS.toggleRightPane),
    desc: "全部文档 开/关",
    id: "help-right",
    requires: "pane-right",
  },
  { keys: shortcutLabel(SHORTCUTS.tocTitleSearch), desc: "搜索本章目录" },
  // 全局搜索的输入框嵌在右栏里（AppShell 的 PaneSearch side="right"），right.ts 与
  // global.ts 都以 pane-right 存在为前提，所以右栏没了这个键位同样按不出效果。
  {
    keys: shortcutLabel(SHORTCUTS.globalSearch),
    desc: "全局搜索（全部文档）",
    id: "help-global-search",
    requires: "pane-right",
  },
  // 原生查找已被接管（见 NATIVE_FIND），帮助面板必须把 Ctrl+F 一并写出来，
  // 否则读者按下它看到内置面板会以为是页面抢键。
  { keys: `${shortcutLabel(SHORTCUTS.pageSearch)} / Ctrl+F`, desc: "本章 / 全局搜索（随右栏状态）" },
  {
    keys: `${shortcutLabel(INPUT_KEYS.next)} / ${shortcutLabel(INPUT_KEYS.prev)}`,
    desc: "搜索结果 下一个 / 上一个",
  },
  {
    keys: `${shortcutLabel(INPUT_KEYS.prevLine)} / ${shortcutLabel(INPUT_KEYS.nextLine)}`,
    desc: "搜索结果间移动",
  },
  { keys: shortcutLabel(INPUT_KEYS.close), desc: "清除搜索高亮" },
  { keys: "Ctrl+Shift+= / − / 0", desc: "正文字号 放大 / 缩小 / 复位" },
  { keys: shortcutLabel(SHORTCUTS.toggleTheme), desc: "深浅色主题 切换" },
  { keys: shortcutLabel(SHORTCUTS.toggleTocSummary), desc: "切换左侧目录的章节摘要", sectionControl: true },
  {
    keys: shortcutLabel(SHORTCUTS.toggleTocSymbols),
    desc: "同时切换左侧目录的主、次要符号",
    sectionControl: true,
  },
  { keys: shortcutLabel(SHORTCUTS.toggleReticle), desc: "CV 识别框 显示/隐藏" },
  { keys: shortcutLabel(SHORTCUTS.toggleSight), desc: "十字 / 圆点准心 切换" },
  { keys: shortcutLabel(SHORTCUTS.toggleAutoLock), desc: "自动元素锁定 开/关" },
  { keys: shortcutLabel(SHORTCUTS.toggleBookmarks), desc: "切换左栏书签缓存" },
  { keys: "鼠标撞击左边缘", desc: "左栏收起时展开目录 · 展开时切换书签", plain: true },
  {
    keys: "鼠标停在或撞向右边缘",
    desc: "展开全部文档 · 再撞一次可固定",
    plain: true,
    requires: "pane-right",
  },
  { keys: shortcutLabel(SHORTCUTS.returnBookmark), desc: "返回书签跳转前的位置" },
  { keys: shortcutLabel(SHORTCUTS.openTerminal), desc: "CLI 终端标签 打开/关闭", requires: "btn-cli" },
  { keys: "鼠标中键", desc: "固定元素并写入书签 · 同目标再按解除", plain: true },
  { keys: "拖动书签", desc: "栈内调整位置 · 拖出移除", plain: true },
  { keys: "拖动分割线", desc: "调整栏宽 · 点击手柄折叠", plain: true },
];
