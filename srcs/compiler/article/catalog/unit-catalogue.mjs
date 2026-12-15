import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, readdir, lstat, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { statSync, statfsSync, openSync, readSync, closeSync, constants } from "node:fs";
import path from "node:path";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import { isUnitPlanReference } from "../../kernel/unit-plan-runtime.mjs";
import { admitSemanticWrite } from "../../storage/storage-observation.mjs";

const FORMAT = 3,
  APPLICATION = 0x41495249,
  MAX_CONNECTIONS = 8,
  MAX_RESIDENT_BYTES = 64 * 2 ** 20;
const stores = new Map(),
  certificates = new WeakMap();
let residentBytes = 0;
const address = /^[a-f0-9]{64}$/u;
// Individual memo rows are authenticated at read. A selected producer does
// not consume a digest of every duplicate occurrence in its content group.
const PRODUCER_GROUP = "producer-rows/1";
const groupDigest = (value) => value === PRODUCER_GROUP || address.test(value);
const changed = () =>
  Object.assign(Error("unit directory changed during compilation"), { code: "UNIT_DIRECTORY_CONCURRENT" });
const stamp = (file) => {
  try {
    const s = statSync(file, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
const databaseStamp = (file) => [stamp(file), stamp(file + "-wal")].join("|");
const rowKey = (key, ordinal) => key + ":" + ordinal;
function encode(entry) {
  const known = certificates.get(entry);
  if (known) return known;
  const value = { ...entry, block: { ...entry.block, sourcePosition: null } };
  const payload = canonical(value),
    hash = digest(payload);
  const record = { value: immutable(value), payload, hash };
  certificates.set(record.value, record);
  return record;
}
function evict(protectedStore) {
  for (const [file, store] of stores) {
    if (stores.size <= MAX_CONNECTIONS && residentBytes <= MAX_RESIDENT_BYTES) break;
    if (store.readers || store === protectedStore) continue;
    store.observer.close();
    residentBytes -= store.bytes;
    stores.delete(file);
  }
}
function forget(store, key) {
  const old = store.rows.get(key);
  if (!old) return;
  store.rows.delete(key);
  store.bytes -= old.charge;
  residentBytes -= old.charge;
  const group = key.slice(0, 64),
    names = store.groupRows.get(group);
  names?.delete(key);
  if (!names?.size) store.groupRows.delete(group);
}
function remember(store, key, record) {
  forget(store, key);
  const charge = Buffer.byteLength(record.payload) * 4;
  if (charge > MAX_RESIDENT_BYTES) return;
  while (residentBytes + charge > MAX_RESIDENT_BYTES) {
    const owner = [...stores.values()].find((s) => s.rows.size);
    if (!owner) break;
    forget(owner, owner.rows.keys().next().value);
  }
  store.rows.set(key, { record, charge });
  const group = key.slice(0, 64),
    names = store.groupRows.get(group) ?? new Set();
  names.add(key);
  store.groupRows.set(group, names);
  store.bytes += charge;
  residentBytes += charge;
}
function invalidate(store) {
  residentBytes -= store.bytes;
  store.bytes = 0;
  store.rows.clear();
  store.groupRows.clear();
}
function openStore(file, identity, create, readOnly = false) {
  let store = stores.get(file);
  const present = stamp(file);
  if (store && present?.split(":").slice(0, 2).join(":") !== store.inode) {
    if (store.readers) throw changed();
    store.observer.close();
    invalidate(store);
    stores.delete(file);
    store = null;
  }
  if (store) {
    store.readVersion ??= store.observer.prepare("PRAGMA data_version");
    const external = store.readVersion.get().data_version;
    if (external !== store.dataVersion || databaseStamp(file) !== store.stamp) invalidate(store);
    stores.delete(file);
    stores.set(file, store);
    return store;
  }
  if (!create && !stamp(file)) return null;
  if (stores.size >= MAX_CONNECTIONS) {
    const idle = [...stores].find(([, store]) => !store.readers);
    if (!idle)
      throw Object.assign(Error("unit catalogue connection budget exhausted"), {
        code: "UNIT_CATALOGUE_BUDGET",
      });
    idle[1].observer.close();
    residentBytes -= idle[1].bytes;
    stores.delete(idle[0]);
  }
  const observer = new DatabaseSync(file, { readOnly });
  try {
    // Catalogue writers never yield between BEGIN and COMMIT. Let SQLite
    // arbitrate WAL setup and short writer turns here, before a transient
    // lock can discard an entire rendered document in another process.
    observer.exec("PRAGMA busy_timeout=5000");
    if (create && observer.prepare("PRAGMA user_version").get().user_version === 0) {
      observer.exec(`PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS catalog_meta(identity TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS catalog_groups(key TEXT PRIMARY KEY, count INTEGER NOT NULL, digest TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS catalog_units(key TEXT NOT NULL, ordinal INTEGER NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(key,ordinal)) WITHOUT ROWID;
    PRAGMA application_id=${APPLICATION}; PRAGMA user_version=${FORMAT};`);
      observer.prepare("INSERT OR IGNORE INTO catalog_meta VALUES(?,0)").run(identity);
      observer.exec("COMMIT");
    }
    if (
      observer.prepare("PRAGMA application_id").get().application_id !== APPLICATION ||
      observer.prepare("PRAGMA user_version").get().user_version !== FORMAT
    )
      throw Error("unsupported unit catalogue schema");
    const meta = observer.prepare("SELECT identity,revision FROM catalog_meta").all();
    if (meta.length !== 1 || meta[0].identity !== identity || !Number.isSafeInteger(meta[0].revision))
      throw Error("unit catalogue identity mismatch");
    store = {
      observer,
      identity,
      file,
      revision: meta[0].revision,
      dataVersion: observer.prepare("PRAGMA data_version").get().data_version,
      stamp: databaseStamp(file),
      inode: stamp(file).split(":").slice(0, 2).join(":"),
      rows: new Map(),
      groupRows: new Map(),
      bytes: 0,
      readers: 0,
    };
    stores.set(file, store);
    evict(store);
    return store;
  } catch (error) {
    observer.close();
    throw error;
  }
}

export class UnitCatalogue {
  static async open({ file, legacyFile, identity, validateEntry, signal }) {
    signal?.throwIfAborted();
    const work = {
      unitCatalogueRowsDecoded: 0,
      unitCatalogueBytesRead: 0,
      unitCatalogueRowsWritten: 0,
      unitCatalogueBytesWritten: 0,
      unitCatalogueRowsDeleted: 0,
      unitCatalogueTransactions: 0,
      unitCatalogueLegacyBytes: 0,
      unitCatalogueMemoryHits: 0,
      unitCatalogueInvalid: 0,
      unitCatalogueMembershipVisited: 0,
      unitCatalogueGroupRowsRead: 0,
    };
    const store = openStore(file, identity, false);
    if (!store) {
      let legacy = [];
      try {
        const bytes = await readFile(legacyFile, "utf8"),
          envelope = JSON.parse(bytes);
        work.unitCatalogueLegacyBytes = Buffer.byteLength(bytes);
        if (
          envelope.version === 1 &&
          envelope.identity === identity &&
          Array.isArray(envelope.entries) &&
          envelope.entries.every(validateEntry) &&
          envelope.digest === digest(canonical(envelope.entries))
        )
          legacy = envelope.entries;
        else work.unitCatalogueInvalid++;
      } catch (error) {
        if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      }
      const groups = new Map();
      for (const entry of legacy) {
        const rows = groups.get(entry.key) ?? [];
        rows.push(encode(entry));
        groups.set(entry.key, rows);
      }
      return new UnitCatalogue({
        file,
        identity,
        validateEntry,
        work,
        legacy: groups,
        revision: null,
        store: null,
      });
    }
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA query_only=ON; BEGIN");
      const meta = db.prepare("SELECT identity,revision FROM catalog_meta").get();
      if (meta?.identity !== identity || !Number.isSafeInteger(meta.revision))
        throw Error("invalid unit catalogue revision");
      const version = store.observer.prepare("PRAGMA data_version").get().data_version;
      if (store.revision !== meta.revision || version !== store.dataVersion) invalidate(store);
      store.revision = meta.revision;
      store.dataVersion = version;
      store.stamp = databaseStamp(file);
      store.readers++;
      return new UnitCatalogue({
        file,
        identity,
        validateEntry,
        work,
        db,
        store,
        revision: meta.revision,
        row: db.prepare("SELECT digest,payload FROM catalog_units WHERE key=? AND ordinal=?"),
        group: db.prepare("SELECT count,digest FROM catalog_groups WHERE key=?"),
      });
    } catch (error) {
      db.close();
      throw error;
    }
  }
  constructor(input) {
    Object.assign(this, input);
    this.groups = new Map();
    this.finished = false;
    this.invalidGroups = new Set();
    this.invalidRows = new Set();
  }
  bind(accepted, original) {
    const value = certificates.get(original);
    if (
      !value ||
      Object.keys(accepted).length !== Object.keys(original).length ||
      Object.keys(original).some((key) => key !== "block" && accepted[key] !== original[key]) ||
      Object.keys(accepted.block).length !== Object.keys(original.block).length ||
      Object.keys(original.block).some(
        (key) => key !== "sourcePosition" && accepted.block[key] !== original.block[key],
      )
    )
      return;
    Object.freeze(accepted.block);
    Object.freeze(accepted);
    certificates.set(accepted, value);
  }
  get(key, ordinal) {
    if (this.finished) throw Error("unit catalogue read lease is closed");
    const name = rowKey(key, ordinal);
    const current = this.store?.rows.get(name);
    if (current && this.store.revision === this.revision) {
      this.work.unitCatalogueMemoryHits++;
      return current.record.value;
    }
    if (this.legacy) return this.legacy.get(key)?.[ordinal]?.value ?? null;
    const row = this.row.get(key, ordinal);
    if (!row) return null;
    this.work.unitCatalogueBytesRead += Buffer.byteLength(row.payload);
    if (!address.test(row.digest) || digest(row.payload) !== row.digest) {
      this.work.unitCatalogueInvalid++;
      this.invalidGroups.add(key);
      this.invalidRows.add(name);
      return null;
    }
    let entry;
    try {
      entry = JSON.parse(row.payload);
    } catch {
      this.work.unitCatalogueInvalid++;
      this.invalidGroups.add(key);
      this.invalidRows.add(name);
      return null;
    }
    if (!this.validateEntry(entry) || entry.key !== key) {
      this.work.unitCatalogueInvalid++;
      this.invalidGroups.add(key);
      this.invalidRows.add(name);
      return null;
    }
    this.work.unitCatalogueRowsDecoded++;
    const record = { value: immutable(entry), payload: row.payload, hash: row.digest };
    certificates.set(record.value, record);
    if (this.store.revision === this.revision) remember(this.store, name, record);
    return record.value;
  }
  finishRead({ complete = true } = {}) {
    if (this.finished) return;
    try {
      if (complete) {
        if (this.legacy)
          for (const [key, rows] of this.legacy)
            this.groups.set(key, {
              count: rows.length,
              digest: digest(canonical(rows.map((row) => row.hash))),
            });
        else
          for (const row of this.db.prepare("SELECT key,count,digest FROM catalog_groups").all()) {
            if (
              !address.test(row.key) ||
              !groupDigest(row.digest) ||
              !Number.isSafeInteger(row.count) ||
              row.count < 1 ||
              row.count > 1000000
            )
              throw Error("invalid unit catalogue group");
            this.groups.set(row.key, { count: row.count, digest: row.digest });
          }
      }
    } finally {
      this.finished = true;
      if (this.db) {
        this.db.exec("ROLLBACK");
        this.db.close();
        this.db = null;
        this.store.readers--;
      }
    }
  }
  readPlan() {
    if (this.finished) throw Error("unit catalogue read lease is closed");
    if (
      !this.db ||
      !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_plan'").get()
    )
      return null;
    const plan = this.db.prepare("SELECT root,generation,dependencies FROM catalog_plan WHERE id=1").get();
    if (!plan) return null;
    if (!isUnitPlanReference(plan)) {
      this.work.unitCatalogueInvalid++;
      return null;
    }
    return plan;
  }
  async publishPlan(plan, options = {}) {
    if (!isUnitPlanReference(plan)) throw Error("invalid document plan reference");
    this.finishRead({ complete: false });
    return this.#apply(() => ({ changes: [], removed: [], plan }), 256, options);
  }
  async publish(entries, options = {}) {
    const plan = options.plan;
    if (plan !== undefined && !isUnitPlanReference(plan)) throw Error("invalid document plan reference");
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
    this.finishRead();
    const grouped = new Map();
    for (const entry of entries) {
      if (!certificates.has(entry) && !this.validateEntry(entry))
        throw Error("invalid produced unit catalogue entry");
      const rows = grouped.get(entry.key) ?? [];
      rows.push(encode(entry));
      grouped.set(entry.key, rows);
    }
    const changes = [];
    for (const [key, rows] of grouped) {
      const hash = digest(canonical(rows.map((row) => row.hash))),
        prior = this.groups.get(key);
      if (
        this.revision !== null &&
        !this.invalidGroups.has(key) &&
        prior?.count === rows.length &&
        prior.digest === hash
      )
        continue;
      changes.push({ key, rows, count: rows.length, digest: hash });
    }
    const removed = [...this.groups.keys()].filter((key) => !grouped.has(key));
    if (!plan && !changes.length && !removed.length && this.revision !== null) {
      const current = openStore(this.file, this.identity, false);
      if (
        !current ||
        current.inode !== this.store.inode ||
        current.observer.prepare("SELECT revision FROM catalog_meta WHERE identity=?").get(this.identity)
          ?.revision !== this.revision
      )
        throw changed();
      return;
    }
    const bytes = changes.reduce(
      (sum, change) => sum + change.rows.reduce((n, row) => n + Buffer.byteLength(row.payload), 0),
      0,
    );
    return this.#apply(() => ({ changes, removed, plan }), bytes, options);
  }
  /** A produced subset advances cache metadata, never a complete-document receipt.
   * Membership is the already admitted source inventory; absent producers remain absent. */
  async publishChanges(updates, membership, options = {}) {
    return this.#publishChanges(updates, membership, false, options);
  }
  /** A model-root consumer owns the complete occurrence inventory. A producer
   * only contributes these memo rows; it cannot retire unrelated membership. */
  async publishProduced(updates, options = {}) {
    const membership = new Map();
    for (const { entry, ordinal } of updates) {
      if (!entry || !Number.isSafeInteger(ordinal) || ordinal < 0)
        throw Error("invalid produced unit catalogue change");
      membership.set(entry.key, Math.max(membership.get(entry.key) ?? 0, ordinal + 1));
    }
    return this.#publishChanges(updates, membership, true, options);
  }
  async #publishChanges(updates, membership, retainUnmentioned, options) {
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
    this.finishRead({ complete: !retainUnmentioned });
    if (!(membership instanceof Map) || !Array.isArray(updates))
      throw Error("invalid unit catalogue changes");
    const byKey = new Map();
    for (const [key, count] of membership)
      if (!address.test(key) || !Number.isSafeInteger(count) || count < 1 || count > 1000000)
        throw Error("invalid unit catalogue membership");
    for (const { entry, ordinal } of updates) {
      if (
        !entry ||
        !Number.isSafeInteger(ordinal) ||
        ordinal < 0 ||
        ordinal >= (membership.get(entry.key) ?? 0) ||
        (!certificates.has(entry) && !this.validateEntry(entry))
      )
        throw Error("invalid produced unit catalogue change");
      const rows = byKey.get(entry.key) ?? new Map();
      if (rows.has(ordinal)) throw Error("duplicate unit catalogue change");
      rows.set(ordinal, encode(entry));
      byKey.set(entry.key, rows);
    }
    const bytes =
      [...byKey.values()].reduce(
        (sum, rows) => sum + [...rows.values()].reduce((n, row) => n + Buffer.byteLength(row.payload), 0),
        0,
      ) + (this.revision === null ? this.work.unitCatalogueLegacyBytes : 0);
    return this.#apply(
      (db) => {
        const keys = new Set(byKey.keys()),
          removed = [];
        if (retainUnmentioned) {
          const group = db.prepare("SELECT count,digest FROM catalog_groups WHERE key=?");
          for (const key of keys) {
            const prior = group.get(key);
            if (prior) {
              if (
                !Number.isSafeInteger(prior.count) ||
                prior.count < 1 ||
                prior.count > 1000000 ||
                !groupDigest(prior.digest)
              )
                throw Error("invalid unit catalogue group");
              this.groups.set(key, prior);
              membership.set(key, Math.max(membership.get(key), prior.count));
            }
          }
        } else
          for (const [key, prior] of this.groups) {
            this.work.unitCatalogueMembershipVisited++;
            if (!membership.has(key)) removed.push(key);
            else if (prior.count !== membership.get(key) || this.revision === null) keys.add(key);
          }
        const changes = [],
          read = db.prepare("SELECT ordinal,digest FROM catalog_units WHERE key=? ORDER BY ordinal"),
          selected = db.prepare("SELECT digest FROM catalog_units WHERE key=? AND ordinal=?");
        for (const key of keys) {
          if (retainUnmentioned) {
            const count = membership.get(key),
              prior = this.groups.get(key),
              rows = new Map();
            for (const [ordinal, row] of byKey.get(key))
              if (
                this.invalidRows.has(rowKey(key, ordinal)) ||
                selected.get(key, ordinal)?.digest !== row.hash
              )
                rows.set(ordinal, row);
            if (rows.size || prior?.count !== count)
              changes.push({ key, rows, count, digest: PRODUCER_GROUP });
            continue;
          }
          const count = membership.get(key),
            rows = new Map(byKey.get(key)),
            hashes = Array(count).fill(null);
          for (const row of read.all(key)) {
            this.work.unitCatalogueGroupRowsRead++;
            if (row.ordinal >= 0 && row.ordinal < count && address.test(row.digest))
              hashes[row.ordinal] = row.digest;
          }
          // Import authenticated legacy metadata once, without demanding its bodies.
          if (this.revision === null)
            for (const [ordinal, row] of (this.legacy?.get(key) ?? []).entries()) {
              if (ordinal >= count) break;
              hashes[ordinal] = row.hash;
              if (!rows.has(ordinal)) rows.set(ordinal, row);
            }
          for (const [ordinal, row] of rows) hashes[ordinal] = row.hash;
          const hash = digest(canonical(hashes)),
            prior = this.groups.get(key);
          if (
            this.revision !== null &&
            !this.invalidGroups.has(key) &&
            prior?.count === count &&
            prior.digest === hash
          )
            continue;
          changes.push({ key, rows, count, digest: hash });
        }
        return { changes, removed };
      },
      bytes,
      options,
    );
  }
  async #apply(buildChanges, bytes, { signal, assertCurrent } = {}) {
    await mkdir(path.dirname(this.file), { recursive: true });
    await admitSemanticWrite(this.file, bytes + 32768);
    signal?.throwIfAborted();
    assertCurrent?.();
    const store = openStore(this.file, this.identity, true),
      db = store.observer;
    if (this.store && store.inode !== this.store.inode) throw changed();
    db.exec("BEGIN IMMEDIATE");
    let published = false;
    const committed = { rows: 0, bytes: 0, removed: 0 };
    try {
      const meta = db.prepare("SELECT revision FROM catalog_meta WHERE identity=?").get(this.identity);
      if ((this.revision ?? 0) !== meta.revision) throw changed();
      const { changes, removed, plan } = buildChanges(db);
      let planChanged = false;
      if (plan) {
        db.exec(
          "CREATE TABLE IF NOT EXISTS catalog_plan(id INTEGER PRIMARY KEY CHECK(id=1),root TEXT NOT NULL,generation TEXT NOT NULL,dependencies TEXT NOT NULL)",
        );
        const prior = db.prepare("SELECT root,generation,dependencies FROM catalog_plan WHERE id=1").get();
        planChanged = !prior || Object.keys(plan).some((key) => prior[key] !== plan[key]);
      }
      if (!changes.length && !removed.length && !planChanged) {
        db.exec("ROLLBACK");
        this.store = store;
        this.revision = meta.revision;
        return;
      }
      const upsert = db.prepare(
        "INSERT INTO catalog_units(key,ordinal,digest,payload) VALUES(?,?,?,?) ON CONFLICT(key,ordinal) DO UPDATE SET digest=excluded.digest,payload=excluded.payload",
      );
      const group = db.prepare(
        "INSERT INTO catalog_groups(key,count,digest) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET count=excluded.count,digest=excluded.digest",
      );
      const get = db.prepare("SELECT digest FROM catalog_units WHERE key=? AND ordinal=?");
      const remove = db.prepare("DELETE FROM catalog_units WHERE key=? AND ordinal>=?");
      for (const change of changes) {
        for (const [ordinal, row] of change.rows.entries()) {
          if (
            !this.invalidRows.has(rowKey(change.key, ordinal)) &&
            get.get(change.key, ordinal)?.digest === row.hash
          )
            continue;
          upsert.run(change.key, ordinal, row.hash, row.payload);
          committed.rows++;
          committed.bytes += Buffer.byteLength(row.payload);
        }
        committed.removed += Number(remove.run(change.key, change.count).changes);
        group.run(change.key, change.count, change.digest);
      }
      const removeGroup = db.prepare("DELETE FROM catalog_groups WHERE key=?");
      for (const key of removed) {
        committed.removed += Number(remove.run(key, 0).changes);
        removeGroup.run(key);
      }
      signal?.throwIfAborted();
      assertCurrent?.();
      if (planChanged)
        db.prepare(
          "INSERT INTO catalog_plan VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET root=excluded.root,generation=excluded.generation,dependencies=excluded.dependencies",
        ).run(plan.root, plan.generation, plan.dependencies);
      db.prepare("UPDATE catalog_meta SET revision=revision+1 WHERE identity=?").run(this.identity);
      db.exec("COMMIT");
      published = true;
      this.work.unitCatalogueTransactions++;
      this.work.unitCatalogueRowsWritten += committed.rows;
      this.work.unitCatalogueBytesWritten += committed.bytes;
      this.work.unitCatalogueRowsDeleted += committed.removed;
      store.revision = meta.revision + 1;
      store.dataVersion = db.prepare("PRAGMA data_version").get().data_version;
      store.stamp = databaseStamp(this.file);
      for (const change of changes) {
        for (const [ordinal, row] of change.rows.entries()) {
          remember(store, rowKey(change.key, ordinal), row);
          this.invalidRows.delete(rowKey(change.key, ordinal));
        }
        for (const name of [...(store.groupRows.get(change.key) ?? [])])
          if (Number(name.slice(65)) >= change.count) forget(store, name);
        this.groups.set(change.key, { count: change.count, digest: change.digest });
        if (!Array.from(this.invalidRows).some((name) => name.startsWith(change.key + ":")))
          this.invalidGroups.delete(change.key);
      }
      for (const key of removed) {
        for (const name of [...(store.groupRows.get(key) ?? [])]) forget(store, name);
        this.groups.delete(key);
      }
      this.store = store;
      this.revision = store.revision;
      evict(store);
    } catch (error) {
      if (!published) db.exec("ROLLBACK");
      throw error;
    }
  }
}

