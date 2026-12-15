/** Pure frozen excerpt mapping, shared by compilation and binding recovery. */
import { digest } from "../../storage/cache/native-digest.mjs";
import { comparableLines } from "../../../render/code/excerpt-lines.mjs";
import { analyzeCodeDisplay } from "../../../scripts/authoring/comments/code-annotation-model.mjs";

export function prepareSourceLines(source, language) {
  const rows = comparableLines(source, language, {
    ignoreIndentation: false,
    ignoreTrailingWhitespace: true,
  });
  const offsets = [0];
  let offset = 0,
    start = 0;
  for (const match of source.matchAll(/\r\n|\r|\n/gu)) {
    offset += Buffer.byteLength(source.slice(start, match.index)) + match[0].length;
    offsets.push(offset);
    start = match.index + match[0].length;
  }
  return { rows, offsets };
}

function verifiedPrefix(row, original) {
  if (row.raw === original.raw) return row.raw;
  if (
    !row.protectedLiteral &&
    !original.protectedLiteral &&
    row.codeKey === original.codeKey &&
    row.codeKey &&
    row.raw.startsWith(row.codeKey) &&
    original.raw.startsWith(row.codeKey)
  )
    return row.codeKey;
  if (row.blank && original.blank) return "";
  if (
    row.kind === "comment" &&
    original.kind === "comment" &&
    !row.protectedLiteral &&
    !original.protectedLiteral
  )
    return "";
  return null;
}

function verifiedSegment(row, original) {
  const exact = verifiedPrefix(row, original);
  if (exact !== null) return { text: exact, displayStart: 0, sourceStart: 0, normalizedIndent: false };
  if (row.kind !== "code" || original.kind !== "code" || row.protectedLiteral || original.protectedLiteral)
    return null;
  const text = row.codeKey.trimStart();
  if (!text || text !== original.codeKey.trimStart()) return null;
  const displayIndent = /^[ \t]*/u.exec(row.raw)?.[0] ?? "";
  const sourceIndent = /^[ \t]*/u.exec(original.raw)?.[0] ?? "";
  if (
    !row.raw.slice(displayIndent.length).startsWith(text) ||
    !original.raw.slice(sourceIndent.length).startsWith(text)
  )
    return null;
  return {
    text,
    displayStart: Buffer.byteLength(displayIndent),
    sourceStart: Buffer.byteLength(sourceIndent),
    normalizedIndent: displayIndent !== sourceIndent,
  };
}

