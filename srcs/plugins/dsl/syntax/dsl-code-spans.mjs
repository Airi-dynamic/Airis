/** Code-span lexical protection shared by parsers and presentation. No HTML dependencies. */
/** Protect exact-length backtick runs before interpreting DSL control markers.
 * Preserve the original bytes, including whitespace and delimiters; rendering
 * alone applies CommonMark code-span normalization. Unclosed runs stay literal.
 */
export function protectDslInlineCode(value) {
  const source = String(value ?? "");
  if (!source.includes("`")) return { text: source, restore: (input) => String(input ?? "") };
  const runs = [...source.matchAll(/`+/gu)],
    next = [],
    last = new Map(),
    spans = [];
  for (let i = runs.length - 1; i >= 0; i--) {
    next[i] = last.get(runs[i][0].length);
    last.set(runs[i][0].length, i);
  }
  let prefix = "\uE000";
  while (source.includes(prefix)) prefix += "\uE000";
  let text = "",
    offset = 0;
  for (let i = 0; i < runs.length; i++) {
    const end = next[i];
    if (end === undefined) continue;
    const startAt = runs[i].index,
      endAt = runs[end].index + runs[end][0].length;
    text += source.slice(offset, startAt) + prefix + spans.length + "\uE001";
    spans.push(source.slice(startAt, endAt));
    offset = endAt;
    i = end;
  }
  text += source.slice(offset);
  return {
    text,
    restore: (input) =>
      String(input ?? "").replace(
        new RegExp(prefix + "(\\d+)\uE001", "gu"),
        (_match, index) => spans[Number(index)],
      ),
  };
}
