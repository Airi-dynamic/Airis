const privateLayoutInputs = new Set(["data-symbols-index", "data-symbols-map", "data-page-version"]);
// Conservative dependency discovery: names in strings also disable
// projection. Decode CSS escapes so escaped selectors/attr() cannot be missed.
export function cssUsesNavigationBindings(css) {
  const decoded = String(css)
    .replace(/\\(?:([a-fA-F0-9]{1,6})(?:\r\n|[ \t\r\n\f])?|([\s\S]))/gu, (_, hex, char) => {
      if (!hex) return /[\r\n\f]/u.test(char) ? "" : char;
      const code = parseInt(hex, 16);
      return !code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
        ? "\ufffd"
        : String.fromCodePoint(code);
    })
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .toLowerCase();
  return [...privateLayoutInputs].some((name) => decoded.includes(name));
}