function pedagogicalOmission(row) {
  return /^\s*(?:\.{3}|…+)(?:\s*(?:\/\/|#).*)?$/.test(row.raw);
}

export function mapExcerptLines(
  display,
  source,
  range,
  language,
  prepared = prepareSourceLines(source, language),
  meta = "",
  sourceLines,
) {
  const comparison = { ignoreIndentation: false, ignoreTrailingWhitespace: true };
  const originals = prepared.rows,
    displayLines = String(display).split("\n"),
    sourceText = analyzeCodeDisplay({ text: display, language, meta }).sourceText,
    shown = comparableLines(sourceText, language, comparison);
  const spans = String(range)
    .split(",")
    .map((part) => {
      const match = /^L?(\d+)(?:-L?(\d+))?$/.exec(part.trim());
      if (!match) throw Error(`static navigation requires an exact source line range: ${range}`);
      const first = Number(match[1]),
        last = Number(match[2] ?? match[1]);
      if (
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        first < 1 ||
        last < first ||
        last > originals.length
      )
        throw Error("excerpt line range exceeds its locked source");
      return { first, last };
    });
  if (spans.some((span, index) => index && span.first <= spans[index - 1].last))
    throw Error("excerpt source ranges must be ordered and non-overlapping");
  const sourceRows = spans.flatMap((span) =>
    Array.from({ length: span.last - span.first + 1 }, (_, index) => span.first - 1 + index),
  );
  const direct =
    shown.length === sourceRows.length &&
    shown.every((row, index) => verifiedSegment(row, originals[sourceRows[index]]) !== null);
  const selected = new Map();
  if (direct) {
    shown.forEach((_, index) => selected.set(index, sourceRows[index]));
  } else {
    // The document may omit frozen source lines or insert pedagogical comments.
    // Align only code-bearing lines, and require the same unique monotone match
    // from both ends. An ambiguous duplicate never receives a guessed offset.
    const code = shown.flatMap((row, index) =>
      row.kind === "code" && !row.blank && !pedagogicalOmission(row) ? [[index, row]] : [],
    );
    if (!code.length) throw Error("excerpt has no verifiable source code lines");
    const compatible = (row, sourceRow) =>
      originals[sourceRow].kind === "code" && Boolean(verifiedSegment(row, originals[sourceRow]));
    // Repeated individual lines (map fields, returns, logging arguments) do
    // not make a unique contiguous excerpt ambiguous. Prove the whole code
    // sequence before falling back to the deliberately stricter subsequence
    // matcher used for excerpts with omissions.
    const contiguous = [];
    if (!shown.some(pedagogicalOmission)) {
      const pool = sourceRows.filter(
        (sourceRow) => originals[sourceRow].kind === "code" && !originals[sourceRow].blank,
      );
      for (let first = 0; first + code.length <= pool.length; first++) {
        if (!compatible(code[0][1], pool[first])) continue;
        if (code.every(([, row], offset) => compatible(row, pool[first + offset]))) {
          contiguous.push(pool.slice(first, first + code.length));
          if (contiguous.length > 1) break;
        }
      }
    }
    if (contiguous.length === 1) {
      code.forEach(([index], offset) => selected.set(index, contiguous[0][offset]));
    } else {
      const left = [],
        right = [];
      let cursor = 0;
      for (const [index, row] of code) {
        while (cursor < sourceRows.length && !compatible(row, sourceRows[cursor])) cursor++;
        if (cursor === sourceRows.length)
          throw Error(`excerpt code at display line ${index + 1} is not present in its locked source range`);
        left.push(cursor++);
      }
      cursor = sourceRows.length - 1;
      for (let index = code.length - 1; index >= 0; index--) {
        while (cursor >= 0 && !compatible(code[index][1], sourceRows[cursor])) cursor--;
        if (cursor < 0)
          throw Error(`excerpt code at display line ${code[index][0] + 1} has no ordered source match`);
        right[index] = cursor--;
      }
      for (let index = 0; index < code.length; index++) {
        if (left[index] !== right[index]) {
          // A brace/separator carries no identifier. Several indistinguishable
          // braces cannot justify an arbitrary source offset, so leave it inert.
          if (/^[{}();,]+$/.test(code[index][1].raw.trim())) continue;
          throw Error(`excerpt code at display line ${code[index][0] + 1} has ambiguous source positions`);
        }
        selected.set(code[index][0], sourceRows[left[index]]);
      }
    }
  }
  return shown.map((row, index) => {
    const displayRow = displayLines[index] ?? row.raw;
    const sourceRow = selected.get(index);
    if (sourceLines) sourceLines.push(sourceRow === undefined ? null : sourceRow + 1);
    if (sourceRow === undefined)
      return [
        String(index),
        {
          hash: digest(displayRow),
          segments: [],
          ...(pedagogicalOmission(row)
            ? { annotation: "omission" }
            : /^[{}();,]+$/.test(row.raw.trim())
              ? { annotation: "ambiguous-punctuation" }
              : row.kind === "comment"
                ? { annotation: "comment-only" }
                : {}),
        },
      ];
    const original = originals[sourceRow],
      mapping = verifiedSegment(row, original);
    if (mapping === null) throw Error("unverified source mapping");
    return [
      String(index),
      {
        hash: digest(displayRow),
        segments: mapping.text
          ? [
              [
                mapping.displayStart,
                mapping.displayStart + Buffer.byteLength(mapping.text),
                prepared.offsets[sourceRow] + mapping.sourceStart,
              ],
            ]
          : [],
        ...(mapping.normalizedIndent
          ? { annotation: "indentation-normalized" }
          : displayRow !== original.raw && mapping.text
            ? { annotation: "trailing-comment-or-whitespace" }
            : row.kind === "comment" && row.raw !== original.raw
              ? { annotation: "comment-only" }
              : {}),
      },
    ];
  });
}
