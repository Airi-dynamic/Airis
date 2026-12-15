/** Explicit, reversible conversion of a complete immutable container. No
 * liveness guesses. Build and authenticate a private image under a reader
 * lease. Only the final, unchanged, sidecar-free image can be exchanged. */
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  acquireLifecycleGate,
  acquireMaintenance,
  acquireReader,
  activeReaderLease,
} from "../cache/storage-lifecycle.mjs";
import { fileStamp } from "../dependencies/file-stamp.mjs";
import { reserveDisk } from "../cache/disk-lifecycle.mjs";
import { digest } from "../content-identity.mjs";
import { proofSchema, encodeProof, decodeProof, hasPackedValues } from "./proof-value-storage.mjs";
import { ProofIntegrityError } from "./proof-integrity.mjs";

const sidecars = ["-journal", "-wal", "-shm"];
const stat = (file) => lstatSync(file, { bigint: true, throwIfNoEntry: false });
// A repack can outlive a terminal and leave a multi-GiB private image. Only
// the serialized converter may discard its own recorded, uninstalled inode.
// SQLite uses DELETE journalling for this image. WAL/SHM indicate another use.
const inode = (s) => [s.dev, s.ino, s.birthtimeNs].join(":");
function discardStaging(file, receipt) {
  const record = stat(receipt);
  if (!record) return;
  if (!record.isFile() || record.nlink !== 1n || realpathSync(receipt) !== receipt)
    throw Error("redirected proof staging receipt");
  const claim = JSON.parse(readFileSync(receipt));
  if (claim.abi !== "proof-staging/1" || !/^[0-9a-f-]{36}$/u.test(claim.id) || claim.source !== file)
    throw Error("unknown proof staging receipt");
  const temp = file + "." + claim.id + ".repack";
  const info = stat(temp);
  if (info) {
    identity(temp);
    if (inode(info) !== claim.inode || stat(temp + "-wal") || stat(temp + "-shm"))
      throw Error("proof staging owner changed");
    if (stat(temp + "-journal")) unlinkSync(temp + "-journal");
    unlinkSync(temp);
  }
  // Once rename has installed the image, this receipt is all that remains.
  unlinkSync(receipt);
}
function identity(file) {
  const info = stat(file);
  if (!info?.isFile() || info.nlink !== 1n || realpathSync(file) !== file) throw Error("unowned proof image");
  for (const suffix of sidecars) {
    const side = stat(file + suffix);
    if (side && (!side.isFile() || side.nlink !== 1n)) throw Error("redirected proof sidecar");
  }
  return fileStamp(info);
}
const layout = (db) =>
  db
    .prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY name")
    .all()
    .map((row) => [row.type, row.name, row.sql?.replaceAll(/\s+/gu, " ")])
    .map((row) => JSON.stringify(row))
    .join("\n");
function knownLayout(db, packed) {
  const expected = new DatabaseSync(":memory:");
  try {
    expected.exec(proofSchema(packed));
    if (
      layout(db) !== layout(expected) ||
      db.prepare("PRAGMA user_version").get().user_version ||
      db.prepare("PRAGMA application_id").get().application_id
    )
      throw Error("unknown proof container layout");
  } finally {
    expected.close();
  }
}

