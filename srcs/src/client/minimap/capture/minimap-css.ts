import { readCssIdentifier } from "../../../shared/css-identifier.mjs";

/** Keep author ID selectors effective after a mirror receives private IDs.
 * :is retains the original ID specificity. Declarations, url() references and
 * quoted attribute values are left to their own reference rewrite paths. */
function aliasIds(selector: string, rootSelector?: string, privateIds?: ReadonlyMap<string, string>): string {
  let result = "",
    at = 0,
    quote = "",
    brackets = 0;
  while (at < selector.length) {
    const char = selector[at];
    if (!quote && char === "/" && selector[at + 1] === "*") {
      const end = selector.indexOf("*/", at + 2);
      const next = end < 0 ? selector.length : end + 2;
      result += selector.slice(at, next);
      at = next;
      continue;
    }
    if (quote) {
      result += char;
      at++;
      if (char === "\\" && at < selector.length) result += selector[at++];
      else if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      result += char;
      at++;
      continue;
    }
    if (char === "[") brackets++;
    if (char === "]") brackets--;
    if (
      rootSelector &&
      !brackets &&
      selector.startsWith(":root", at) &&
      !/[\w-]/u.test(selector[at + 5] ?? "")
    ) {
      result += rootSelector;
      at += 5;
      continue;
    }
    if (char === "#" && !brackets) {
      const identifier = readCssIdentifier(selector.slice(at + 1));
      if (identifier) {
        const { source: token, value: id } = identifier;
        result += privateIds
          ? privateIds.has(id)
            ? "#" + CSS.escape(privateIds.get(id)!)
            : "#" + token
          : `:is(#${token},[data-minimap-origin-id=${JSON.stringify(id)}])`;
        at += token.length + 1;
        continue;
      }
    }
    result += char;
    at++;
  }
  return result;
}
let previous = "",
  previousRoot: string | undefined,
  previousFontFaces = false,
  cached = "";
function quotedEnd(source: string, start: number): number {
  const quote = source[start];
  let at = start;
  for (;;) {
    at = source.indexOf(quote, at + 1);
    if (at < 0) return source.length - 1;
    let slashes = 0;
    for (let i = at - 1; i >= 0 && source[i] === "\\"; i--) slashes++;
    if (slashes % 2 === 0) return at;
  }
}
/** selector() accepts one complex selector, rather than a comma-separated
 * list. Validate each top-level branch so ID aliases also preserve grouped
 * author rules; declarations and keyframe offsets must stay untouched. */
function validSelectorList(source: string): boolean {
  if (CSS.supports("selector(" + source + ")")) return true;
  let start = 0,
    depth = 0;
  const parts: string[] = [];
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      i++;
      continue;
    }
    if (char === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return false;
      i = end + 1;
      continue;
    }
    if (char === '"' || char === "'") {
      i = quotedEnd(source, i);
      continue;
    }
    if (char === "(" || char === "[") depth++;
    else if (char === ")" || char === "]") depth--;
    if (char === "," && !depth) {
      parts.push(source.slice(start, i));
      start = i + 1;
    }
  }
  if (!parts.length) return false;
  parts.push(source.slice(start));
  return parts.every((part) => CSS.supports("selector(" + part.trim() + ")"));
}
function rewriteMirrorStyle(
  css: string,
  rootSelector?: string,
  privateIds?: ReadonlyMap<string, string>,
  fontFaces = false,
): string {
  // CSSOM cssText loses pending var()-based shorthands when a longhand later
  // overrides one component (e.g. font + font-variant-numeric). Rewrite only
  // selector spans in the original text; every declaration remains verbatim.
  function rewrite(source: string): string {
    // Most bodies are declarations, including multi-megabyte embedded fonts.
    // They cannot contain selector spans; let the string engine skip them.
    if (!source.includes("{")) return source;
    let output = "",
      start = 0,
      comment = false,
      parens = 0;
    for (let i = 0; i < source.length; i++) {
      const char = source[i],
        next = source[i + 1];
      if (comment) {
        if (char === "*" && next === "/") {
          comment = false;
          i++;
        }
        continue;
      }
      if (char === "\\") {
        i++;
        continue;
      }
      if (char === "/" && next === "*") {
        comment = true;
        i++;
        continue;
      }
      if (char === '"' || char === "'") {
        i = quotedEnd(source, i);
        continue;
      }
      if (char === "(" || char === "[") parens++;
      else if (char === ")" || char === "]") parens--;
      if (parens) continue;
      if (char === ";") {
        output += source.slice(start, i + 1);
        start = i + 1;
        continue;
      }
      if (char !== "{") continue;
      let end = i + 1,
        depth = 1,
        c = false;
      for (; end < source.length; end++) {
        const ch = source[end],
          n = source[end + 1];
        if (c) {
          if (ch === "*" && n === "/") {
            c = false;
            end++;
          }
          continue;
        }
        if (ch === "\\") {
          end++;
          continue;
        }
        if (ch === "/" && n === "*") {
          c = true;
          end++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          end = quotedEnd(source, end);
          continue;
        }
        if (ch === "{") depth++;
        else if (ch === "}" && !--depth) break;
      }
      const header = source.slice(start, i),
        clean = header.replace(/\/\*[\s\S]*?\*\//gu, "").trim(),
        body = source.slice(i + 1, end);
      // Native shadow trees use the document's FontFaceSet. Copying embedded font
      // bytes into each mirror only reparses MB of data; it creates no isolated
      // font environment. Local content styles remain inside their own fragment.
      if (!privateIds && !fontFaces && /^@font-face\b/iu.test(clean)) {
        i = end;
        start = end + 1;
        continue;
      }
      const selector = !clean.startsWith("@") && !clean.startsWith("--") && validSelectorList(clean);
      const scope = /^@scope\b/iu.test(clean);
      output +=
        (selector || scope ? aliasIds(header, rootSelector, privateIds) : header) +
        "{" +
        (clean.startsWith("--") ? body : rewrite(body)) +
        (end < source.length ? "}" : "");
      i = end;
      start = end + 1;
    }
    return output + source.slice(start);
  }
  return rewrite(css);
}
/** A fragment's own stylesheet uses real private IDs. Only selector spans
 * change: hex colors, strings and declaration shorthands remain verbatim. */
export function namespaceMirrorStyle(css: string, ids: ReadonlyMap<string, string>): string {
  return rewriteMirrorStyle(css, undefined, ids);
}
export function mirrorReadingCss(
  css: string,
  rootSelector?: string,
  { fontFaces = false }: { fontFaces?: boolean } = {},
): string {
  if (css === previous && rootSelector === previousRoot && fontFaces === previousFontFaces) return cached;
  previous = css;
  previousRoot = rootSelector;
  previousFontFaces = fontFaces;
  return (cached = rewriteMirrorStyle(css, rootSelector, undefined, fontFaces));
}
