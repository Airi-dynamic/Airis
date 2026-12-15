import type { CSSProperties } from "react";
import { terminalTable, TERMINAL_CELL_GAP, type TerminalRow } from "../shared/terminal/terminal-table";
export function TerminalTable({ rows, right = [] }: { rows: TerminalRow[]; right?: number[] }) {
  const table = terminalTable(rows, right);
  return (
    <pre className="term-table" style={{ "--term-table-columns": String(table.columns) } as CSSProperties}>
      {table.rows.map((row, i) => (
        <span className={i === 0 ? "term-table-heading" : undefined} key={i}>
          {row.flatMap((cell, j) => [
            cell.href ? (
              <a
                className={["term-link", cell.className].filter(Boolean).join(" ")}
                href={cell.href}
                target="_blank"
                rel="noopener"
                key={`c${j}`}
              >
                {cell.text}
              </a>
            ) : (
              <span className={cell.className} key={`c${j}`}>
                {cell.text}
              </span>
            ),
            j < row.length - 1 ? TERMINAL_CELL_GAP : null,
          ])}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}
