import { readNativeSourceProgram } from "./logical-native-source-reader.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../storage/logical-range-store.mjs";

/** The caller supplies only a source root still owned by this output. Its
 * original, unplaced preparation never borrows a page's namespace or aliases.
 * Index it in the current source operation's existing disposable database. */
export async function ownedNativeSourceReuse({ store, product, signal }) {
  if (!product.previous || product.session.force) return null;
  const read = (ref) => readStoredLogicalRange(store, ref, signal);
  let reference, source;
  try {
    for await (const { value } of logicalRangeRows(product.previous, read, { signal })) {
      const candidate = await readNativeSourceProgram(store, value, signal);
      if (candidate.source !== product.source || candidate.implementation !== product.implementation)
        continue;
      reference = value;
      source = candidate;
      break;
    }
  } catch (error) {
    if (!["NATIVE_SOURCE_PROGRAM_UNAVAILABLE", "LOGICAL_RANGE_UNAVAILABLE"].includes(error.code)) throw error;
    return null;
  }
  if (!source) return null;
  let prepared, program;
  return {
    reference,
    input: source.input,
    contributions: {
      async initialize(database) {
        database.exec(
          "CREATE TABLE owned_native_prepared(occurrence TEXT PRIMARY KEY,input TEXT NOT NULL,value TEXT NOT NULL) WITHOUT ROWID; " +
            "CREATE TABLE owned_native_programs(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID",
        );
        const putPrepared = database.prepare("INSERT INTO owned_native_prepared VALUES(?,?,?)"),
          putProgram = database.prepare("INSERT OR IGNORE INTO owned_native_programs VALUES(?,?)");
        for await (const { value: row } of logicalRangeRows(source.nodes, read, { signal })) {
          if (row.unit?.prepared)
            putPrepared.run(row.unit.exportOccurrence, row.unit.input, JSON.stringify(row.unit.prepared));
          if (row.program?.locator) putProgram.run(row.program.locator.key, JSON.stringify(row.program));
        }
        prepared = database.prepare("SELECT value FROM owned_native_prepared WHERE occurrence=? AND input=?");
        program = database.prepare("SELECT value FROM owned_native_programs WHERE key=?");
      },
      async preparation(occurrence, input) {
        signal?.throwIfAborted();
        const row = prepared.get(occurrence, input);
        return row ? JSON.parse(row.value) : null;
      },
      // Native literal search has no closed page-search product. Its current
      // HTML5 context and reservation observations still run normally.
      prior: async () => null,
    },
    program(key) {
      const row = program?.get(key);
      return row ? JSON.parse(row.value) : null;
    },
  };
}
