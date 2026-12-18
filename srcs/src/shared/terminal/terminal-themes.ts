import { portalProfile } from "../../../scripts/portal/portal-profile.mjs";

/** Terminal palette registry. Reader/INFO output-document themes are independent. */
export const TERMINAL_STORAGE_KEY = portalProfile.storageKey || "airi-docs-gateway.session.v2";
export const TERMINAL_THEMES = {
  linux: {
    name: "Linux",
    description: { zh: "纯黑 / ANSI", en: "Black / ANSI", jp: "黒 / ANSI" },
    light: false,
    colors: {
      bg: "#000000",
      panel: "#000000",
      "panel-strong": "#222222",
      fg: "#c0c0c0",
      bright: "#ffffff",
      muted: "#aaaaaa",
      faint: "#888888",
      line: "#aaaaaa",
      "line-soft": "#555555",
      cyan: "#55ffff",
      green: "#55ff55",
      pink: "#ff55ff",
      yellow: "#ffff55",
      red: "#ff5555",
      select: "#0000aa",
    },
  },
  gruvbox: {
    name: "Gruvbox Dark",
    description: { zh: "暖炭棕 / 橙绿", en: "Warm charcoal / orange", jp: "暖色チャコール / オレンジ" },
    light: false,
    colors: {
      bg: "#282828",
      panel: "#32302f",
      "panel-strong": "#504945",
      fg: "#ebdbb2",
      bright: "#fbf1c7",
      muted: "#bdae93",
      faint: "#a89984",
      line: "#928374",
      "line-soft": "#504945",
      cyan: "#83a598",
      green: "#b8bb26",
      pink: "#d3869b",
      yellow: "#fabd2f",
      red: "#fb4934",
      select: "#504945",
    },
  },
  "tokyo-night": {
    name: "Tokyo Night",
    description: { zh: "深靛蓝 / 蓝紫", en: "Indigo / violet", jp: "藍 / 紫" },
    light: false,
    colors: {
      bg: "#1a1b26",
      panel: "#16161e",
      "panel-strong": "#292e42",
      fg: "#c0caf5",
      bright: "#e0e8ff",
      muted: "#a9b1d6",
      faint: "#9aa5ce",
      line: "#565f89",
      "line-soft": "#3b4261",
      cyan: "#7dcfff",
      green: "#9ece6a",
      pink: "#bb9af7",
      yellow: "#e0af68",
      red: "#f7768e",
      select: "#33467c",
    },
  },
  "rose-pine-dawn": {
    name: "Rosé Pine Dawn",
    description: { zh: "暖纸 / 玫瑰", en: "Warm paper / rose", jp: "暖色紙 / ローズ" },
    light: true,
    colors: {
      bg: "#faf4ed",
      panel: "#fffaf3",
      "panel-strong": "#f2e9e1",
      fg: "#575279",
      bright: "#38334f",
      muted: "#716b89",
      faint: "#79738e",
      line: "#9893a5",
      "line-soft": "#dfdad9",
      cyan: "#286983",
      green: "#466d62",
      pink: "#b4637a",
      yellow: "#96672a",
      red: "#b3345a",
      select: "#dfdad9",
    },
  },
  industrial: {
    name: "Industrial",
    description: { zh: "炭黑 / 信号橙", en: "Carbon / signal orange", jp: "カーボン / 信号オレンジ" },
    light: false,
    colors: {
      bg: "#111210",
      panel: "#1c1e19",
      "panel-strong": "#303329",
      fg: "#ebece6",
      bright: "#ffffff",
      muted: "#bec2b4",
      faint: "#969e8c",
      line: "#e88730",
      "line-soft": "#45483d",
      cyan: "#ffad52",
      green: "#b9d986",
      pink: "#ff956c",
      yellow: "#ffd175",
      red: "#ff6861",
      select: "#594120",
    },
  },
  ultraviolet: {
    name: "Ultraviolet",
    description: { zh: "黑紫 / 荧光绿", en: "Black violet / acid green", jp: "黒紫 / 蛍光グリーン" },
    light: false,
    colors: {
      bg: "#140a22",
      panel: "#211133",
      "panel-strong": "#38204e",
      fg: "#eadcf8",
      bright: "#ffffff",
      muted: "#c4abd9",
      faint: "#aa92bf",
      line: "#a85be3",
      "line-soft": "#523465",
      cyan: "#dd8dff",
      green: "#c7ff66",
      pink: "#ff75ca",
      yellow: "#ffe494",
      red: "#ff828f",
      select: "#583268",
    },
  },
  blueprint: {
    name: "Blueprint",
    description: { zh: "冷白 / 钴蓝", en: "Cool white / cobalt", jp: "白 / コバルト" },
    light: true,
    colors: {
      bg: "#f3f7fc",
      panel: "#e6eef9",
      "panel-strong": "#d2e0f3",
      fg: "#173052",
      bright: "#0b2140",
      muted: "#425e80",
      faint: "#506b8b",
      line: "#376bb2",
      "line-soft": "#b3c9e4",
      cyan: "#1458a3",
      green: "#276549",
      pink: "#713f99",
      yellow: "#865613",
      red: "#b63046",
      select: "#c5daf5",
    },
  },
  disco: {
    name: "Disco",
    description: { zh: "彩蛋", en: "Easter egg", jp: "イースターエッグ" },
    light: false,
    colors: {
      bg: "#170321",
      panel: "#300939",
      "panel-strong": "#632575",
      fg: "#ffffff",
      bright: "#ffff00",
      muted: "#f1b8ff",
      faint: "#d6a3e5",
      line: "#ff4ddd",
      "line-soft": "#8435a0",
      cyan: "#4fffff",
      green: "#88ff28",
      pink: "#ff52f2",
      yellow: "#fff24b",
      red: "#ff9292",
      select: "#7b247a",
    },
  },
} as const;
export type TerminalTheme = keyof typeof TERMINAL_THEMES;
export const DEFAULT_TERMINAL_THEME: TerminalTheme = "linux";
export const terminalThemeNames = Object.keys(TERMINAL_THEMES) as TerminalTheme[];
export const PORTAL_THEME_NAMES = portalProfile.themes.length
  ? terminalThemeNames.filter((name) => (portalProfile.themes as string[]).includes(name))
  : terminalThemeNames;
