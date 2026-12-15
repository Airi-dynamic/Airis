import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { storeLogicalRangeEntries } from "./logical-range-store.mjs";
import { logicalOutputValid } from "./logical-output-entries.mjs";
export {
  logicalOutputValid,
  applicationOutputValid,
  logicalOutputEntries,
  applicationOutputEntries,
} from "./logical-output-entries.mjs";

/** Compiler-only enumeration of a logical product's public resources. The
 * existing range format stores the completed closure; its directory pages
 * remain private CAS objects and do not become extra browser payloads. */
export class LogicalOutputCatalog {
  static async open(store, signal, { validate = logicalOutputValid } = {}) {
    signal?.throwIfAborted();
    await mkdir(store.root, { recursive: true });
    const directory = await mkdtemp(path.join(store.root, "logical-outputs-"));
    let database;
    try {
      database = new DatabaseSync(path.join(directory, "outputs.sqlite"));
      database.exec(
        "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE outputs(file TEXT PRIMARY KEY,hash TEXT NOT NULL) WITHOUT ROWID; BEGIN",
      );
      return new LogicalOutputCatalog(store, signal, directory, database, validate);
    } catch (error) {
      try {
        database?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
      throw error;
    }
  }
  constructor(store, signal, directory, database, validate = logicalOutputValid) {
    this.store = store;
    this.signal = signal;
    this.directory = directory;
    this.database = database;
    this.validate = validate;
    this.find = database.prepare("SELECT hash FROM outputs WHERE file=?");
    this.insert = database.prepare(
      "INSERT INTO outputs(file,hash) VALUES(?,?) ON CONFLICT(file) DO UPDATE SET hash=excluded.hash",
    );
  }
  has(hash) {
    return this.get(logicalAddressFile(hash)) === hash;
  }
  include(hash) {
    this.includeOutput(logicalAddressFile(hash), hash);
  }
  get(file) {
    return this.find.get(file)?.hash;
  }
  includeOutput(file, hash) {
    if (!this.validate(file, hash)) throw Error("Invalid output catalogue address: " + file);
    this.insert.run(file, hash);
  }
  clear() {
    this.database.exec("DELETE FROM outputs");
  }
  *entries() {
    for (const { file, hash } of this.database
      .prepare("SELECT file,hash FROM outputs ORDER BY file")
      .iterate()) {
      this.signal?.throwIfAborted();
      yield [file, hash];
    }
  }
  async finish() {
    this.signal?.throwIfAborted();
    // A completed closure is a CAS snapshot, not a durability boundary for
    // this disposable spool. A contribution may add its local scope or
    // ownership resources after taking the delivery snapshot; keep those
    // later inserts in the same transaction instead of auto-committing each.
    return storeLogicalRangeEntries(this.store, this.entries(), this.signal);
  }
  async dispose() {
    try {
      this.database.close();
    } finally {
      await rm(this.directory, { recursive: true, force: true });
    }
  }
}
