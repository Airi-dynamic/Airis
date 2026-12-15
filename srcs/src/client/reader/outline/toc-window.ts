type PreparedRow = { controller: AbortController; job: Promise<void>; markup?: string };
/** Each view owns a bounded set of requested rows. Overlapping windows retain
 * useful work; leaving the window releases both preparation and source text. */
export class TocWindow<T> {
  constructor(private readonly prepare: (record: T, signal: AbortSignal) => Promise<string>) {}
  private rows = new Map<T, PreparedRow>();
  private order: T[] = [];
  private pending = Promise.resolve();
  request(records: T[]): Promise<void> {
    if (records.length === this.order.length && records.every((record, i) => record === this.order[i]))
      return this.pending;
    const next = new Map<T, PreparedRow>();
    for (const record of records) {
      let entry = this.rows.get(record);
      if (!entry) {
        const controller = new AbortController();
        entry = { controller, job: Promise.resolve() };
        const prepared = entry;
        prepared.job = this.prepare(record, controller.signal).then((markup) => {
          controller.signal.throwIfAborted();
          prepared.markup = markup;
        });
      }
      next.set(record, entry);
    }
    for (const [record, entry] of this.rows) if (!next.has(record)) entry.controller.abort();
    this.rows = next;
    this.order = records;
    return (this.pending = Promise.all([...next.values()].map((entry) => entry.job)).then(() => {}));
  }
  available(records: T[]): boolean {
    return records.every((record) => this.rows.get(record)?.markup !== undefined);
  }
  get(record: T): string | undefined {
    return this.rows.get(record)?.markup;
  }
  clear() {
    for (const row of this.rows.values()) row.controller.abort();
    this.rows.clear();
    this.order = [];
    this.pending = Promise.resolve();
  }
}
