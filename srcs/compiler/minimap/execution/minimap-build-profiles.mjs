/** Explicit layout samples, not a Cartesian product of the three font scales.
 * CSS widths retain their fractional part; viewport dimensions are device API
 * integers. Every sample is rendered natively before it can enter delivery. */
export function minimapBuildProfiles({
  layouts,
  viewportWidths = [1440],
  themes = ["light", "dark"],
  fontScale = 1,
  codeFontScale = 1,
  dslFontScale = 1,
} = {}) {
  const values =
    layouts ??
    viewportWidths.map((viewportWidth) => ({ viewportWidth, fontScale, codeFontScale, dslFontScale }));
  if (!Array.isArray(values) || !values.length || values.length > 256)
    throw Error("minimap layouts must contain 1–256 samples");
  if (!Array.isArray(themes) || !themes.length || themes.some((theme) => !["light", "dark"].includes(theme)))
    throw Error("invalid minimap themes");
  const unique = new Map();
  for (const value of values) {
    const layout = {
      viewportWidth: value.viewportWidth ?? 1440,
      viewportHeight: value.viewportHeight ?? 900,
      fontScale: value.fontScale ?? 1,
      codeFontScale: value.codeFontScale ?? 1,
      dslFontScale: value.dslFontScale ?? 1,
    };
    for (const field of ["viewportWidth", "viewportHeight"])
      if (!Number.isInteger(layout[field]) || layout[field] < 200 || layout[field] > 16384)
        throw Error("invalid minimap " + field);
    for (const field of ["fontScale", "codeFontScale", "dslFontScale"])
      if (!Number.isFinite(layout[field]) || layout[field] < 0.1 || layout[field] > 4)
        throw Error("invalid minimap " + field);
    if (value.contentWidth !== undefined) {
      if (!Number.isFinite(value.contentWidth) || value.contentWidth < 80 || value.contentWidth > 16384)
        throw Error("invalid minimap contentWidth");
      layout.contentWidth = value.contentWidth;
    }
    for (const dpr of value.dpr === undefined ? [1, 2] : [value.dpr]) {
      if (!Number.isFinite(dpr) || dpr < 0.5 || dpr > 4) throw Error("invalid minimap dpr");
      for (const theme of themes) {
        const job = { ...layout, dpr, theme };
        unique.set(JSON.stringify(job), job);
      }
    }
  }
  return [...unique.values()];
}
