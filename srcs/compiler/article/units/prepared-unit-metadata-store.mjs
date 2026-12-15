import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { preparedMetadataTuple, preparedMetadataFields } from "./prepared-unit-metadata.mjs";
import {
  accessPreparedUnitMetadata,
  withPreparedMetadataScope,
} from "../regions/prepared-region-memo-store.mjs";
const table = "prepared_unit_metadata";
// WAL creates the first database page even before a user table exists. Set the
// pointer-map layout first; setting auto_vacuum after WAL silently leaves NONE.
const initialize = (db) =>
  db.exec(`PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS ${table} (
 key TEXT PRIMARY KEY, analysis TEXT NOT NULL, facts TEXT NOT NULL,
 presentation TEXT NOT NULL, delivery TEXT, analysis_bytes BLOB NOT NULL,
 facts_bytes BLOB NOT NULL, presentation_bytes BLOB NOT NULL, delivery_bytes BLOB
) WITHOUT ROWID;`);
const tooLarge = (error) => error?.code === "ERR_SQLITE_ERROR" && (error.errcode & 255) === 18;
const corrupt = (error) => error?.code === "ERR_SQLITE_ERROR" && (error.errcode & 255) === 11;
const current = (signal) => () => signal?.throwIfAborted();
function matches(row, tuple) {
  return row && preparedMetadataFields.every((field, i) => (row[field] ?? null) === tuple.addresses[i]);
}
export async function readStoredPreparedMetadata(root, reference, fields, { signal } = {}) {
  const tuple = preparedMetadataTuple(reference);
  if (!tuple) return null;
  if (fields.some((field) => !preparedMetadataFields.includes(field)))
    throw Error("invalid prepared metadata field");
  const selected = preparedMetadataFields.filter((field) => fields.includes(field));
  const selection = selected.reduce((mask, field) => mask | (1 << preparedMetadataFields.indexOf(field)), 0);
  if (!selected.length) return {};
  try {
    const result = await accessPreparedUnitMetadata(
      root,
      tuple.key,
      { beforePublish: current(signal) },
      (entry) => {
        const statements = (entry.metadataReads ??= new Map());
        let statement = statements.get(selection);
        if (!statement) {
          statement = entry.db.prepare(
            `SELECT ${selected.map((field) => field + "_bytes").join(",")} FROM ${table} WHERE key=?`,
          );
          statements.set(selection, statement);
        }
        const row = statement.get(tuple.key);
        if (!row) return null;
        const captured = {};
        // Own/authenticate selected bytes while this exact connection owner is
        // live; no SQLite result view escapes a temporary scope's close.
        for (const field of selected) {
          const value = row[field + "_bytes"];
          if (!(value instanceof Uint8Array)) continue;
          const bytes = Buffer.from(value);
          if (digest(bytes) === tuple.addresses[preparedMetadataFields.indexOf(field)])
            captured[field] = bytes;
        }
        return captured;
      },
    );
    signal?.throwIfAborted();
    return result?.unavailable ? null : (result ?? null);
  } catch (error) {
    if (tooLarge(error) || corrupt(error)) return null;
    throw error;
  }
}
export async function writeStoredPreparedMetadata(root, reference, objects, { signal } = {}) {
  const tuple = preparedMetadataTuple(reference);
  if (!tuple) return false;
  // The ContentStore boundary takes its own snapshot before any admission await.
  const bytes = tuple.addresses.map((hash) => (hash === null ? null : Buffer.from(objects.get(hash) ?? [])));
  if (bytes.some((value, i) => value !== null && digest(value) !== tuple.addresses[i]))
    throw Error("prepared metadata identity changed");
  const fallback = () => ({
    stored: false,
    objects: new Map(tuple.addresses.flatMap((hash, i) => (hash === null ? [] : [[hash, bytes[i]]]))),
  });
  const admissionBytes = 3 * (bytes.reduce((sum, value) => sum + (value?.length ?? 0), 0) + 4096);
  try {
    const written = await accessPreparedUnitMetadata(
      root,
      tuple.key,
      { create: true, initialize, beforePublish: current(signal), admissionBytes },
      (entry) => {
        const db = entry.db;
        let transaction = false;
        try {
          db.exec("BEGIN IMMEDIATE");
          transaction = true;
          // Same key means this exact address tuple. Replacing damaged bytes
          // with actual same-SHA producer bytes never overwrites another tuple.
          const prior = (entry.metadataPrior ??= db.prepare(`SELECT * FROM ${table} WHERE key=?`)).get(
            tuple.key,
          );
          if (prior && !matches(prior, tuple)) {
            // A damaged row cannot be trusted as content. Preserve the normal
            // loose repair backend instead of replacing an unrelated tuple.
            db.exec("ROLLBACK");
            transaction = false;
            return false;
          }
          if (
            prior &&
            preparedMetadataFields.every((field, i) =>
              bytes[i] === null
                ? prior[field + "_bytes"] == null
                : prior[field + "_bytes"] instanceof Uint8Array && bytes[i].equals(prior[field + "_bytes"]),
            )
          ) {
            db.exec("COMMIT");
            transaction = false;
            return true;
          }
          (entry.metadataInsert ??=
            db.prepare(`INSERT INTO ${table}(key,analysis,facts,presentation,delivery,analysis_bytes,facts_bytes,presentation_bytes,delivery_bytes)
            VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET analysis_bytes=excluded.analysis_bytes,
            facts_bytes=excluded.facts_bytes,presentation_bytes=excluded.presentation_bytes,delivery_bytes=excluded.delivery_bytes`)).run(
            tuple.key,
            ...tuple.addresses,
            ...bytes,
          );
          signal?.throwIfAborted();
          db.exec("COMMIT");
          transaction = false;
          return true;
        } finally {
          if (transaction) db.exec("ROLLBACK");
        }
      },
    );
    return written === true ? true : fallback();
  } catch (error) {
    if (tooLarge(error) || corrupt(error)) return fallback();
    throw error;
  }
}
/** Visible container lengths match cache-gc's existing st_size budget, not
 * global statfs free-space gains (CoW/shared extents can behave differently).
 * Only finite known container names are inspected; no CAS/tree census. */
