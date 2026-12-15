import path from "node:path";

const origin = "https://document-placement.invalid/",
  pageUrl = (page) => new URL(page.split("/").map(encodeURIComponent).join("/"), origin),
  space = (character) => /[\t\n\f\r ]/u.test(character);

// URL preprocessing trims C0/space, not arbitrary Unicode whitespace: a
// nonbreaking space can be part of an authored relative filename.
export function urlReferenceInput(value) {
  let from = 0,
    to = value.length;
  while (from < to && value.charCodeAt(from) <= 32) from++;
  while (to > from && value.charCodeAt(to - 1) <= 32) to--;
  return value.slice(from, to).replaceAll("\t", "").replaceAll("\n", "").replaceAll("\r", "");
}

/** These are publication paths, not physical source filenames or URLs. The
 * compiler captures them with the other immutable invocation inputs. */
export function validateDocumentWebLocation(location) {
  if (location == null) return;
  if (!location || typeof location !== "object" || Array.isArray(location))
    throw TypeError("document Web location must name source and target publication paths");
  for (const key of ["source", "target"]) {
    const page = location[key];
    if (
      typeof page !== "string" ||
      !page ||
      page === "." ||
      page === ".." ||
      path.posix.isAbsolute(page) ||
      page.includes("\\") ||
      page.includes("\0") ||
      page.startsWith("../") ||
      path.posix.normalize(page) !== page
    )
      throw TypeError("invalid document Web " + key + " publication path");
  }
}

export function documentUriPlacement(location) {
  if (location == null) return null;
  validateDocumentWebLocation(location);
  if (location.source === location.target) return null;
  const source = pageUrl(location.source),
    target = pageUrl(location.target),
    directory = path.posix.dirname(target.pathname);
  return (value) => {
    // Same-document fragments have their own source identity placement. Keep
    // root-relative and external URLs at their original origin as well.
    const input = urlReferenceInput(value);
    if (!input || /^(?:#|[\\/]|[a-z][a-z0-9+.-]*:)/iu.test(input)) return value;
    let resolved;
    try {
      resolved = new URL(value, source);
    } catch {
      return value;
    }
    if (resolved.origin !== source.origin) return value;
    const relative = path.posix.relative(directory, resolved.pathname),
      trailing = resolved.pathname.endsWith("/") && relative ? "/" : "";
    // A colon in the first relative path segment must not become a scheme.
    const pathname = (relative.includes(":") && !relative.startsWith(".") ? "./" : "") + relative;
    return (pathname || "./") + trailing + resolved.search + resolved.hash;
  };
}

/** Walk the HTML srcset URL/descriptor boundaries without interpreting or
 * repairing descriptors. Commas inside data URLs and parenthesized future
 * descriptors are not candidate separators. Original punctuation is retained.
 * https://html.spec.whatwg.org/multipage/images.html#parse-a-srcset-attribute */
export function placeSrcset(value, place) {
  let index = 0,
    copied = 0;
  const result = [];
  while (index < value.length) {
    while (index < value.length && (space(value[index]) || value[index] === ",")) index++;
    const start = index;
    while (index < value.length && !space(value[index])) index++;
    let end = index;
    while (end > start && value[end - 1] === ",") end--;
    if (end > start) result.push(value.slice(copied, start), place(value.slice(start, end)));
    else result.push(value.slice(copied, end));
    copied = end;
    if (end < index) continue;
    let parentheses = false;
    while (index < value.length) {
      const character = value[index++];
      if (character === "(" && !parentheses) parentheses = true;
      else if (character === ")") parentheses = false;
      else if (character === "," && !parentheses) break;
    }
  }
  result.push(value.slice(copied));
  return result.join("");
}
