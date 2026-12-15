import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { publishContentBatch } from "../content-publication-buffer.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";

/** The completed scope range is already the local-product receipt. Reuse its
 * contribution bodies and exact pages in the current output catalog's spool;
 * no second persistent directory or source-product inventory is introduced. */
export async function stageReadingScopes(store, database, previous, signal) {
  database.exec(
    "CREATE TEMP TABLE prior_reading_scopes(ordinal INTEGER PRIMARY KEY,document TEXT NOT NULL UNIQUE,contribution TEXT,value TEXT NOT NULL); " +
      "CREATE INDEX prior_reading_scope_contribution ON prior_reading_scopes(contribution); " +
      "CREATE TEMP TABLE prior_reading_scope_pages(document TEXT PRIMARY KEY,start INTEGER NOT NULL,count INTEGER NOT NULL,reference TEXT NOT NULL) WITHOUT ROWID; " +
      "CREATE TEMP TABLE current_reading_scopes(ordinal INTEGER PRIMARY KEY,document TEXT NOT NULL UNIQUE,value TEXT NOT NULL)",
  );
  const insert = database.prepare("INSERT INTO prior_reading_scopes VALUES(?,?,?,?)"),
    page = database.prepare("INSERT INTO prior_reading_scope_pages VALUES(?,?,?,?)");
  let ordinal = 0;
  const visit = async (reference) => {
    const value = await readStoredLogicalRange(store, reference, signal);
    if (value.children) for (const child of value.children) await visit(child);
    else {
      const start = ordinal + 1;
      for (const { value: scope } of value.rows)
        insert.run(++ordinal, scope.document, scope.contribution ?? null, JSON.stringify(scope));
      if (value.rows.length)
        page.run(value.rows[0].value.document, start, value.rows.length, JSON.stringify(reference));
    }
  };
  if (previous) await visit(previous);
  const contribution = database.prepare("SELECT value FROM prior_reading_scopes WHERE contribution=?"),
    document = database.prepare("SELECT value FROM prior_reading_scopes WHERE document=?"),
    append = database.prepare("INSERT INTO current_reading_scopes(document,value) VALUES(?,?)");
  return {
    contribution: (body) => {
      const row = contribution.get(body);
      return row && JSON.parse(row.value);
    },
    document: (hash) => {
      const row = document.get(hash);
      return row && JSON.parse(row.value);
    },
    append(value) {
      append.run(value.document, JSON.stringify(value));
    },
    async finish() {
      const pending = new Map(),
        writer = new LogicalRangeWriter((bytes, hash) => {
          pending.set(hash, bytes);
          return logicalAddressFile(hash);
        }),
        next = database.prepare(
          "SELECT * FROM current_reading_scopes WHERE ordinal>? ORDER BY ordinal LIMIT 1",
        ),
        oldPage = database.prepare("SELECT * FROM prior_reading_scope_pages WHERE document=?"),
        matches = database.prepare(
          "SELECT count(*) AS count FROM prior_reading_scopes old JOIN current_reading_scopes current " +
            "ON current.ordinal=old.ordinal-?+? AND current.value=old.value WHERE old.ordinal>=? AND old.ordinal<?",
        );
      let after = 0;
      for (;;) {
        signal?.throwIfAborted();
        const row = next.get(after);
        if (!row) break;
        const prior = oldPage.get(row.document);
        if (
          prior &&
          matches.get(prior.start, row.ordinal, prior.start, prior.start + prior.count).count === prior.count
        ) {
          writer.appendRange(JSON.parse(prior.reference));
          after = row.ordinal + prior.count - 1;
        } else {
          writer.append(JSON.parse(row.value));
          after = row.ordinal;
        }
        if (pending.size >= 32) {
          await publishContentBatch(store, pending, signal);
          pending.clear();
        }
      }
      const root = writer.finish();
      await publishContentBatch(store, pending, signal);
      return root;
    },
  };
}