// The first HTML paint and the interactive shell must restore the same palette.
export const persistentTheme = (name: TerminalTheme) => name !== "disco" || !portalProfile.discoSeconds;
export function terminalThemeCSS(selector = ""): string {
  return terminalThemeNames
    .map((name) => {
      const theme = TERMINAL_THEMES[name];
      return `${selector}[data-terminal-theme="${name}"]{color-scheme:${theme.light ? "light" : "dark"};${Object.entries(
        theme.colors,
      )
        .map(([key, value]) => `--term-${key}:${value}`)
        .join(";")}}`;
    })
    .join("\n");
}
export function readTerminalTheme(): TerminalTheme {
  try {
    const name = JSON.parse(localStorage.getItem(TERMINAL_STORAGE_KEY) || "{}").theme;
    return terminalThemeNames.includes(name) && persistentTheme(name) ? name : DEFAULT_TERMINAL_THEME;
  } catch {
    return DEFAULT_TERMINAL_THEME;
  }
}
/** Runs directly after the shared frame, before a large body finishes parsing. */
function restoreTerminal(id: string, names: string[], key: string): void {
  const frame = document.getElementById(id);
  if (!frame) return;
  try {
    const theme = JSON.parse(localStorage.getItem(key) || "{}").theme;
    if (names.includes(theme)) frame.dataset.terminalTheme = theme;
  } catch {}
  const label = frame.querySelector("[data-terminal-theme-label]");
  if (label) label.textContent = frame.dataset.terminalTheme || "linux";
  const clock = frame.querySelector("time[data-terminal-clock]");
  if (!clock) return;
  const tick = () => {
    if (!frame.isConnected) {
      clearInterval(timer);
      return;
    }
    if (document.hidden) return;
    const now = new Date();
    clock.textContent =
      now.toLocaleTimeString("en-GB", { hour12: false }) +
      "." +
      String(now.getMilliseconds()).padStart(3, "0");
  };
  const timer = window.setInterval(tick, 33);
  tick();
}
export const terminalPreferencesScript = (
  id: string,
  key = TERMINAL_STORAGE_KEY,
  themes: readonly TerminalTheme[] = terminalThemeNames,
) =>
  `(${restoreTerminal.toString()})(${JSON.stringify(id)},${JSON.stringify(themes.filter(persistentTheme))},${JSON.stringify(key)});`;