export async function preparedMetadataContainerBytes(root) {
  const directory = path.join(await realpath(root), "prepared-unit-metadata");
  const physical = await realpath(directory).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (physical === null) return 0;
  if (physical !== directory)
    throw Object.assign(Error("redirected prepared metadata directory"), { code: "EINVAL" });
  let bytes = 0;
  for (const prefix of "0123456789abcdef")
    for (const suffix of ["", "-wal", "-shm"]) {
      const file = path.join(directory, prefix + ".sqlite" + suffix);
      const info = await lstat(file).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!info) continue;
      if (!info.isFile())
        throw Object.assign(Error("prepared metadata container is not a regular file"), { code: "EINVAL" });
      bytes += info.size;
    }
  return bytes;
}
const numberPragma = (db, name) => Number(Object.values(db.prepare("PRAGMA " + name).all()[0])[0]);
const checkpoint = (db) =>
  Number(Object.values(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all()[0])[0]) === 0;
// Scheduling quantum only; all existing free pages can be reclaimed through
// finite progressing batches. It does not reject or cap any legal unit.
const RECLAIM_PAGE_BATCH = 4096;
// A current database-page image per WAL frame is a deliberately coarse write
// admission estimate, not a proof of filesystem allocation/CoW metadata peak.
const walWriteEstimate = (pages, pageSize) => 32 + pages * (pageSize + 24);
/** Caller owns the existing exclusive renderer lease. Content references and
 * membership were authenticated before this routine. No live DB/WAL is unlinked. */
