import { readerSourcePositions } from "../reader/preferences/reader-feature-panel.mjs";
import { bytePosition, positionByte } from "../../shared/source/code-windows.mjs";

/** Translate only compiler-proven source segments; authored comments and omitted
 * source never acquire guessed coordinates for hints or diagnostics. */
export function createCodeSourceCoordinates(record, query) {
  let mappings, fullPositions, fullRows;
  const bytes = (text) => new TextEncoder().encode(text).length;
  async function rows() {
    if (record.binding) {
      if (fullRows) return fullRows;
      const text = record.binding.text;
      fullPositions ??= record.binding.positions ?? readerSourcePositions(text);
      return (fullRows = [
        {
          local: 1,
          text,
          segments: [[0, record.binding.byteLength ?? bytes(text), record.binding.start]],
          whole: true,
        },
      ]);
    }
    if (!mappings) {
      const context = record.host?.closest("[data-symbols-map]");
      if (!context) return [];
      const nodes = [...record.host.querySelectorAll("[data-symbol-line]")];
      mappings = (async () => {
        const result = [];
        for (let at = 0; at < nodes.length; at += 64) {
          const part = nodes.slice(at, at + 64);
          const answer = await query({
            op: "excerptMappings",
            map: JSON.parse(context.dataset.symbolsMap),
            lines: part.map((node) => ({ line: Number(node.dataset.symbolLine), text: node.textContent })),
          });
          answer.lines.forEach((line, index) =>
            result.push({
              local: at + index + 1 - record.start,
              text: part[index].textContent,
              segments: line.segments,
            }),
          );
        }
        return result;
      })().catch((error) => {
        mappings = null;
        throw error;
      });
    }
    return mappings;
  }
  async function ranges(range) {
    const result = [];
    for (const row of await rows()) {
      if (row.whole) {
        result.push({
          start:
            record.binding.start +
            fullPositions.byteOffset({ lineNumber: range.startLineNumber, column: range.startColumn }),
          end:
            record.binding.start +
            fullPositions.byteOffset({ lineNumber: range.endLineNumber, column: range.endColumn }),
        });
        continue;
      }
      if (row.local < range.startLineNumber || row.local > range.endLineNumber) continue;
      const from =
        row.local === range.startLineNumber
          ? positionByte(row.text, { lineNumber: 1, column: range.startColumn })
          : 0;
      const to =
        row.local === range.endLineNumber
          ? positionByte(row.text, { lineNumber: 1, column: range.endColumn })
          : bytes(row.text);
      for (const [left, right, source] of row.segments) {
        const a = Math.max(left, from),
          b = Math.min(right, to);
        if (a < b) result.push({ start: source + a - left, end: source + b - left });
      }
    }
    return result;
  }
  function projectedRange(row, left, source, start, end) {
    const from = row.whole ? fullPositions(start - source) : bytePosition(row.text, left + start - source);
    const to = row.whole ? fullPositions(end - source) : bytePosition(row.text, left + end - source);
    return {
      startLineNumber: row.local + from.lineNumber - 1,
      startColumn: from.column,
      endLineNumber: row.local + to.lineNumber - 1,
      endColumn: to.column,
    };
  }
  async function rangeAt(start, end = start) {
    for (const row of await rows())
      for (const [left, right, source] of row.segments) {
        if (start < source || end > source + right - left) continue;
        return projectedRange(row, left, source, start, end);
      }
    return null;
  }
  /** Diagnostics may cross omitted source and author comments. Paint each
   * witnessed intersection separately; a whole-file/window row stays contiguous. */
  async function rangesAt(start, end = start) {
    const result = [];
    for (const row of await rows())
      for (const [left, right, source] of row.segments) {
        const from = Math.max(start, source),
          to = Math.min(end, source + right - left);
        if (from > to || (start !== end && from === to)) continue;
        result.push(projectedRange(row, left, source, from, to));
      }
    return [...new Map(result.map((range) => [JSON.stringify(range), range])).values()];
  }
  return { ranges, rangeAt, rangesAt };
}
