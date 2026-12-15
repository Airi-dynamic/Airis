import { measureSuffixRows, type SuffixRow } from "./suffix-text-layout";
import type { DslTextMeasurement } from "../measurement/dsl-text-measurement";
import { byteTableReadingLayout, preparedByteTableLayout } from "./byte-table-layout-summary";

const matrixFocusRefresh = new WeakMap<HTMLElement, () => void>();
function bindMatrixReadingFocus(block: HTMLElement) {
  if (!block.classList.contains("matrix")) return;
  const bound = matrixFocusRefresh.get(block);
  if (bound) {
    bound();
    return;
  }
  let column: string | undefined;
  const refresh = () => {
    for (const item of block.querySelectorAll<HTMLElement>("[data-mx-column]"))
      item.classList.toggle("is-reading-focus", column !== undefined && item.dataset.mxColumn === column);
  };
  matrixFocusRefresh.set(block, refresh);
  const select = (target: EventTarget | null) => {
    const cell = target instanceof Element ? target.closest<HTMLElement>("[data-mx-column]") : null;
    column = cell && block.contains(cell) ? cell.dataset.mxColumn : undefined;
    refresh();
  };
  block.addEventListener("pointerover", (event) => select(event.target));
  block.addEventListener("pointerleave", () =>
    select(block.contains(document.activeElement) ? document.activeElement : null),
  );
  block.addEventListener("focusin", (event) => select(event.target));
  block.addEventListener("focusout", (event) => select(event.relatedTarget));
}

export function tabularSuffixRows(block: HTMLElement, measure: DslTextMeasurement): SuffixRow[] {
  const tables = new Map<HTMLElement, ReturnType<typeof byteTableReadingLayout>>();
  return [
    ...block.querySelectorAll<HTMLElement>(".mx-line,.mx-rowhead,.mx-colhead,.bl-field-description"),
  ].flatMap((host) => {
    const cells = [
      host.querySelector<HTMLElement>(":scope > .xt-code,:scope > .mx-heading-label"),
      host.querySelector<HTMLElement>(":scope > .xt-ret"),
      host.querySelector<HTMLElement>(":scope > .xt-note"),
    ];
    for (let index = 0; index < cells.length; index++) {
      const cell = cells[index];
      if (cell && (getComputedStyle(cell).display === "none" || !cell.textContent?.trim()))
        cells[index] = null;
    }
    // A plain comparison cell needs its grid column's width. Giving it a
    // standalone suffix width would reserve it before the columns negotiate.
    if (host.matches(".mx-line,.mx-rowhead,.mx-colhead") && !cells[1] && !cells[2]) return [];
    const primary = cells.find((node): node is HTMLElement => Boolean(node));
    if (!primary) return [];
    const table = host.closest<HTMLElement>(".bl-table");
    if (table && !tables.has(table)) tables.set(table, byteTableReadingLayout(table, measure));
    return [
      {
        host,
        primary,
        fields: cells.slice(1).map((node) => (node === primary ? null : node)),
        group: host.closest(".mx-cell,.bl-table") ?? host.parentElement,
        available: table ? tables.get(table)!.available : undefined,
      },
    ];
  });
}

/** Comparison axes remain table columns. Each cell owns its text, result and
 * explanation, including continuation bands in that same comparison cell. */
export function createTabularTextLayout(measure: DslTextMeasurement) {
  return (block: HTMLElement) => {
    const rows = tabularSuffixRows(block, measure),
      tables = new Map(
        [...block.querySelectorAll<HTMLElement>(".bl-table")].map((table) => [
          table,
          byteTableReadingLayout(table, measure),
        ]),
      ),
      receipt = rows
        .map((row) => (row.group instanceof HTMLElement ? preparedByteTableLayout(row.group) : undefined))
        .find(Boolean);
    const layout = measureSuffixRows(
      rows,
      measure,
      block.querySelector<HTMLElement>(".mx-scroll,.bl-layout-scroll")?.clientWidth || 640,
      receipt
        ? {
            gap: receipt.summary.gap,
            maxColumn: receipt.summary.maxColumn,
            target: (group, layer) =>
              group instanceof HTMLElement
                ? (preparedByteTableLayout(group)?.summary.targets[layer] ?? undefined)
                : undefined,
          }
        : undefined,
    );
    return () => {
      for (const [table, value] of tables)
        table.classList.toggle("bl-metadata-stacked", value.metadataStacked);
      layout.apply();
      bindMatrixReadingFocus(block);
      for (const row of rows) {
        const value = row.group instanceof HTMLElement && preparedByteTableLayout(row.group);
        if (value) row.host.style.minWidth = value.summary.description + "px";
      }
    };
  };
}
