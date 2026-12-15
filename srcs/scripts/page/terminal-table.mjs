import { clean, terminalWidth, wrapTerminal } from "../../src/shared/terminal/terminal-cells.mjs";
export { wrapTerminal } from "../../src/shared/terminal/terminal-cells.mjs";
export function terminalTable(headers, rows, { columns = 100, right = [], shrink = [0, 1] } = {}) {
  const all = [headers, ...rows].map((row) => row.map(clean));
  const widths = headers.map((_, i) => Math.max(...all.map((row) => terminalWidth(row[i]))));
  const minimum = widths.map((width, i) => (shrink.includes(i) ? Math.min(width, i === 0 ? 10 : 4) : width));
  const total = () => widths.reduce((a, b) => a + b, 0) + 3 * (widths.length - 1);
  while (total() > columns) {
    const index = shrink.filter((i) => widths[i] > minimum[i]).sort((a, b) => widths[b] - widths[a])[0];
    if (index === undefined) return null;
    widths[index]--;
  }
  const lines = [];
  for (const [index, row] of all.entries()) {
    const cells = row.map((text, i) => wrapTerminal(text, widths[i]));
    for (let line = 0; line < Math.max(...cells.map((cell) => cell.length)); line++) {
      lines.push(
        cells
          .map((cell, i) => {
            const text = cell[line] ?? "",
              padding = " ".repeat(widths[i] - terminalWidth(text));
            return right.includes(i) ? padding + text : text + padding;
          })
          .join(" │ ")
          .trimEnd(),
      );
    }
    if (index === 0) lines.push(widths.map((width) => "─".repeat(width)).join("─┼─"));
  }
  return lines;
}