const planInvalid = () => Object.assign(Error("invalid packed unit plan"), { code: "UNIT_PLAN_INVALID" });
// Keep prepared statements on the bounded connection, never their answers.
// The container may gain its optional plan table after a previous miss.
function planTable(store) {
  store.findPlanTable ??= store.observer.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='unit_plan_objects'",
  );
  return Boolean(store.findPlanTable.get());
}
/** Private immutable ordering nodes share their document's existing catalogue.
 * Object commits precede mutable plan heads; a failed head leaves orphan rows.
 * Optional tables do not change the existing memo catalogue's FORMAT meaning. */
export async function openCataloguePlanObjects(
  root,
  identity,
  { write = false, signal, onObject, headerStore } = {},
) {
  if (
    typeof root !== "string" ||
    !address.test(identity) ||
    path.basename(root) !== "shared" ||
    path.basename(path.dirname(root)) !== "compiler"
  )
    throw planInvalid();
  const file = path.join(root, "unit-catalogues", identity + ".sqlite");
  const info = await lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info && !info.isFile()) throw planInvalid();
  if (write) {
    await mkdir(path.dirname(file), { recursive: true });
    await admitSemanticWrite(file, 65536);
    signal?.throwIfAborted();
  }
  const physical =
    info || write
      ? await realpath(file).catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        })
      : null;
  const parent = info || write ? await realpath(path.dirname(file)) : null;
  const canonicalRoot = info || write ? await realpath(root) : null;
  if (
    (parent && parent !== path.join(canonicalRoot, "unit-catalogues")) ||
    (physical && physical !== path.join(parent, identity + ".sqlite"))
  )
    throw planInvalid();
  if (write) {
    const db = openStore(file, identity, true).observer;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS unit_plan_objects(hash TEXT PRIMARY KEY,value BLOB NOT NULL) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS unit_plan_container(id INTEGER PRIMARY KEY CHECK(id=1),incarnation TEXT NOT NULL)",
      );
      db.prepare("INSERT OR IGNORE INTO unit_plan_container VALUES(1,?)").run(randomUUID());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const owner = () => {
    signal?.throwIfAborted();
    const store = openStore(file, identity, false);
    return store && planTable(store) ? store : null;
  };
  const incarnation = () => {
    const store = owner();
    const value = store?.observer
      .prepare("SELECT incarnation FROM unit_plan_container WHERE id=1")
      .get()?.incarnation;
    if (
      typeof value !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value)
    )
      throw planInvalid();
    return path.join(parent, identity + ".sqlite") + "\0" + store.inode + "\0" + value;
  };
  const capture = async (hash, row) => {
    if (!row) return null;
    const bytes = Buffer.from(row.value.buffer, row.value.byteOffset, row.value.byteLength);
    if (digest(bytes) !== hash) throw planInvalid();
    await onObject?.({ identity, hash, bytes });
    return bytes;
  };
  const locator = Object.freeze({ version: 1, kind: "unit-plan-catalogue", identity });
  return Object.freeze({
    root,
    locator,
    headerStore,
    get bindingIdentity() {
      return incarnation();
    },
    async get(hash) {
      if (!address.test(hash)) throw planInvalid();
      const store = owner();
      if (!store) return null;
      store.readPlan ??= store.observer.prepare("SELECT value FROM unit_plan_objects WHERE hash=?");
      return capture(hash, store.readPlan.get(hash));
    },
    async putMany(values) {
      if (!write) throw Error("unit plan container is read-only");
      const entries = [...values].map(([hash, value]) => [hash, Buffer.from(value)]);
      if (entries.some(([hash, value]) => !address.test(hash) || digest(value) !== hash)) throw planInvalid();
      await admitSemanticWrite(file, 3 * entries.reduce((sum, [, value]) => sum + value.length + 128, 0));
      signal?.throwIfAborted();
      const db = owner()?.observer;
      if (!db) throw planInvalid();
      db.exec("BEGIN IMMEDIATE");
      try {
        // Incoming snapshots were authenticated above. Compare inside SQLite
        // so identical rows are not rewritten and damaged bytes are repaired
        // without fetching and hashing the old BLOB in JavaScript.
        const insert = db.prepare(
          "INSERT INTO unit_plan_objects VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET value=excluded.value WHERE unit_plan_objects.value!=excluded.value",
        );
        for (const [hash, value] of entries) {
          signal?.throwIfAborted();
          insert.run(hash, value);
        }
        signal?.throwIfAborted();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  });
}

// Only use the header to skip work. Never authorize a write from it. Avoid a
// second POSIX fd for a live SQLite connection, and never ignore a WAL.
function freePageHint(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.allocUnsafe(40);
    return readSync(fd, bytes, 0, 40, 0) === 40 && bytes.readUInt32BE(36) > 0;
  } finally {
    closeSync(fd);
  }
}

