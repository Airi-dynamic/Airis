/** Large retirement backlogs are private mutable work queues, not build
 * authority. Mutations hold the producer lock; only the latest receipt can
 * authorize a deletion. Read-only preflight can only defer optional work.
 * SQLite commits intent and batch acknowledgements
 * atomically without rewriting the unprocessed tail. */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { lstat, realpath, mkdir } from "node:fs/promises";
import { atomicWrite } from "../../storage/store.mjs";
import { admitSemanticWrite } from "../../storage/storage-observation.mjs";

const absent = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const pattern = /^[a-f0-9-]{36}$/u;
async function regular(file, { optional = false } = {}) {
  const info = await lstat(file).catch(absent);
  if (!info && optional) return;
  if (!info?.isFile() || (await realpath(file)) !== path.resolve(file))
    throw Error("redirected retirement queue database: " + file);
}
function databaseName(file, header) {
  const prefix = path.basename(file) + ".queue-",
    name = header?.database;
  if (
    header?.version !== 3 ||
    typeof name !== "string" ||
    !name.startsWith(prefix) ||
    !name.endsWith(".sqlite") ||
    !pattern.test(name.slice(prefix.length, -7))
  )
    throw Error("invalid retirement queue database descriptor");
  return path.join(path.dirname(file), name);
}
async function connect(file, { create = false } = {}) {
  if ((await realpath(path.dirname(file))) !== path.resolve(path.dirname(file)))
    throw Error("redirected retirement queue parent");
  if (!create) await regular(file);
  for (const suffix of ["-journal", "-wal", "-shm"]) await regular(file + suffix, { optional: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: !create, enableForeignKeyConstraints: false });
  try {
    db.exec("PRAGMA busy_timeout=1000");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
function owner(db, root) {
  const row = db.prepare("SELECT value FROM queue_state WHERE id=1").get();
  const state = row && JSON.parse(row.value);
  if (
    state?.version !== 1 ||
    state.root !== path.resolve(root) ||
    typeof state.needsScan !== "boolean" ||
    !Number.isSafeInteger(state.pending) ||
    state.pending < 0 ||
    typeof state.generation !== "string"
  )
    throw Error("invalid retirement queue database state");
  const any = db.prepare("SELECT name FROM pending LIMIT 1").get();
  if (Boolean(any) !== state.pending > 0) throw Error("retirement queue count differs from its rows");
  return state;
}
function access(db, root, file, { writable = false } = {}) {
  let state = owner(db, root);
  const writeState = writable ? db.prepare("UPDATE queue_state SET value=? WHERE id=1") : null;
  const insert = writable ? db.prepare("INSERT OR IGNORE INTO pending(name) VALUES(?)") : null;
  const remove = writable ? db.prepare("DELETE FROM pending WHERE name=?") : null;
  const transaction = (run) => {
    if (!writable) throw Error("read-only retirement queue");
    db.exec("BEGIN IMMEDIATE");
    try {
      const next = { ...state };
      run(next);
      const any = db.prepare("SELECT name FROM pending LIMIT 1").get();
      if (!Number.isSafeInteger(next.pending) || next.pending < 0 || Boolean(any) !== next.pending > 0)
        throw Error("retirement queue count differs from its rows");
      writeState.run(JSON.stringify(next));
      db.exec("COMMIT");
      state = next;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  return {
    get state() {
      return state;
    },
    async append(names, { generation, previousGeneration, scanned = false } = {}) {
      if (typeof generation !== "string") throw Error("invalid retirement queue generation");
      const needsScan = scanned
        ? false
        : state.needsScan || (state.generation !== generation && state.generation !== previousGeneration);
      if (!names.length && state.generation === generation && state.needsScan === needsScan) return;
      await admitSemanticWrite(
        file,
        3 * (4096 + names.reduce((bytes, name) => bytes + Buffer.byteLength(name) + 256, 0)),
      );
      transaction((next) => {
        if (!scanned)
          next.needsScan ||= next.generation !== generation && next.generation !== previousGeneration;
        else next.needsScan = false;
        next.generation = generation;
        for (const name of names) next.pending += Number(insert.run(name).changes);
      });
    },
    batch() {
      return db
        .prepare("SELECT name FROM pending LIMIT 256")
        .all()
        .map((row) => row.name);
    },
    all() {
      return db
        .prepare("SELECT name FROM pending")
        .all()
        .map((row) => row.name);
    },
    async acknowledge(names) {
      await admitSemanticWrite(
        file,
        3 * (4096 + names.reduce((bytes, name) => bytes + Buffer.byteLength(name) + 256, 0)),
      );
      transaction((next) => {
        for (const name of names) next.pending -= Number(remove.run(name).changes);
      });
    },
    close() {
      db.close();
    },
  };
}
export async function openRetirementQueue(file, header, root, { writable = false } = {}) {
  const database = databaseName(file, header);
  // Read-write opens may not create a missing database behind an accepted
  // pointer. Missing/corrupt state fails; it must never become an empty queue.
  await regular(database);
  const db = await connect(database, { create: writable });
  try {
    return access(db, root, database, { writable });
  } catch (error) {
    db.close();
    throw error;
  }
}
export async function migrateRetirementQueue(file, root, state) {
  if (
    typeof state.generation !== "string" ||
    typeof state.needsScan !== "boolean" ||
    !Array.isArray(state.pending)
  )
    throw Error("invalid retirement queue migration");
  const database = path.basename(file) + ".queue-" + randomUUID() + ".sqlite";
  const target = path.join(path.dirname(file), database);
  let db;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await admitSemanticWrite(
      target,
      3 * (65536 + state.pending.reduce((bytes, name) => bytes + Buffer.byteLength(name) + 256, 0)),
    );
    db = await connect(target, { create: true });
    db.exec(
      "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; CREATE TABLE queue_state(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL); CREATE TABLE pending(name TEXT PRIMARY KEY) WITHOUT ROWID; BEGIN IMMEDIATE",
    );
    const insert = db.prepare("INSERT OR IGNORE INTO pending(name) VALUES(?)");
    let pending = 0;
    for (const name of state.pending) pending += Number(insert.run(name).changes);
    db.prepare("INSERT INTO queue_state(id,value) VALUES(1,?)").run(
      JSON.stringify({
        version: 1,
        root: path.resolve(root),
        generation: state.generation,
        needsScan: state.needsScan,
        pending,
      }),
    );
    db.exec("COMMIT");
    db.close();
    db = null;
    // Until this rename, the complete old JSON is authoritative. A crash before
    // publication leaves an unreferenced database, never a truncated backlog.
    const header = { version: 3, database };
    await atomicWrite(file, JSON.stringify(header));
    return header;
  } finally {
    db?.close();
    // A publication error can occur after rename. Retain the closed database
    // even on an uncertain outcome; deleting it could strand an accepted pointer.
    // Unpublished migration files are harmless private orphans, not GC authority.
  }
}
