import { createHash } from "node:crypto";

// Numeric names remain readable in previously prepared static artifacts.
export const CODE_TOKEN_CLASS_SOURCE = "(?:airi-t-[A-Za-z0-9_-]{11}|airi-token-[0-9]+)";
export function codeTokenClass(rules) {
  return "airi-t-" + createHash("sha256").update(rules).digest().subarray(0, 8).toString("base64url");
}

/** Allocation is content-defined, not traversal-defined. Fail on a truncated
 * digest collision rather than silently style a different rule. Only new rules
 * scan the small palette; token visits never repeat this allocation check. */
export function reserveCodePaletteRule(palette, rules) {
  if (palette.has(rules)) return palette.get(rules);
  const name = codeTokenClass(rules);
  for (const [otherRule, otherName] of palette)
    if (otherName === name && otherRule !== rules) throw Error("code palette identity collision");
  palette.set(rules, name);
  return name;
}