function transfer(db, packed, visit) {
  const seal = createHash("sha256");
  const select = db.prepare(
    `SELECT id,kind,key,content_hash,${packed ? "payload AS value,raw_bytes" : "value"} FROM proof_objects ORDER BY id`,
  );
  let rows = 0,
    bytes = 0;
  for (const row of select.iterate()) {
    const value = decodeProof(row);
    if (
      !Number.isSafeInteger(row.id) ||
      !["nodes", "objects"].includes(row.kind) ||
      !/^[a-f0-9]{64}$/u.test(row.key) ||
      digest(value) !== row.content_hash ||
      (row.kind === "objects" && row.key !== row.content_hash)
    )
      throw new ProofIntegrityError("cannot repack damaged proof " + row.key);
    seal.update(row.id + ":" + row.kind + ":" + row.key + ":" + row.content_hash + "\n");
    rows++;
    bytes += value.length;
    visit?.(row, value);
  }
  return { rows, bytes, seal: seal.digest("hex") };
}
function copy(source, packed, target, pack, previous) {
  target.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=-131072;");
  target.exec(proofSchema(pack));
  const put = target.prepare(
    pack
      ? "INSERT INTO proof_objects(id,kind,key,content_hash,payload,raw_bytes) VALUES(?,?,?,?,?,?)"
      : "INSERT INTO proof_objects(id,kind,key,content_hash,value) VALUES(?,?,?,?,?)",
  );
  target.exec("BEGIN IMMEDIATE");
  const high = previous ? target.prepare("SELECT max(id) AS n FROM proof_objects").get().n : null;
  let compressed = previous?.compressed ?? 0,
    inserted = 0;
  const manifest = transfer(source, packed, ({ id, kind, key, content_hash }, bytes) => {
    // The source is append-only. This is only an encoding shortcut: the
    // complete current source and complete result must still authenticate.
    if (high !== null && id <= high) return;
    inserted++;
    if (pack) {
      const encoded = encodeProof(bytes);
      if (encoded.raw_bytes) compressed++;
      put.run(id, kind, key, content_hash, encoded.value, encoded.raw_bytes);
    } else put.run(id, kind, key, content_hash, bytes);
  });
  target.exec("COMMIT");
  // Compare every physical row, including its address, after SQLite has
  // committed. A row count or a successful integrity check alone is weaker.
  if (
    target.prepare("PRAGMA quick_check(1)").get().quick_check !== "ok" ||
    transfer(target, pack).seal !== manifest.seal
  )
    throw new ProofIntegrityError("proof image did not preserve all keys and bytes");
  // Leave the private image in the foreground store's persistent mode.
  // Otherwise the first concurrent reader must upgrade DELETE to WAL.
  if (target.prepare("PRAGMA journal_mode=WAL").get().journal_mode !== "wal")
    throw Error("cannot prepare proof image for concurrent readers");
  return { ...manifest, compressed, ...(previous && { appended: inserted }) };
}
function prepareSource(source) {
  // A legacy image may never have been opened by PackedProofStore. Its
  // long SELECT must not pin a rollback journal against a foreground writer.
  try {
    return (
      source.prepare("PRAGMA journal_mode=WAL").get().journal_mode === "wal" &&
      !source.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy
    );
  } catch (error) {
    if (error.errcode === 5) return false; // SQLITE_BUSY
    throw error;
  }
}
export async function repackNavigationProofs(
  symbols,
  { pack = true, dryRun = false, waitForReaders = false, signal } = {},
) {
  const directory = path.resolve(symbols, "navigation-owned-v1");
  const file = path.join(directory, "proofs.sqlite");
  if (!stat(file)) return { status: "absent" };
  const start = performance.now();
  const id = randomUUID(),
    temp = file + "." + id + ".repack",
    receipt = file + ".repack.json";
  let staged = false,
    converter,
    reader,
    releaseDisk,
    source,
    target;
  try {
    identity(file);
    if (!dryRun) {
      converter = await acquireLifecycleGate(file + ".repacking");
      discardStaging(file, receipt);
    }
    reader = await acquireReader(directory, { purpose: "proof-repack" });
    const marker = path.join(directory, "integrity-state.json");
    const healthy = () =>
      !stat(marker) || (stat(marker).isFile() && JSON.parse(readFileSync(marker)).status === "passed");
    if (!healthy()) throw new ProofIntegrityError("repair failed navigation cache before repacking");
    source = new DatabaseSync(file, { timeout: 0, readOnly: dryRun });
    const packed = hasPackedValues(source);
    knownLayout(source, packed);
    if (packed === pack) return { status: "current", packed };
    if (dryRun)
      return {
        status: "dry-run",
        packed,
        before: Number(stat(file).size),
        lastId: source.prepare("SELECT max(id) AS lastId FROM proof_objects").get().lastId,
      };
    const original = inode(stat(file));
    let stamp, before, next, after, report, preparedMs;
    for (;;) {
      if (!prepareSource(source)) return { status: "busy" };
      stamp = identity(file);
      before = Number(stat(file).size);
      const expanded = pack
        ? 0
        : source.prepare("SELECT coalesce(sum(raw_bytes),0) AS bytes FROM proof_objects").get().bytes;
      releaseDisk = await reserveDisk(path.dirname(symbols), {
        purpose: "proof-repack",
        estimatedBytes: Math.ceil(1.1 * (before + expanded)),
      });
      if (!staged) {
        closeSync(openSync(temp, "wx", Number(stat(file).mode & 0o777n)));
        identity(temp);
        writeFileSync(
          receipt,
          JSON.stringify({ abi: "proof-staging/1", source: file, id, inode: inode(stat(temp)) }),
          { flag: "wx", flush: true },
        );
        staged = true;
      }
      target = new DatabaseSync(temp);
      report = copy(source, packed, target, pack, report);
      target.close();
      target = null;
      source.close();
      source = null;
      next = identity(temp);
      after = Number(stat(temp).size);
      if (pack && after >= before) return { status: "unchanged", before, after, ...report };
      await reader();
      reader = null;
      // The image already occupies space. Do not also count a full second
      // reservation during the handoff to the foreground.
      await releaseDisk();
      releaseDisk = null;
      preparedMs ??= performance.now() - start;
      if (waitForReaders) {
        while ((await activeReaderLease(path.dirname(directory))) || (await activeReaderLease(directory))) {
          if (inode(stat(file)) !== original) return { status: "changed" };
          await delay(250, undefined, { signal });
        }
      }
      if (identity(file) === stamp && !(stat(file + "-wal")?.size > 0n)) break;
      // Catch up once under a new reader lease. A changed prefix cannot
      // pass the two full, independent manifests. Do not chase a writer
      // indefinitely or adopt a replacement database.
      if (report.appended !== undefined) return { status: "changed" };
      if (!waitForReaders && (await activeReaderLease(directory))) return { status: "busy" };
      reader = await acquireReader(directory, { purpose: "proof-catch-up", signal });
      if (
        !healthy() ||
        inode(stat(file)) !== original ||
        identity(temp) !== next ||
        stat(file + "-journal") ||
        sidecars.some((s) => stat(temp + s))
      )
        return { status: "changed" };
      source = new DatabaseSync(file, { timeout: 0 });
      knownLayout(source, packed);
    }
    signal?.throwIfAborted();
    // Exclude both legacy symbol readers and direct proof clients. A stale
    // reader connection keeps a WAL/SHM present, which forbids replacement.
    const outer = await acquireMaintenance(path.dirname(directory));
    try {
      const release = await acquireMaintenance(directory);
      try {
        if (
          !healthy() ||
          identity(file) !== stamp ||
          identity(temp) !== next ||
          sidecars.some((s) => stat(file + s) || stat(temp + s))
        )
          return { status: "changed" };
        const handle = openSync(directory, "r");
        try {
          renameSync(temp, file);
          fsyncSync(handle);
        } finally {
          closeSync(handle);
        }
      } finally {
        await release();
      }
    } finally {
      await outer();
    }
    return { status: "complete", before, after, ...report, preparedMs, ms: performance.now() - start };
  } finally {
    try {
      target?.close();
      source?.close();
      if (staged) discardStaging(file, receipt);
    } finally {
      await Promise.all([reader?.(), releaseDisk?.(), converter?.()]);
    }
  }
}
