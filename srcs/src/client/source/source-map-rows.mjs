import { createReaderTaskBudget } from "../virtual/cooperative-yield.ts";

/** Native proportional minimaps draw only the leftmost visible pixels of a
 * bounded line interval. Read those real prefixes through the source index;
 * skipping the rest of a giant line uses its next logical address. */
export class SourceMapRows {
  constructor(load) {
    this.load = load;
    this.windows = new Map();
  }
  async window(address, signal) {
    signal.throwIfAborted();
    for (const [key, value] of this.windows) {
      const found =
        address.offset !== undefined
          ? address.offset >= value.part.start && address.offset < value.part.end
          : value.rows.get(address.position.lineNumber)?.column === 1;
      if (found) {
        this.windows.delete(key);
        this.windows.set(key, value);
        return value;
      }
    }
    const part = await this.load(address, signal);
    signal.throwIfAborted();
    const rows = new Map(),
      encoder = new TextEncoder(),
      geometry = part.geometry;
    let at = geometry.skipUnits,
      line = geometry.lineNumber,
      column = geometry.column,
      bytes = part.start + geometry.skipBytes,
      tokenRow = geometry.skipUnits && part.text[0] === "\n" ? 1 : 0;
    const breaks = /\r\n|\r|\n/gu;
    breaks.lastIndex = at;
    for (;;) {
      const match = breaks.exec(part.text),
        end = match?.index ?? part.text.length,
        text = part.text.slice(at, end);
      rows.set(line, {
        text,
        column,
        start: bytes,
        complete: Boolean(match) || part.end === part.bytes,
        runs: part.code.lines[tokenRow] ?? [],
        palette: part.code.palette,
        shift: tokenRow === 0 && at === 1 ? 1 : 0,
      });
      if (!match) break;
      const next = end + match[0].length;
      bytes += encoder.encode(part.text.slice(at, next)).length;
      at = next;
      line++;
      column = 1;
      tokenRow++;
    }
    const value = { part, rows };
    this.windows.set(part.start, value);
    while (this.windows.size > 4) this.windows.delete(this.windows.keys().next().value);
    return value;
  }
  async prefix(line, limit, signal) {
    let window = await this.window({ position: { lineNumber: line, column: 1 } }, signal),
      row = window.rows.get(line),
      text = "";
    const tokens = [],
      start = row.start;
    for (;;) {
      const part = row.text.slice(0, limit - text.length),
        shift = text.length;
      let style = row.runs[1] ?? 0;
      for (let at = 0; at < row.runs.length; at += 2) {
        const from = row.runs[at] - row.shift;
        if (from <= 0) style = row.runs[at + 1];
        else break;
      }
      tokens.push([shift, style, row.palette]);
      for (let at = 0; at < row.runs.length; at += 2) {
        const from = row.runs[at] - row.shift;
        if (from >= part.length) break;
        if (from > 0) tokens.push([shift + from, row.runs[at + 1], row.palette]);
      }
      text += part;
      if (row.complete || text.length >= limit) break;
      window = await this.window({ offset: window.part.end }, signal);
      row = window.rows.get(line);
      if (!row) break;
    }
    return { line, start, text, tokens };
  }
  async range(from, to, limit, signal) {
    const rows = new Map(),
      budget = createReaderTaskBudget(signal);
    for (let line = from; line <= to; line++) {
      rows.set(line, await this.prefix(line, limit, signal));
      const pending = budget();
      if (pending) await pending;
    }
    signal.throwIfAborted();
    return rows;
  }
}
