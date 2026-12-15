import { LogicalRange, logicalText, type LogicalRangeRef } from "../../logical/logical-range";
import { payloadDirectoryFromPage, type PayloadDirectory } from "../../resources/payload-directory";

export type TocTextSpan = { from: number; to: number };
export type TocIdentity = { id: string; depth: number; part: string; title?: string };
export type TocRowDescriptor = TocIdentity & {
  html: TocTextSpan;
  crumbText: TocTextSpan;
  sourceText: TocTextSpan;
  searchText: TocTextSpan;
};
export type PagedToc = {
  version: 4;
  prefix: string;
  suffix: string;
  rows: LogicalRangeRef;
  text: LogicalRangeRef;
  markup: LogicalRangeRef;
  ids: LogicalRangeRef;
};
/** The page owns only these immutable roots. Decoded directory and text pages
 * use LogicalRange's shared byte budget, including across destination previews. */
export class TocSource {
  readonly rows: LogicalRange<TocRowDescriptor>;
  private text: LogicalRange<string>;
  private markup: LogicalRange<string>;
  private ids: LogicalRange<{ id: string; ordinal: number }>;
  constructor(
    readonly root: PagedToc,
    base = document.baseURI,
    directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  ) {
    this.rows = new LogicalRange(root.rows, base, undefined, directory);
    this.text = new LogicalRange(root.text, base, undefined, directory);
    this.markup = new LogicalRange(root.markup, base, undefined, directory);
    this.ids = new LogicalRange(root.ids, base, undefined, directory);
  }
  async field(
    row: TocRowDescriptor,
    field: "html" | "crumbText" | "sourceText" | "searchText",
    signal: AbortSignal,
  ): Promise<string> {
    const span = row[field],
      chunks: string[] = [];
    for await (const chunk of logicalText(
      field === "html" ? this.markup : this.text,
      span.from,
      span.to,
      signal,
    ))
      chunks.push(chunk);
    return chunks.join("");
  }
  /** Scan text in authored order with one text cursor, rather than locating
   * both ends of every field and repeatedly descending the same directories. */
  async *entries(
    signal: AbortSignal,
  ): AsyncGenerator<{ ordinal: number; row: TocRowDescriptor; sourceText: string; searchText: string }> {
    const text = logicalText(this.text, 0, this.text.root.extent, signal, true);
    let chunk = "",
      offset = 0,
      position = 0;
    const consume = async (span: TocTextSpan, retain: boolean) => {
      if (
        !Number.isSafeInteger(span.from) ||
        !Number.isSafeInteger(span.to) ||
        span.from < position ||
        span.to < span.from ||
        span.to > this.text.root.extent
      )
        throw Error("目录文字区间与顺序不一致");
      const parts: string[] = [];
      while (position < span.to) {
        if (offset === chunk.length) {
          const next = await text.next();
          if (next.done) throw Error("目录文字范围缺失");
          chunk = next.value;
          offset = 0;
        }
        const length = Math.min(chunk.length - offset, span.to - position);
        const from = Math.max(0, span.from - position);
        if (retain && from < length) parts.push(chunk.slice(offset + from, offset + length));
        offset += length;
        position += length;
      }
      return parts.join("");
    };
    try {
      for await (const { ordinal, value: row } of this.rows.range(0, this.rows.root.count, signal, {
        prefetch: true,
      })) {
        await consume(row.crumbText, false);
        const sourceText = await consume(row.sourceText, true),
          searchText = await consume(row.searchText, true);
        yield { ordinal, row, sourceText, searchText };
      }
    } finally {
      await text.return(undefined);
    }
  }
  async find(id: string, signal: AbortSignal): Promise<TocRowDescriptor | null> {
    let from = 0,
      to = this.ids.root.count;
    while (from < to) {
      const middle = Math.floor((from + to) / 2),
        row = await this.ids.get(middle, signal);
      if (row.id < id) from = middle + 1;
      else if (row.id > id) to = middle;
      else return this.rows.get(row.ordinal, signal);
    }
    return null;
  }
}
