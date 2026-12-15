import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

/** Exact occurrence uniqueness without retaining a document-sized Set.
 * Small traversals stay in memory; a larger traversal keeps the same UTF-16
 * identities in a disposable, bounded-cache SQLite table. No hash substitutes
 * for equality and this scratch table never becomes a published authority. */
export class DistinctKeySpool {
  #keys = new Set();
  #bytes = 0;
  #directory;
  #database;
  #insert;
  constructor(root, signal) {
    this.root = root;
    this.signal = signal;
  }
  async claim(key) {
    this.signal?.throwIfAborted();
    if (this.#database) return this.#insert.run(JSON.stringify(key)).changes === 1;
    if (this.#keys.has(key)) return false;
    const charge = key.length * 2 + 64;
    if (this.#keys.size < 4096 && this.#bytes + charge <= 1024 ** 2) {
      this.#keys.add(key);
      this.#bytes += charge;
      return true;
    }
    this.#directory = await mkdtemp(path.join(this.root, "distinct-keys-"));
    this.signal?.throwIfAborted();
    this.#database = new DatabaseSync(path.join(this.#directory, "keys.sqlite"));
    this.#database.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE keys(value TEXT PRIMARY KEY) WITHOUT ROWID; BEGIN",
    );
    this.#insert = this.#database.prepare("INSERT OR IGNORE INTO keys VALUES(?)");
    for (const value of this.#keys) this.#insert.run(JSON.stringify(value));
    this.#keys.clear();
    this.#bytes = 0;
    return this.#insert.run(JSON.stringify(key)).changes === 1;
  }
  async dispose() {
    this.#keys.clear();
    this.#bytes = 0;
    try {
      this.#database?.close();
    } finally {
      if (this.#directory) await rm(this.#directory, { recursive: true, force: true });
    }
  }
}