export async function prunePreparedMetadata(root, retained, { dryRun = false, checkDemand } = {}) {
  const before = await preparedMetadataContainerBytes(root);
  const result = await withPreparedMetadataScope(() =>
    pruneOwnedMetadata(root, retained, dryRun, checkDemand),
  );
  // This fresh scope has actually joined operations and closed every FD. A
  // checkpoint or SQLite last-close cleanup is reflected in the final length.
  const after = await preparedMetadataContainerBytes(root);
  return {
    ...result,
    containerBytesBefore: before,
    containerBytesAfter: after,
    containerBytesReleased: dryRun ? 0 : Math.max(0, before - after),
  };
}
async function pruneOwnedMetadata(root, retained, dryRun, checkDemand) {
  let deleted = 0,
    bytes = 0,
    unavailable = 0,
    legacyNoneShards = 0;
  let vacuumPages = 0,
    checkpointBlocked = 0,
    reclaimStalled = 0;
  const corruptShards = [];
  for (const prefix of "0123456789abcdef") {
    checkDemand?.();
    // A point read can succeed even when another page or its reverse pointer
    // is damaged. Check the shard before DELETE or incremental vacuum.
    const shape = await accessPreparedUnitMetadata(root, prefix, {}, ({ db }) => ({
      healthy: db.prepare("PRAGMA quick_check(1)").get()?.quick_check === "ok",
      pageSize: numberPragma(db, "page_size"),
      pages: numberPragma(db, "page_count"),
    })).catch((error) => {
      if (corrupt(error)) return { healthy: false };
      throw error;
    });
    if (shape?.unavailable) {
      unavailable++;
      continue;
    }
    if (!shape) continue;
    if (!shape.healthy) {
      corruptShards.push(prefix);
      continue;
    }
    const value = await accessPreparedUnitMetadata(
      root,
      prefix,
      {
        writable: !dryRun,
        ...(!dryRun ? { admissionBytes: walWriteEstimate(shape.pages, shape.pageSize) } : {}),
      },
      (entry) => {
        const db = entry.db;
        let transaction = false,
          count = 0,
          logical = 0;
        try {
          if (!dryRun) {
            db.exec("BEGIN IMMEDIATE");
            transaction = true;
          }
          const remove = !dryRun && db.prepare(`DELETE FROM ${table} WHERE key=?`);
          const select = db.prepare(
            `SELECT key,length(analysis_bytes)+length(facts_bytes)+length(presentation_bytes)+coalesce(length(delivery_bytes),0) AS bytes FROM ${table} WHERE key>? ORDER BY key LIMIT 256`,
          );
          let after = "";
          for (;;) {
            checkDemand?.();
            const rows = select.all(after);
            if (!rows.length) break;
            after = rows.at(-1).key;
            for (const row of rows) {
              if (retained.has(row.key)) continue;
              count++;
              logical += row.bytes;
              if (remove) remove.run(row.key);
            }
          }
          if (transaction) {
            db.exec("COMMIT");
            transaction = false;
          }
          return {
            count,
            logical,
            mode: numberPragma(db, "auto_vacuum"),
            free: numberPragma(db, "freelist_count"),
          };
        } finally {
          if (transaction) db.exec("ROLLBACK");
        }
      },
    );
    if (value?.unavailable) {
      unavailable++;
      continue;
    }
    if (!value) continue;
    deleted += value.count;
    bytes += value.logical;
    if (value.mode === 0) legacyNoneShards++;
    if (dryRun || value.mode !== 2 || value.free === 0) continue;
    let free = value.free;
    while (free > 0) {
      checkDemand?.();
      const batch = await accessPreparedUnitMetadata(
        root,
        prefix,
        // DELETE already admitted this shard's whole-page WAL peak for this
        // exclusive phase. A successful TRUNCATE below retires that WAL before
        // the next quantum reuses the same envelope. Keep the ordinary timed
        // write observation without charging a full DB image on every batch.
        { writable: true, admissionBytes: 0 },
        (entry) => {
          const db = entry.db;
          // End/recycle the preceding WAL before moving more pages. Busy is
          // observed once and reported; there is no blocking retry loop.
          if (!checkpoint(db)) return { blocked: true };
          const before = numberPragma(db, "freelist_count");
          if (!before) return { free: 0, removed: 0 };
          db.exec("PRAGMA incremental_vacuum(" + Math.min(before, RECLAIM_PAGE_BATCH) + ")");
          const after = numberPragma(db, "freelist_count");
          const complete = checkpoint(db);
          return { free: after, removed: Math.max(0, before - after), blocked: !complete };
        },
      );
      if (batch?.unavailable || !batch) {
        unavailable++;
        break;
      }
      vacuumPages += batch.removed ?? 0;
      if (batch.blocked) {
        checkpointBlocked++;
        break;
      }
      if (batch.free >= free) {
        reclaimStalled++;
        break;
      }
      free = batch.free;
      if (free) await new Promise(setImmediate);
    }
  }
  return {
    deleted,
    bytes,
    unavailable,
    legacyNoneShards,
    vacuumPages,
    checkpointBlocked,
    reclaimStalled,
    corruptShards,
  };
}