/** Return whole free pages before evicting reusable plans. A legacy rewrite
 * costs at least the live image, so only migrate when it buys that much back.
 * SQLite owns the transaction and WAL, including crash rollback. Each file is
 * an independent resume point, with no rewritten heads or reference changes. */
export async function reclaimCatalogueSpace(root, { dryRun, before, checkpoint, validateLease, only }) {
  const directory = path.join(root, "unit-catalogues");
  const result = {
    checked: 0,
    eligible: 0,
    freeBytes: 0,
    released: 0,
    migrated: 0,
    rebuilt: 0,
    incremental: 0,
    reused: 0,
    busy: 0,
    lowSpace: 0,
  };
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (!entries.length) return result;
  if ((await realpath(directory)) !== directory || !(await validateLease())) throw planInvalid();
  const names = new Map(entries.map((entry) => [entry.name, entry]));
  for (const entry of entries) {
    checkpoint?.();
    if (only && !only.has(entry.name)) continue;
    if (!/^[a-f0-9]{64}\.sqlite$/u.test(entry.name)) continue;
    for (const suffix of ["", "-shm", "-wal", "-journal"]) {
      const side = names.get(entry.name + suffix);
      if (side && !side.isFile()) throw planInvalid();
    }
    const file = path.join(directory, entry.name);
    result.checked++;
    const info = statSync(file);
    // A read-only connection can leave a zero-length WAL indefinitely.
    // Consult SQLite in that case. Never use the main file header to
    // infer page ownership through a WAL, or touch pending log frames.
    const wal = names.has(entry.name + "-wal") ? await lstat(file + "-wal") : null;
    const shm = names.has(entry.name + "-shm") ? await lstat(file + "-shm") : null;
    if (
      info.nlink !== 1 ||
      info.mtimeMs > before ||
      (wal && (!wal.isFile() || wal.nlink !== 1 || wal.size !== 0)) ||
      (shm && (!shm.isFile() || shm.nlink !== 1)) ||
      names.has(entry.name + "-journal") ||
      stores.has(file)
    ) {
      result.busy++;
      continue;
    }
    if (!wal && !freePageHint(file)) continue;
    const store = openStore(file, entry.name.slice(0, -7), false, dryRun && Boolean(wal || shm));
    if (!store || store.readers) throw planInvalid();
    const db = store.observer;
    try {
      const page = db.prepare("PRAGMA page_size").get().page_size,
        pages = db.prepare("PRAGMA page_count").get().page_count,
        idle = db.prepare("PRAGMA freelist_count").get().freelist_count,
        mode = db.prepare("PRAGMA auto_vacuum").get().auto_vacuum;
      result.freeBytes += idle * page;
      if (!idle || (mode === 0 && idle < pages - idle) || (mode === 2 && idle < pages / 10) || mode === 1) {
        result.reused++;
        continue;
      }
      result.eligible += idle * page;
      if (dryRun) continue;
      const live = (pages - idle) * page,
        reserve = 3 * (live + 1024 * 1024),
        disk = statfsSync(file);
      if (disk.bavail * disk.bsize < reserve) {
        result.lowSpace++;
        continue;
      }
      await admitSemanticWrite(file, reserve);
      if (db.prepare("PRAGMA quick_check(1)").get().quick_check !== "ok") throw planInvalid();
      checkpoint?.();
      if (!(await validateLease())) throw Error("unit catalogue maintenance lease changed");
      if (mode === 0 || idle >= pages - idle) {
        // When the free list exceeds the live image, copying the live
        // rows also avoids thousands of individual tail-page moves.
        if (mode === 0) db.exec("PRAGMA auto_vacuum=INCREMENTAL");
        db.exec("VACUUM");
        if (mode === 0) result.migrated++;
        else result.rebuilt++;
      } else {
        let remaining = idle;
        while (remaining) {
          checkpoint?.();
          db.exec("PRAGMA incremental_vacuum(4096)");
          const next = db.prepare("PRAGMA freelist_count").get().freelist_count;
          if (next >= remaining) break;
          remaining = next;
        }
        result.incremental++;
      }
      if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy) result.busy++;
      else result.released += Math.max(0, info.size - statSync(file).size);
    } finally {
      db.close();
      invalidate(store);
      stores.delete(file);
    }
  }
  return result;
}

