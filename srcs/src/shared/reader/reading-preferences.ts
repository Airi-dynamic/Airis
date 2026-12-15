/** Self-contained: serialized into both SSR heads and called by the reader client. */
export function restoreReadingPreferences(): void {
  const root = document.documentElement;
  const key = root.getAttribute("data-theme-storage-key");
  let theme = root.getAttribute("data-theme") === "light" ? "light" : "dark";
  try {
    const savedTheme = key ? localStorage.getItem(key) : null;
    if (savedTheme === "light" || savedTheme === "dark") theme = savedTheme;
    const opacity = localStorage.getItem("airi-mascot-opacity");
    /* 上限 60 与 reader.mascotOpacityRange.max 一致：本函数会被序列化为独立脚本
       （无法 import 配置），启动前的浓度回填在此独立钳制。 */
    if (opacity !== null && Number.isFinite(Number(opacity)) && Number(opacity) >= 0)
      root.style.setProperty(
        "--mascot-opacity",
        String(Math.min(60, Math.round(Number(opacity) / 5) * 5) / 100),
      );
  } catch {
    /* Sandboxed frames / file: readers can still switch in memory. */
  }
  root.setAttribute("data-theme", theme);
  // This function runs in the SSR head, before the first code shard can paint.
  // Waiting for the reader boot creates a seconds-long monochrome first view.
  root.classList.toggle("code-light", theme === "light");
  root.classList.toggle("code-dark", theme === "dark");
  // The reader has one deliberate editorial palette.  Ignore and retire the
  // old blue preference so a stale localStorage value cannot recolor a page.
  root.setAttribute("data-brand", "pink");
  root.setAttribute("data-appearance", "instrument");
}

export const readingPreferencesScript = () => `(${restoreReadingPreferences.toString()})();`;
