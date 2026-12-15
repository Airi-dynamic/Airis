/** Freeze the compiler's visible gutter before native view zones can add gaps.
 * This is presentation only: it never creates source coordinates or infers a
 * mapping from a Context range. Invalid/incomplete labels use block numbering. */
export function captureCodeLineNumbering(code, lineCount) {
  const validCount = Number.isSafeInteger(lineCount) && lineCount > 0;
  const fallback = () =>
    Object.freeze({
      mode: "block",
      lineNumbers: (number) => String(number),
      lineNumbersMinChars: String(validCount ? lineCount : 1).length + 1,
    });
  if (!validCount) return fallback();
  const gutter = code?.getAttribute?.("data-code-gutter");
  if (gutter != null && typeof gutter !== "string") return fallback();
  let first = 0,
    previous = 0,
    sparse = false,
    widest = 1,
    count = 0,
    gutterAt = 0;
  const source = code?.parentElement?.dataset.codeNumbering === "source";
  for (const node of code?.children ?? []) {
    if (!node.classList?.contains("line")) continue;
    const label = node.getAttribute("data-code-line");
    if (typeof label !== "string") return fallback();
    if (source && label === "–") sparse = true;
    else {
      if (!/^[1-9]\d*$/u.test(label)) return fallback();
      const value = Number(label);
      if (!Number.isSafeInteger(value) || value <= previous) return fallback();
      if (!count) first = value;
      if (value !== first + count) sparse = true;
      previous = value;
    }
    if (sparse && !source) return fallback();
    widest = Math.max(widest, label.length);
    if (gutter != null) {
      const end = gutter.indexOf("\n", gutterAt);
      if (gutter.slice(gutterAt, end < 0 ? undefined : end) !== label) return fallback();
      gutterAt = end < 0 ? gutter.length + 1 : end + 1;
    }
    count++;
  }
  if (count !== lineCount || (gutter != null && gutterAt !== gutter.length + 1)) return fallback();
  if (sparse) {
    const labels =
      gutter?.split("\n") ??
      Array.from(code.children)
        .filter((node) => node.classList.contains("line"))
        .map((node) => node.getAttribute("data-code-line"));
    return Object.freeze({
      mode: "compiled",
      lineNumbers: (number) => labels[number - 1] ?? String(number),
      lineNumbersMinChars: widest + 1,
    });
  }
  // A proven contiguous range needs only its origin and extent. Retaining a
  // second string/label array per source block scales with the whole block.
  return Object.freeze({
    mode: "compiled",
    lineNumbers: (number) =>
      Number.isInteger(number) && number >= 1 && number <= count
        ? String(first + number - 1)
        : String(number),
    lineNumbersMinChars: String(first + count - 1).length + 1,
  });
}
