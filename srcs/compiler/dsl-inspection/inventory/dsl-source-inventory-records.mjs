import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Consumers keep one SQLite page and one syntax record at a time. Large
 * fields remain byte streams; composing a document never requires an array of
 * every block or a string containing the entire extraction. */
export class DslSourceInventory {
  constructor(directory, manifest) {
    this.directory = directory;
    this.manifest = manifest;
    this.database = new DatabaseSync(path.join(directory, "sources.sqlite"), { readOnly: true });
    this.database.exec("PRAGMA cache_size=-2048; PRAGMA temp_store=FILE");
  }
  page({ type, lane, source, after, limit = 128, order = "source" } = {}) {
    const conditions = [],
      values = [],
      inspectionOrder = order === "inspection",
      positionOrder = order === "position",
      columns = inspectionOrder
        ? "type,substr(key,1,1),source,start,key"
        : positionOrder
          ? "source,start,key"
          : "type,source,start,key";
    if (type !== undefined) {
      conditions.push("type=?");
      values.push(type);
    }
    if (lane !== undefined) {
      conditions.push("substr(key,1,1)=?");
      values.push(Number(lane).toString(16));
    }
    if (source !== undefined) {
      conditions.push("source=?");
      values.push(source);
    }
    if (after) {
      const cursor = [
        ...(!positionOrder ? [["type", after.type]] : []),
        ...(inspectionOrder ? [["substr(key,1,1)", after.key[0]]] : []),
        ["source", after.source],
        ["start", after.start],
        ["key", after.key],
      ].filter(
        ([column, value]) =>
          !(
            (column === "source" && source !== undefined && source === value) ||
            (column === "type" && type !== undefined && type === value) ||
            (column === "substr(key,1,1)" && lane !== undefined && Number(lane).toString(16) === value)
          ),
      );
      // Equality-bound fields are already fixed by WHERE. Leaving them in
      // the tuple makes SQLite rescan the source prefix instead of seeking
      // directly to the next (start,key) or inspection position.
      conditions.push(`(${cursor.map(([column]) => column)}) > (${cursor.map(() => "?")})`);
      values.push(...cursor.map(([, value]) => value));
    }
    const records = this.database
      .prepare(
        `SELECT * FROM blocks ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""}
       ORDER BY ${columns} LIMIT ?`,
      )
      .all(...values, limit);
    return { records, next: records.length === limit ? records.at(-1) : null };
  }
  async *records(options = {}) {
    let after = options.after;
    for (;;) {
      options.signal?.throwIfAborted();
      const page = this.page({ ...options, after });
      for (const record of page.records) {
        options.signal?.throwIfAborted();
        yield record;
      }
      if (!page.next) return;
      after = page.next;
    }
  }
  record(key) {
    return this.database.prepare("SELECT * FROM blocks WHERE key=?").get(key) ?? null;
  }
  source(identity) {
    return (
      this.database
        .prepare("SELECT identity,digest,capture,review_count FROM sources WHERE identity=?")
        .get(identity) ?? null
    );
  }
  *sources(signal) {
    for (const row of this.database
      .prepare("SELECT identity,digest,capture,review_count FROM sources ORDER BY identity")
      .iterate()) {
      signal?.throwIfAborted();
      yield row;
    }
  }
  /** Original syntax addresses only. A native producer must still establish
   * each member's presentation ownership; offsets are not logical geometry. */
  *members(source, signal) {
    for (const row of this.database
      .prepare("SELECT key,type,start,end FROM blocks WHERE source=? ORDER BY start,key")
      .iterate(source)) {
      signal?.throwIfAborted();
      yield row;
    }
  }
  *field(key, field, signal) {
    for (const { bytes } of this.database
      .prepare("SELECT bytes FROM chunks WHERE block=? AND field=? ORDER BY part")
      .iterate(key, field)) {
      signal?.throwIfAborted();
      yield bytes;
    }
  }
  *reviews(source, signal) {
    for (const row of this.database
      .prepare("SELECT ordinal,start,end,line,end_line FROM source_metadata WHERE source=? ORDER BY ordinal")
      .iterate(source)) {
      signal?.throwIfAborted();
      yield row;
    }
  }
  *reviewField(source, ordinal, signal) {
    for (const { bytes } of this.database
      .prepare("SELECT bytes FROM source_chunks WHERE source=? AND field=? ORDER BY part")
      .iterate(source, "review-" + ordinal)) {
      signal?.throwIfAborted();
      yield bytes;
    }
  }
  close() {
    this.database.close();
  }
}
