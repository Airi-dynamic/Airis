import { setImmediate as yieldIO } from "node:timers/promises";

/** Operation-owned indexes for the canonical outline renderer. Both native
 * source composition and ordinary pages use this same bounded SQL state;
 * the renderer owns rich rows, numbering and section semantics. */
export function createNativeOutlineState(database) {
  database.exec(
    "CREATE TABLE native_outline_sections(identity TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID; CREATE TABLE native_outline_numbering(identity TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID",
  );
  const addSection = database.prepare("INSERT OR REPLACE INTO native_outline_sections VALUES(?,?)"),
    getSection = database.prepare("SELECT value FROM native_outline_sections WHERE identity=?"),
    addNumber = database.prepare("INSERT OR REPLACE INTO native_outline_numbering VALUES(?,?)"),
    getNumber = database.prepare("SELECT value FROM native_outline_numbering WHERE identity=?");
  return async (sections, signal) => {
    signal?.throwIfAborted();
    database.exec("DELETE FROM native_outline_sections; DELETE FROM native_outline_numbering");
    let captured = 0;
    for (const [id, section] of sections) {
      signal?.throwIfAborted();
      addSection.run(JSON.stringify(id), JSON.stringify(section));
      if (!(++captured % 256)) await yieldIO();
    }
    return {
      sections: {
        get(id) {
          const row = getSection.get(JSON.stringify(id));
          return row ? JSON.parse(row.value) : undefined;
        },
      },
      numbering: {
        get(id) {
          const row = getNumber.get(JSON.stringify(id));
          return row ? Number(row.value) : undefined;
        },
        set: (id, value) => addNumber.run(JSON.stringify(id), String(value)),
      },
    };
  };
}