/** The caller owns the renderer's existing exclusive maintenance lease. */
export async function pruneCataloguePlanObjects(root, retained, { dryRun = false, checkpoint } = {}) {
  const changedFiles = new Set();
  let deleted = 0,
    bytes = 0;
  const directory = path.join(root, "unit-catalogues");
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (entries.length && (await realpath(directory)) !== directory) throw planInvalid();
  for (const entry of entries) {
    checkpoint?.();
    if (!/^[a-f0-9]{64}\.sqlite$/u.test(entry.name)) continue;
    if (!entry.isFile()) throw planInvalid();
    const identity = entry.name.slice(0, -7),
      file = path.join(root, "unit-catalogues", entry.name),
      store = openStore(file, identity, false);
    if (!store || !planTable(store)) continue;
    if (store.readers) throw Error("unit plan collection has active readers");
    const db = store.observer,
      keep = retained.get(identity) ?? new Set();
    db.exec(dryRun ? "BEGIN" : "BEGIN IMMEDIATE");
    let removed = 0,
      removedBytes = 0;
    try {
      const select = db.prepare(
          "SELECT hash,length(value) AS bytes FROM unit_plan_objects WHERE hash>? ORDER BY hash LIMIT 256",
        ),
        remove = db.prepare("DELETE FROM unit_plan_objects WHERE hash=?");
      let after = "";
      for (;;) {
        checkpoint?.();
        const rows = select.all(after);
        if (!rows.length) break;
        for (const row of rows) {
          if (!address.test(row.hash)) throw planInvalid();
          if (!keep.has(row.hash)) {
            if (!dryRun) remove.run(row.hash);
            removed++;
            removedBytes += row.bytes;
          }
        }
        after = rows.at(-1).hash;
      }
      if (removed && !dryRun)
        db.prepare("UPDATE unit_plan_container SET incarnation=? WHERE id=1").run(randomUUID());
      db.exec(dryRun ? "ROLLBACK" : "COMMIT");
      deleted += removed;
      bytes += removedBytes;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    if (removed && !dryRun) {
      // Do not pin an idle connection and its WAL across the capacity
      // decision. The next reader must observe the new incarnation anyway.
      db.close();
      invalidate(store);
      stores.delete(file);
      changedFiles.add(entry.name);
    }
  }
  return { deleted, bytes, changedFiles };
}
