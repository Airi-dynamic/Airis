/** Relative source glob grammar shared by coverage and frozen-source audits. */
export function globRegex(pattern) {
  if (
    typeof pattern !== "string" ||
    !pattern ||
    pattern.startsWith("/") ||
    pattern.split("/").some((s) => s === ".." || s === "." || !s) ||
    /[\\[\]!]/u.test(pattern)
  ) {
    throw new Error(`非法相对 glob: ${pattern}`);
  }
  let regex = "^";
  let brace = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "{") {
      if (brace || !/^\{[^{}]+,[^{}]+\}/u.test(pattern.slice(i)))
        throw new Error(`非法 brace glob: ${pattern}`);
      brace = true;
      regex += "(?:";
    } else if (ch === "}") {
      if (!brace) throw new Error(`非法 brace glob: ${pattern}`);
      brace = false;
      regex += ")";
    } else if (ch === "," && brace) regex += "|";
    else if (ch === "*" && pattern[i + 1] === "*") {
      if ((i && pattern[i - 1] !== "/") || (pattern[i + 2] && pattern[i + 2] !== "/")) {
        throw new Error(`** 必须独占路径段: ${pattern}`);
      }
      i += 1;
      if (pattern[i + 1] === "/") {
        regex += "(?:.*/)?";
        i += 1;
      } else regex += ".*";
    } else if (ch === "*") regex += "[^/]*";
    else if (ch === "?") regex += "[^/]";
    else regex += ch.replace(/[.$^+()|]/gu, "\\$&");
  }
  if (brace) throw new Error(`未闭合 brace glob: ${pattern}`);
  return new RegExp(regex + "$", "u");
}
