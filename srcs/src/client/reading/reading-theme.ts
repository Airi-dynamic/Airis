import { notifyReaderLayout } from "./layout/reader-geometry";
import { restoreReadingPreferences } from "../../shared/reader/reading-preferences";
import { onReaderPreferencesResume } from "../reader/preferences/reader-preferences-resume";

/** One reader appearance; color mode remains independently persisted. */
export function initReadingTheme(): { toggleTheme: () => void } {
  const root = document.documentElement;
  restoreReadingPreferences();
  /* 语法着色的开关挂在根节点上，不逐块打标。
     prepare-code-html.mjs 的 tokenRules 为每个 token 类同时发了三种选择器，其中
     `.code-light .airi-token-N` 是**后代**形式 —— 类挂在根节点即覆盖文档里现在和将来
     的每一个代码块，包括分片后才注入 DOM 的那些。
     原先是 boot 期 querySelectorAll(".astro-code") 取一次快照、逐块 toggle：正文分片
     之后 12 号文档 boot 时壳里只剩 11 个代码块（另有约 2978 个躺在分片载荷里），
     后到的块永远拿不到这个类，调色板的 :is() 全部落空，整篇退回 --code-ink 单色 ——
     读者看到的「语法着色全部失效」就是这个。
     绑根节点同时省掉了主题切换时遍历近视口块的那趟工作：切换从 O(块数) 变成 O(1)，
     也不再存在「新块没跟上主题」这一类缺陷。 */
  const applyCodeTheme = () => {
    const light = root.dataset.theme === "light";
    root.classList.toggle("code-light", light);
    root.classList.toggle("code-dark", !light);
  };
  applyCodeTheme();
  const save = (suffix: string, value: string) => {
    const key = root.dataset.themeStorageKey;
    try {
      if (key) localStorage.setItem(key + suffix, value);
    } catch {
      /* Session-only preference. */
    }
  };
  let revision = 0;
  // Finish the palette in this input task. Toggling a universal transition
  // override on/off restyled the whole source and mirror twice per click.
  // Only CSS transitions change here; component animations keep their clocks.
  const commitPalette = () => {
    const own = ++revision;
    queueMicrotask(() => {
      if (own !== revision) return;
      for (const animation of document.getAnimations())
        if (animation instanceof CSSTransition) animation.cancel();
    });
  };
  const toggleTheme = () => {
    const theme = root.dataset.theme === "dark" ? "light" : "dark";
    /* 主题属性与代码调色板开关必须落在同一次样式重算里：分处两次重算时，正文会先
       按新主题重绘一遍、代码块随后再重绘一遍，读者看到的是两级跳变。 */
    root.dataset.theme = theme;
    applyCodeTheme();
    // Mirrors publish their inheritance before any observer or animation query
    // can force style resolution for the source's new palette.
    dispatchEvent(new CustomEvent("airi:reading-theme", { detail: { theme } }));
    commitPalette();
    save("", theme);
    notifyReaderLayout("theme");
  };
  const themeKey = root.dataset.themeStorageKey;
  onReaderPreferencesResume(themeKey ? [themeKey] : [], (saved) => {
    const theme = themeKey ? saved.get(themeKey) : null;
    if ((theme !== "light" && theme !== "dark") || theme === root.dataset.theme) return;
    root.dataset.theme = theme;
    applyCodeTheme();
    dispatchEvent(new CustomEvent("airi:reading-theme", { detail: { theme } }));
    commitPalette();
    notifyReaderLayout("theme");
  });
  document.getElementById("btn-theme")?.addEventListener("click", toggleTheme);
  return { toggleTheme };
}
