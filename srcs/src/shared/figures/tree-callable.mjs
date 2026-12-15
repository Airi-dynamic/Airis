/**
 * A call-chain node is operational by definition.  Only a complete qualified
 * identifier is eligible: expressions, prose, fields and already explicit
 * signatures are left untouched.  This keeps `Class::field` in ordinary prose
 * conservative while rendering `Class::method` call nodes as `Class::method()`.
 */
export function normalizeTreeCallable(value, enabled = true, allowRolePrefix = false) {
  const text = String(value ?? "").trim();
  if (!enabled || /[()]/u.test(text)) return text;
  const qualified = String.raw`(?:~?[A-Za-z_$][A-Za-z0-9_$]*::)+~?[A-Za-z_$][A-Za-z0-9_$]*`;
  if (new RegExp(`^${qualified}$`, "u").test(text)) {
    return `${text}()`;
  }
  if (allowRolePrefix) {
    const match = new RegExp(
      `^((?:reader|writer|handler|callback|caller|entry|function)\\s+)(${qualified})$`,
      "u",
    ).exec(text);
    if (match) return `${match[1]}${match[2]}()`;
  }
  return text;
}
