/** Runs before article parsing, so stored reading geometry does not force a
 * second inherited-style pass over every resident skeleton after boot. */
import { PUBLIC_CONFIG } from "../public-config";
export function restoreReaderLayout(
  config: typeof PUBLIC_CONFIG.reader,
  readPreference?: (key: string) => string | null,
): void {
  const root = document.documentElement;
  const get =
    readPreference ??
    ((key: string) => {
      try {
        return localStorage.getItem(key);
      } catch {
        return null;
      }
    });
  const legacy = get("airi-toc-symbols");
  for (const role of ["primary", "secondary"] as const) {
    const saved = get(`airi-${role}-symbols`) ?? legacy;
    const visible = saved === "1" || (saved !== "0" && config[`${role}Symbols`]);
    root.classList.toggle(`${role}-symbols-visible`, visible);
    root.classList.toggle(`${role}-symbols-hidden`, !visible);
  }
  const snap = (value: number, range: { min: number; max: number; step: number }) =>
    Number(
      Math.max(
        range.min,
        Math.min(range.max, range.min + Math.round((value - range.min) / range.step) * range.step),
      ).toFixed(6),
    );
  const scales = [
    ["font-scale", config.fontScale],
    ["code-font-scale", config.codeFontScale],
    ["dsl-font-scale", config.dslFontScale],
    ["ui-font-scale", config.uiFontScale],
    ["guide-font-scale", config.guideFontScale],
  ] as const;
  for (const [name, fallback] of scales) {
    const value = parseFloat(get(`airi-${name}`) ?? "") || fallback;
    root.style.setProperty(`--${name}`, String(snap(value, config.layout.fontScaleRange)));
  }
  const indent = config.layout.sectionIndent;
  const savedIndent = Number.parseFloat(get("airi-section-indent-size") ?? "");
  root.style.setProperty(
    "--section-indent-size",
    `${snap(Number.isFinite(savedIndent) ? savedIndent : indent.pixels, indent)}px`,
  );
  const savedHierarchy = get("airi-section-hierarchy");
  root.dataset.sectionHierarchy =
    savedHierarchy === "1" || (savedHierarchy !== "0" && indent.enabled) ? "on" : "off";
  const savedOpacity = get("airi-mascot-opacity");
  const opacity =
    savedOpacity !== null && Number.isFinite(Number(savedOpacity))
      ? Number(savedOpacity)
      : config.mascotOpacity;
  root.style.setProperty("--mascot-opacity", String(snap(opacity, config.mascotOpacityRange) / 100));
  root.style.setProperty("--topbar-h", `${config.metrics.topbarH}px`);
  root.style.setProperty("--rail-w", `${config.metrics.railW}px`);
  root.style.setProperty("--thumb-min", `${config.metrics.thumbMinH}px`);
}
export const readerLayoutPreferencesScript = () =>
  `(${restoreReaderLayout.toString()})(${JSON.stringify(PUBLIC_CONFIG.reader)});`;
