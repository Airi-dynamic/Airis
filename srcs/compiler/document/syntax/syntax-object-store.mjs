/** Per-document physical container for the existing logical syntax CAS.
 * Objects retain their hashes; one generation commits before its locator is
 * published. The enclosing renderer reader lease protects this derived data. */
import path from "node:path";
import { mkdir, lstat, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { admitSemanticWrite } from "../../storage/storage-observation.mjs";

const invalid = () =>
  Object.assign(Error("invalid packed Markdown syntax"), { code: "MARKDOWN_SYNTAX_INVALID" });
const address = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const incarnation = (value) =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value);
export const corruptSyntaxStore = (error) =>
  error?.code === "MARKDOWN_SYNTAX_INVALID" ||
  (error?.code === "ERR_SQLITE_ERROR" &&
    ([11, 26].includes(error.errcode & 255) ||
      ((error.errcode & 255) === 1 &&
        /no such (?:table|column)|malformed database schema/u.test(error.message))));
export const busySyntaxStore = (error) =>
  error?.code === "ERR_SQLITE_ERROR" && [5, 6].includes(error.errcode & 255);

export async function openSyntaxObjectStore(cache, document, implementation, { write = false, signal } = {}) {
  const root = path.join(cache, "syntax-packs", keyOf("markdown-syntax-pack/1", implementation, document));
  const file = path.join(root, "syntax.sqlite");
  const stat = await lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (stat && !stat.isFile())
    throw Object.assign(Error("syntax container is not a regular file: " + file), {
      code: stat.isDirectory() ? "EISDIR" : "EINVAL",
    });
  if (!stat && !write) return null;
  signal?.throwIfAborted();
  if (write) {
    await admitSemanticWrite(file, 64 * 1024);
    await mkdir(root, { recursive: true });
  }
  const physicalRoot = await realpath(root);
  let database,
    transaction = false,
    closed = false,
    pending = new Map(),
    pendingBytes = 0,
    bindings = [];
  try {
    database = new DatabaseSync(file, { readOnly: !write });
    // This optional cache must never synchronously wait for a writer whose
    // continuation could need this same event loop. Contention is a cache miss.
    database.exec("PRAGMA busy_timeout=0; PRAGMA cache_size=-8192;");
    if (write) {
      database.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS syntax_objects (hash TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS syntax_container (id INTEGER PRIMARY KEY CHECK(id=1), incarnation TEXT NOT NULL);",
      );
      database.exec("BEGIN IMMEDIATE");
      transaction = true;
      database
        .prepare("INSERT OR IGNORE INTO syntax_container(id,incarnation) VALUES(1,?)")
        .run(randomUUID());
    }
    const identity = database
      .prepare("SELECT incarnation FROM syntax_container WHERE id=1")
      .get()?.incarnation;
    if (!incarnation(identity)) throw invalid();
    // A retained native node can outlive an eviction between reader leases.
    // Only this physical database incarnation witnesses its persisted closure.
    const bindingIdentity = physicalRoot + "\0" + identity;
    const select = database.prepare("SELECT value FROM syntax_objects WHERE hash=?");
    const batchSelects = new Map();
    const insert = write
      ? database.prepare(
          "INSERT INTO syntax_objects(hash,value) VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET value=excluded.value WHERE syntax_objects.value!=excluded.value",
        )
      : null;
    // Each SQLite result owns its Uint8Array. A Buffer view retains that backing
    // memory; every exact view is hashed before a read-only consumer borrows it.
    const read = (hash) => {
      if (!address(hash)) throw invalid();
      signal?.throwIfAborted();
      const row = select.get(hash);
      if (!row) return null;
      const bytes = Buffer.from(row.value.buffer, row.value.byteOffset, row.value.byteLength);
      if (digest(bytes) !== hash) throw invalid();
      return bytes;
    };
    const flush = async () => {
      if (!pending.size) return;
      await admitSemanticWrite(file, 3 * (pendingBytes + pending.size * 128));
      signal?.throwIfAborted();
      for (const [hash, bytes] of pending) insert.run(hash, bytes);
      pending.clear();
      pendingBytes = 0;
    };
    return Object.freeze({
      root,
      bindingIdentity,
      get: read,
      async getMany(hashes) {
        const unique = [...new Set(hashes)],
          values = new Map();
        for (const hash of unique) if (!address(hash)) throw invalid();
        for (let at = 0; at < unique.length; at += 128) {
          signal?.throwIfAborted();
          const batch = unique.slice(at, at + 128);
          let select = batchSelects.get(batch.length);
          if (!select) {
            select = database.prepare(
              "SELECT hash,value FROM syntax_objects WHERE hash IN (" + batch.map(() => "?").join(",") + ")",
            );
            batchSelects.set(batch.length, select);
          }
          for (const row of select.all(...batch)) {
            const bytes = Buffer.from(row.value.buffer, row.value.byteOffset, row.value.byteLength);
            if (digest(bytes) !== row.hash) throw invalid();
            values.set(row.hash, bytes);
          }
        }
        return values;
      },
      afterCommit(remember) {
        if (!transaction || closed) throw Error("syntax transaction is not active");
        bindings.push(remember);
      },
      async put(value) {
        if (!write || !transaction || closed) throw Error("syntax container is not writable");
        signal?.throwIfAborted();
        const bytes = Buffer.from(value),
          hash = digest(bytes);
        if (pending.has(hash)) return hash;
        // These owned bytes establish the address. SQLite compares them exactly
        // at flush: equal rows stay untouched; different/corrupt rows are repaired
        // without copying the old BLOB into JS and hashing it again.
        pending.set(hash, bytes);
        pendingBytes += bytes.length;
        if (pending.size >= 256 || pendingBytes >= 1024 * 1024) await flush();
        return hash;
      },
      async commit() {
        if (!transaction) throw Error("syntax transaction is not active");
        await flush();
        signal?.throwIfAborted();
        database.exec("COMMIT");
        transaction = false;
        for (const remember of bindings) remember();
        bindings = [];
      },
      close() {
        if (closed) return;
        try {
          if (transaction) database.exec("ROLLBACK");
        } finally {
          transaction = false;
          closed = true;
          bindings = [];
          pending.clear();
          database.close();
        }
      },
    });
  } catch (error) {
    try {
      if (transaction) database?.exec("ROLLBACK");
    } finally {
      database?.close();
    }
    throw error;
  }
}
