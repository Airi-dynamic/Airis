/** Write-once logical CAS with transactional, batched storage. SQLite is only
 * the durable container/index: every value retains its own content checksum,
 * and proof recipes/seals are still authenticated by ProofMemo. Node >=22.23.2
 * is already the project's required compiler runtime. No online service. */
import path from "node:path";
import { proofSchema, encodeProof, decodeProof, hasPackedValues } from "./proof-value-storage.mjs";
import { lstat, realpath } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { ImmutableProofStore } from "./immutable-proof-store.mjs";
import { ProofIntegrityError } from "./proof-integrity.mjs";
import { digest } from "../content-identity.mjs";
import { admitSemanticWrite } from "../storage-observation.mjs";
import { createOwnedAsyncContext } from "../../execution/owned-async-context.mjs";
const address = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
// Marks bytes this store copied and hashed itself, so admission does not hash them again.
const DIGESTED = Symbol("digested proof bytes");
export class PackedProofStore extends ImmutableProofStore {
  constructor(
    directory,
    {
      batchRecords = 256,
      batchBytes = 1024 * 1024,
      flushMs = 0,
      admit = admitSemanticWrite,
      walCheckpointBytes,
    } = {},
  ) {
    super(directory);
    if (
      ![batchRecords, batchBytes, walCheckpointBytes ?? 1].every((n) => Number.isSafeInteger(n) && n > 0) ||
      !Number.isFinite(flushMs) ||
      flushMs < 0
    )
      throw Error("invalid packed proof transaction budget");
    Object.assign(this, {
      batchRecords,
      batchBytes,
      walCheckpointBytes,
      flushMs,
      admit,
      inlineProofBytes: 64 * 1024,
      opened: null,
      queue: [],
      queuedBytes: 0,
      inflight: new Map(),
      closed: false,
      publishing: 0,
      metrics: { transactions: 0, inserted: 0, reused: 0, reads: 0, bytesRead: 0, bytesWritten: 0 },
    });
    this.publicationScope = createOwnedAsyncContext();
  }
  /** Assembly may consume its own admitted immutable publications before the
   * durable batch commits. Only this async owner sees those bytes; the outer
   * operation cannot report success until every batch has actually committed.
   * Batches still bound retained bytes and release the SQLite writer promptly. */
  async withBufferedPublications(run) {
    if (this.publicationScope.getStore()?.active) return run();
    if (this.bufferedOwner) throw Error("overlapping buffered proof assembly");
    const owner = { active: true, failure: null };
    this.bufferedOwner = owner;
    let result, failure;
    try {
      result = await this.publicationScope.run(owner, run);
    } catch (error) {
      failure = error;
    }
    try {
      while (this.publishing) {
        this.flush();
        await new Promise(setImmediate);
      }
      this.flush();
      if (owner.failure) throw owner.failure;
    } catch (error) {
      failure ??= error;
    } finally {
      owner.active = false;
      this.bufferedOwner = null;
    }
    if (failure) throw failure;
    return result;
  }
  initialize() {
    if (this.closed) throw Error("packed proof store is closed");
    return (this.opened ??= (async () => {
      await super.initialize();
      const file = path.join(this.directory, "proofs.sqlite");
      for (const name of [file, file + "-wal", file + "-shm"]) {
        const stat = await lstat(name).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!stat) continue;
        if (!stat.isFile()) throw new ProofIntegrityError("redirected packed proof container");
        let actual;
        try {
          actual = await realpath(name);
        } catch (error) {
          // SQLite removes WAL/SHM when the last concurrent connection closes.
          // They may disappear after lstat; the database itself is not optional.
          if (error.code === "ENOENT" && name !== file) continue;
          throw error;
        }
        if (actual !== name) throw new ProofIntegrityError("redirected packed proof container");
      }
      this.database = new DatabaseSync(file);
      this.database.exec("PRAGMA busy_timeout=5000");
      const journal = this.database.prepare("PRAGMA journal_mode=WAL").get();
      // Owned payloads and their proof receipts share this rebuildable cache.
      // WAL NORMAL preserves atomicity and consistency; a system/power failure
      // may discard its committed tail, which is recomputed on a cache miss.
      // Keep FULL if this host cannot activate WAL. Author data and release
      // publication are not stored or committed through this cache policy.
      const synchronous = journal.journal_mode === "wal" ? "NORMAL" : "FULL";
      if (journal.journal_mode === "wal" && this.walCheckpointBytes) {
        // The threshold belongs to this connection. Size it in bytes even
        // when opening a database created with a different SQLite page size.
        const { page_size } = this.database.prepare("PRAGMA page_size").get();
        this.database.exec(`PRAGMA wal_autocheckpoint=${Math.ceil(this.walCheckpointBytes / page_size)}`);
      }
      this.database.exec(`
        PRAGMA synchronous=${synchronous};
        PRAGMA cache_size=-131072;
        ${proofSchema(true)}
      `);
      // Opening an old container never rewrites it on a foreground read.
      this.packed = hasPackedValues(this.database);
      this.select = this.database.prepare(
        `SELECT content_hash,${this.packed ? "payload AS value,raw_bytes" : "value"} FROM proof_objects WHERE kind=? AND key=?`,
      );
      this.insert = this.database.prepare(
        this.packed
          ? "INSERT OR IGNORE INTO proof_objects(kind,key,content_hash,payload,raw_bytes) VALUES(?,?,?,?,?)"
          : "INSERT OR IGNORE INTO proof_objects(kind,key,content_hash,value) VALUES(?,?,?,?)",
      );
    })());
  }
  validate(kind, key) {
    if (!["objects", "nodes"].includes(kind) || !address(key)) throw Error("invalid packed proof address");
  }
  readNow(kind, key, durable = false) {
    const pending = this.inflight.get(kind + ":" + key),
      owner = this.publicationScope.getStore();
    if (!durable && pending?.queued && owner?.active && pending.owner === owner)
      return Buffer.from(pending.bytes);
    const row = this.select.get(kind, key);
    this.metrics.reads++;
    if (!row) return null;
    const bytes = decodeProof(row),
      actual = digest(bytes);
    this.metrics.bytesRead += bytes.length;
    if (actual !== row.content_hash || (kind === "objects" && actual !== key))
      throw new ProofIntegrityError("corrupt packed proof object: " + key);
    return bytes;
  }
  /** Whether the durable row already holds these candidate bytes. The candidate
   * was hashed on admission, so equal bytes under an equal recorded hash prove
   * the row without hashing it again; only a mismatch pays for the diagnosis. */
  storedNow(row) {
    const stored = this.select.get(row.kind, row.key);
    this.metrics.reads++;
    if (!stored) return false;
    const bytes = decodeProof(stored);
    this.metrics.bytesRead += bytes.length;
    if (row.bytes.equals(bytes) && stored.content_hash === row.hash) return true;
    const actual = digest(bytes);
    if (actual !== stored.content_hash || (row.kind === "objects" && actual !== row.key))
      throw new ProofIntegrityError("corrupt packed proof object: " + row.key);
    throw new ProofIntegrityError("conflicting immutable packed proof");
  }
  async put(value) {
    const bytes = Buffer.from(value),
      hash = digest(bytes);
    await this.publishMany([{ kind: "objects", key: hash, value: bytes, [DIGESTED]: hash }]);
    return { hash, bytes: bytes.length };
  }
  async read(kind, key) {
    this.validate(kind, key);
    await this.initialize();
    return this.readNow(kind, key);
  }
  async publish(kind, key, value) {
    return this.publishMany([{ kind, key, value }]);
  }
  publishMany(values) {
    if (this.closing || this.closed) return Promise.reject(Error("packed proof store is closing"));
    this.publishing++;
    return this.enqueueMany(values).finally(() => this.publishing--);
  }
  async enqueueMany(values) {
    const owner = this.publicationScope.getStore();
    if (owner?.failure) throw owner.failure;
    const unique = new Map();
    for (const item of values) {
      const { kind, key, value } = item;
      this.validate(kind, key);
      const owned = item[DIGESTED] === key,
        bytes = owned ? value : Buffer.from(value),
        hash = owned ? key : digest(bytes),
        identity = kind + ":" + key;
      if (kind === "objects" && hash !== key) throw new ProofIntegrityError("invalid packed content address");
      if (unique.has(identity) && !unique.get(identity).bytes.equals(bytes))
        throw new ProofIntegrityError("conflicting publication group");
      unique.set(identity, { kind, key, bytes, hash, identity });
    }
    await this.initialize();
    // Groups sharing in-flight objects wait before admission. A parent node
    // never commits ahead of a failed result-part transaction.
    for (;;) {
      const waiting = [];
      for (const row of unique.values()) {
        const pending = this.inflight.get(row.identity);
        if (!pending) continue;
        if (!pending.bytes.equals(row.bytes)) throw new ProofIntegrityError("conflicting pending proof");
        if (owner?.active && pending.owner === owner && pending.queued) unique.delete(row.identity);
        else waiting.push(owner?.active && pending.owner === owner ? pending.admitted : pending.promise);
      }
      if (!waiting.length) break;
      await Promise.all(waiting);
    }
    const records = [];
    for (const row of unique.values()) {
      if (this.storedNow(row)) this.metrics.reused++;
      else records.push(row);
    }
    if (!records.length) return;
    let resolve, reject, admitResolve, admitReject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const admitted = new Promise((yes, no) => {
      admitResolve = yes;
      admitReject = no;
    });
    admitted.catch(() => {});
    // A buffered caller receives its admitted bytes, rather than this durable
    // promise. Keep rejection observed and propagate it at the outer boundary.
    if (owner?.active) promise.catch(() => {});
    for (const row of records)
      this.inflight.set(row.identity, { bytes: row.bytes, promise, admitted, owner, queued: false });
    try {
      // Reserve value, address/index overhead and journal space through the
      // existing project disk budget before admitting a transaction.
      await this.admit(
        path.join(this.directory, "proofs.sqlite"),
        records.reduce((n, row) => n + 3 * (row.bytes.length + 256), 0),
      );
    } catch (error) {
      for (const row of records) this.inflight.delete(row.identity);
      if (owner) owner.failure ??= error;
      admitReject(error);
      reject(error);
      return promise;
    }
    for (const row of records) this.inflight.get(row.identity).queued = true;
    this.queue.push({ records, resolve, reject, owner });
    this.queuedBytes += records.reduce((n, row) => n + row.bytes.length, 0);
    admitResolve();
    if (
      this.queue.reduce((n, group) => n + group.records.length, 0) >= this.batchRecords ||
      this.queuedBytes >= this.batchBytes
    )
      this.flush();
    else if (!owner?.active)
      this.timer ??=
        this.flushMs === 0 ? setImmediate(() => this.flush()) : setTimeout(() => this.flush(), this.flushMs);
    if (owner?.active) {
      if (owner.failure) throw owner.failure;
      return;
    }
    return promise;
  }
  flush() {
    if (this.flushMs === 0) clearImmediate(this.timer);
    else clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.queue.length) return;
    const groups = this.queue,
      records = groups.flatMap((group) => group.records);
    this.queue = [];
    this.queuedBytes = 0;
    let failure,
      inserted = 0,
      written = 0;
    try {
      // Compression is CPU work. Do it before taking SQLite's writer slot.
      if (this.packed) for (const row of records) row.encoded = encodeProof(row.bytes);
      this.database.exec("BEGIN IMMEDIATE");
      for (const row of records) {
        const { changes } = this.packed
          ? this.insert.run(row.kind, row.key, row.hash, row.encoded.value, row.encoded.raw_bytes)
          : this.insert.run(row.kind, row.key, row.hash, row.bytes);
        if (!changes) {
          const old = this.readNow(row.kind, row.key, true);
          if (!old?.equals(row.bytes)) throw new ProofIntegrityError("concurrent packed proof disagrees");
        } else {
          inserted++;
          written += row.bytes.length;
        }
      }
      this.database.exec("COMMIT");
      this.metrics.transactions++;
      this.metrics.inserted += inserted;
      this.metrics.reused += records.length - inserted;
      this.metrics.bytesWritten += written;
    } catch (error) {
      failure = error;
      try {
        this.database.exec("ROLLBACK");
      } catch {
        /* BEGIN may itself have failed. */
      }
    }
    for (const row of records) this.inflight.delete(row.identity);
    for (const group of groups) {
      if (failure) {
        if (group.owner) group.owner.failure ??= failure;
        group.reject(failure);
      } else group.resolve();
    }
  }
  async list(kind) {
    if (!["objects", "nodes"].includes(kind)) throw Error("invalid packed proof kind");
    await this.initialize();
    return this.database
      .prepare("SELECT key FROM proof_objects WHERE kind=? ORDER BY key")
      .all(kind)
      .map((row) => row.key);
  }
  close() {
    return (this.closing ??= (async () => {
      if (this.closed) return;
      if (this.opened) await this.opened;
      while (this.publishing) {
        this.flush();
        await new Promise(setImmediate);
      }
      this.database?.close();
      this.closed = true;
    })());
  }
}
