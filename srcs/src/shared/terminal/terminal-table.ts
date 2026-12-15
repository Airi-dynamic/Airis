/** Printable columns: the browser measures the real glyphs, so no cell carries ASCII padding. */
export interface TerminalCell {
  text: string;
  href?: string;
  className?: string;
}
export type TerminalRow = TerminalCell[];
export { terminalWidth } from "./terminal-cells.mjs";
import { clean as cleanCell } from "./terminal-cells.mjs";

/**
 * 单元格之间的空白文本：浏览器把它当纯空白丢弃，不占网格列，但选中复制下来的
 * 文本仍然分得开。可见的列间距是 CSS 的 `2ch`，两者都对应两个 ASCII 格。
 */
export const TERMINAL_CELL_GAP = "  ";

/**
 * 清洗单元格，并给出渲染器要搭的网格：列数，以及需要右对齐的列上的标记类。
 *
 * 这里曾经按「CJK 与 emoji 占两格」自己补空格来对齐。那只在字体的中日韩字形
 * 恰好是拉丁字形两倍宽时成立；实测终端字体栈下 8.4375px 的 ASCII 配上 14px
 * 的 CJK 就是 1.66 倍，补出来的空格与实际渲染宽度各走各的，目录表整列漂移。
 * 列宽现在是浏览器的 max-content 轨道，字体要怎么量就怎么量。
 */
export function terminalTable(
  rows: TerminalRow[],
  right: number[] = [],
): { rows: TerminalRow[]; columns: number } {
  const cleaned = rows.map((row) => row.map((cell) => ({ ...cell, text: cleanCell(cell.text) })));
  return {
    columns: Math.max(0, ...cleaned.map((row) => row.length)),
    rows: cleaned.map((row) =>
      row.map((cell, i) =>
        right.includes(i)
          ? { ...cell, className: [cell.className, "term-table-right"].filter(Boolean).join(" ") }
          : cell,
      ),
    ),
  };
}
