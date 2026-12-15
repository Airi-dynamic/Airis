/** Resolve viewport media conditions without CSSOM declaration serialization.
 * CSSOM can drop the untouched sides of a var()-based border shorthand after
 * one side is overridden. Keep authored declarations byte-for-byte instead. */
export function resolveReadingMedia(source, matches) {
  function endBlock(start) {
    let depth = 1,
      quote = "",
      comment = false;
    for (let i = start; i < source.length; i++) {
      const c = source[i],
        n = source[i + 1];
      if (comment) {
        if (c === "*" && n === "/") {
          comment = false;
          i++;
        }
        continue;
      }
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
        continue;
      }
      if (c === "/" && n === "*") {
        comment = true;
        i++;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === "{") depth++;
      else if (c === "}" && !--depth) return i;
    }
    return source.length;
  }
  let result = "",
    start = 0,
    quote = "",
    comment = false,
    parens = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i],
      n = source[i + 1];
    if (comment) {
      if (c === "*" && n === "/") {
        comment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "/" && n === "*") {
      comment = true;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "(" || c === "[") parens++;
    else if (c === ")" || c === "]") parens--;
    if (parens) continue;
    if (c === ";") {
      result += source.slice(start, i + 1);
      start = i + 1;
      continue;
    }
    if (c !== "{") continue;
    const end = endBlock(i + 1),
      header = source.slice(start, i),
      clean = header.replace(/\/\*[\s\S]*?\*\//g, "").trim(),
      body = source.slice(i + 1, end);
    if (/^@media\b/i.test(clean)) {
      if (matches(clean.replace(/^@media\s*/i, ""))) result += resolveReadingMedia(body, matches);
    } else if (/^@(supports|layer|container|scope|starting-style)\b/i.test(clean))
      result += header + "{" + resolveReadingMedia(body, matches) + "}";
    else result += source.slice(start, end + 1);
    i = end;
    start = end + 1;
  }
  return result + source.slice(start);
}

/** SVG images have their own viewport (the raster band), not the reader's.
 * Bind dimension tokens to the real viewport without rewriting quoted content,
 * comments, URLs, identifiers or authored cascade/shorthands. */
export function resolveReadingViewportUnits(source, units) {
  // Tokenize in one native regex scan rather than slicing the remaining CSS at
  // every character. Embedded font data can make this stylesheet several MiB.
  const tokens =
    /\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\(\s*(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:\\[\s\S]|[^)\\])*)\s*\)|(?<![\w#\\-])[+-]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][+-]?\d+)?([sld]?v(?:min|max|[whib]))(?![\w-])/gi;
  return source.replace(tokens, (token, unit) =>
    unit && Number.isFinite(units[unit.toLowerCase()])
      ? parseFloat(token) * units[unit.toLowerCase()] + "px"
      : token,
  );
}
