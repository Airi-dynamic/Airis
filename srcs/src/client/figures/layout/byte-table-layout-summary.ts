import type { DslTextMeasurement } from "../measurement/dsl-text-measurement";

export type ByteTableLayoutSummary = {
  range: number;
  size: number;
  source: number;
  description: number;
  targets: readonly (number | null)[];
  gap: number;
  maxColumn: number;
};

type Prepared = { summary: ByteTableLayoutSummary; identity: string };
const prepared = new WeakMap<HTMLElement, Prepared>();
export const preparedByteTableLayout = (table: HTMLElement) => prepared.get(table);

/** Numeric comparison columns and the source control remain beside the field.
 * Its name, meaning and note share the space left inside that same row. */
export function byteTableTracks(table: HTMLElement) {
  const row = table.querySelector<HTMLElement>(".bl-column-head,.bl-row")!,
    length = row.querySelector<HTMLElement>(":scope > .bl-size")!,
    origin = row.querySelector<HTMLElement>(":scope > .bl-sources")!,
    gap = parseFloat(getComputedStyle(table).columnGap) || 0;
  const box = row.getBoundingClientRect(),
    lengthBox = length.getBoundingClientRect();
  return {
    range: lengthBox.left - box.left - gap,
    size: lengthBox.width,
    source: getComputedStyle(origin).display !== "none" ? box.right - origin.getBoundingClientRect().left : 0,
    gap,
  };
}

export function byteTableReadingLayout(table: HTMLElement, measure: DslTextMeasurement) {
  const heading = table.querySelector<HTMLElement>(".bl-column-head .xt-code");
  let minimum = Math.max(
    prepared.get(table)?.summary.description ?? 0,
    heading ? measure.boxTextWidth(heading) + 2 : 0,
  );
  for (const cell of table.querySelectorAll<HTMLElement>(".bl-field-description > .xt-code"))
    minimum = Math.max(minimum, measure.minimumInlineWidth(cell) + 2);
  const tracks = prepared.get(table)?.summary ?? byteTableTracks(table),
    gap = parseFloat(getComputedStyle(table).columnGap) || 0,
    viewport = table.closest<HTMLElement>(".bl-layout-scroll")!.clientWidth,
    remainder = viewport - tracks.range - tracks.size - tracks.source - 3 * gap,
    metadataStacked = remainder < minimum,
    row = table.querySelector<HTMLElement>(".bl-column-head,.bl-row")!,
    inset = measure.horizontalBoxOf(getComputedStyle(row));
  // A long offset expression must not squeeze the field into a few glyphs.
  // Keep the numeric band intact and let its explanation use the next line.
  return { metadataStacked, available: Math.max(minimum, metadataStacked ? viewport - inset : remainder) };
}
export function setPreparedByteTableLayout(table: HTMLElement, value: Prepared) {
  prepared.set(table, value);
  table.style.setProperty("--bl-range-track", value.summary.range + "px");
  table.style.setProperty("--bl-size-track", value.summary.size + "px");
  table.style.setProperty("--bl-shared-source-track", value.summary.source + "px");
}
export function transferPreparedByteTableLayout(live: HTMLElement, source: HTMLElement) {
  const value = prepared.get(source);
  if (value) prepared.set(live, value);
  else prepared.delete(live);
}
