import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { digest } from "../../storage/content-identity.mjs";
import { PAYLOAD_PACK_FORMAT, PAYLOAD_PACK_MAX_RAW } from "../../../src/shared/wire/payload-pack.mjs";
import { logicalAddressIndexValid } from "../../../src/shared/logical/logical-addresses.mjs";
import { logicalRangeRows, logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { payloadMountRowsValid } from "../../../src/shared/wire/payload-mount-rows.mjs";
import { logicalOutputValid } from "../../logical/storage/logical-output-entries.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const file = (hash) => "content-shards/" + hash + ".bin";
function validOwnership(value) {
  const index = value?.index;
  return (
    value?.version === 1 &&
    Array.isArray(value.roots) &&
    value.roots.every(logicalRangeRefValid) &&
    hash(index?.ref) &&
    hash(index.layout) &&
    typeof index.first === "string" &&
    typeof index.last === "string" &&
    index.first <= index.last &&
    Number.isSafeInteger(index.count) &&
    index.count > 0 &&
    Number.isSafeInteger(index.bytes) &&
    index.bytes > 0 &&
    logicalRangeRefValid(value.direct)
  );
}
function validPack(pack) {
  if (!hash(pack?.hash) || !Array.isArray(pack.members) || !pack.members.length) return false;
  let end = 0;
  const members = new Set();
  for (const row of pack.members) {
    if (
      !hash(row?.digest) ||
      members.has(row.digest) ||
      row.offset !== end ||
      !Number.isSafeInteger(row.bytes) ||
      row.bytes < 1
    )
      return false;
    members.add(row.digest);
    end += Math.ceil(row.bytes / 3) * 3;
    if (end > PAYLOAD_PACK_MAX_RAW) return false;
  }
  if (pack.live !== undefined) {
    if (!Array.isArray(pack.live) || !pack.live.length) return false;
    let previous = -1;
    for (const slot of pack.live) {
      if (!Number.isSafeInteger(slot) || slot <= previous || slot >= pack.members.length) return false;
      previous = slot;
    }
  }
  return end === pack.rawBytes;
}
/** Full members authenticate immutable pack offsets. Only these slots belong
 * to the current page; an omitted selection is the historical all-live form. */
export function* liveContentPackMembers(pack) {
  if (pack.live) for (const slot of pack.live) yield pack.members[slot];
  else yield* pack.members;
}
export function decodeContentPayloadPackState(value) {
  if (
    ![1, 2].includes(value?.version) ||
    value.format !== PAYLOAD_PACK_FORMAT ||
    typeof value.page !== "string"
  )
    return null;
  if (value.version === 2 ? !logicalRangeRefValid(value.packs) : !Array.isArray(value.packs)) return null;
  if (value.readingImplementation !== undefined && !hash(value.readingImplementation)) return null;
  if (
    value.directRangeRoots !== undefined &&
    (!Array.isArray(value.directRangeRoots) || value.directRangeRoots.some((root) => !hash(root)))
  )
    return null;
  if (value.reading !== undefined && (!hash(value.reading?.key) || !hash(value.reading.result))) return null;
  if (value.ownership !== undefined && !validOwnership(value.ownership)) return null;
  if (
    value.directory &&
    (!hash(value.directory.implementation) ||
      !logicalAddressIndexValid(value.directory.index) ||
      value.directory.index.kind !== "payload" ||
      !logicalRangeRefValid(value.directory.outputs))
  )
    return null;
  if (
    value.mounts &&
    (!hash(value.mounts.implementation) ||
      (value.mounts.index === null
        ? ![2, 3, 4].includes(value.mounts.rows?.reading)
        : !logicalAddressIndexValid(value.mounts.index) || value.mounts.index.kind !== "reference") ||
      (value.mounts.placements !== undefined &&
        (!logicalAddressIndexValid(value.mounts.placements) || value.mounts.placements.kind !== "ordinal")) ||
      (value.mounts.rows !== undefined &&
        (!hash(value.mounts.rows.implementation) ||
          !payloadMountRowsValid(value.mounts.rows) ||
          !logicalRangeRefValid(value.mounts.rows.source) ||
          value.mounts.rows.source.digest !== value.mounts.rows.layoutRoot ||
          value.mounts.rows.source.count !== value.mounts.rows.root.count ||
          (value.mounts.rows.reading === 2 &&
            (!logicalRangeRefValid(value.mounts.rows.sharedEntries) ||
              !logicalRangeRefValid(value.mounts.rows.sharedOutputs) ||
              !logicalRangeRefValid(value.mounts.rows.segments) ||
              (value.mounts.rows.directPlacements === true &&
                (!logicalRangeRefValid(value.mounts.rows.placementValues) ||
                  !hash(value.mounts.rows.flowRoot) ||
                  !hash(value.mounts.rows.contentRoot))))) ||
          ([3, 4].includes(value.mounts.rows.reading) &&
            (!hash(value.mounts.rows.rowImplementation) ||
              (value.mounts.rows.semantic !== undefined &&
                (!hash(value.mounts.rows.semantic.key) || !hash(value.mounts.rows.semantic.result))) ||
              !hash(value.mounts.rows.flowRoot) ||
              !hash(value.mounts.rows.contentRoot) ||
              !logicalRangeRefValid(value.mounts.rows.sharedEntries) ||
              !logicalRangeRefValid(value.mounts.rows.segments) ||
              !logicalRangeRefValid(value.mounts.rows.deliverySegments) ||
              !logicalRangeRefValid(value.mounts.rows.semanticOutputs) ||
              !logicalRangeRefValid(value.mounts.rows.placementValues))) ||
          !logicalRangeRefValid(value.mounts.rows.outputs))) ||
      !logicalRangeRefValid(value.mounts.entries) ||
      !logicalRangeRefValid(value.mounts.outputs))
  )
    return null;
  // Historical whole-record state remains readable. New products put this
  // membership check in the disk spool and never decode an all-pack array.
  if (value.version === 1) {
    const members = new Set(),
      packs = new Set();
    for (const pack of value.packs) {
      if (!validPack(pack) || packs.has(pack.hash)) return null;
      packs.add(pack.hash);
      for (const row of liveContentPackMembers(pack)) {
        if (members.has(row.digest)) return null;
        members.add(row.digest);
      }
    }
  }
  return value;
}

class ContentPayloadPackState {
  static async open(store, signal) {
    await mkdir(store.root, { recursive: true });
    const directory = await mkdtemp(path.join(store.root, "payload-state-"));
    let database;
    try {
      signal?.throwIfAborted();
      database = new DatabaseSync(path.join(directory, "state.sqlite"));
      database.exec(
        "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; " +
          "CREATE TABLE packs(ordinal INTEGER PRIMARY KEY,hash TEXT NOT NULL UNIQUE,rawBytes INTEGER NOT NULL,members INTEGER NOT NULL,value TEXT NOT NULL); " +
          "CREATE TABLE member_candidates(ordinal INTEGER PRIMARY KEY,hash TEXT NOT NULL,pack TEXT NOT NULL,offset INTEGER NOT NULL,bytes INTEGER NOT NULL,live INTEGER NOT NULL); " +
          "CREATE TABLE direct_outputs(file TEXT PRIMARY KEY,hash TEXT NOT NULL,bytes INTEGER,direct INTEGER NOT NULL) WITHOUT ROWID; BEGIN",
      );
      return new ContentPayloadPackState(directory, database, signal);
    } catch (error) {
      try {
        database?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
      throw error;
    }
  }
  constructor(directory, database, signal) {
    this.temporaryDirectory = directory;
    this.database = database;
    this.signal = signal;
    this.count = 0;
    this.insert = database.prepare(
      "INSERT OR IGNORE INTO packs(hash,rawBytes,members,value) VALUES(?,?,?,?)",
    );
    this.insertMember = database.prepare(
      "INSERT INTO member_candidates(hash,pack,offset,bytes,live) VALUES(?,?,?,?,?)",
    );
    this.insertDirect = database.prepare("INSERT INTO direct_outputs VALUES(?,?,?,?)");
  }
  include(pack) {
    this.signal?.throwIfAborted();
    if (
      !validPack(pack) ||
      this.insert.run(
        pack.hash,
        pack.rawBytes,
        pack.live?.length ?? pack.members.length,
        JSON.stringify(pack),
      ).changes !== 1
    )
      return false;
    const live = pack.live && new Set(pack.live);
    for (const [slot, row] of pack.members.entries())
      this.insertMember.run(row.digest, pack.hash, row.offset, row.bytes, Number(!live || live.has(slot)));
    this.count++;
    return true;
  }
  *packs() {
    for (const row of this.database.prepare("SELECT value FROM packs ORDER BY ordinal").iterate()) {
      this.signal?.throwIfAborted();
      yield JSON.parse(row.value);
    }
  }
  *headers() {
    yield* this.database.prepare("SELECT hash,rawBytes,members FROM packs ORDER BY ordinal").iterate();
  }
  pack(hash) {
    const row = this.database.prepare("SELECT value FROM packs WHERE hash=?").get(hash);
    return row && JSON.parse(row.value);
  }
  *directOutputs() {
    yield* this.database.prepare("SELECT file,hash,bytes,direct FROM direct_outputs ORDER BY file").iterate();
  }
  finish() {
    if (
      this.database
        .prepare("SELECT hash FROM member_candidates WHERE live=1 GROUP BY hash HAVING count(*)>1 LIMIT 1")
        .get()
    )
      return false;
    this.database.exec(
      "CREATE TABLE members(hash TEXT PRIMARY KEY,pack TEXT NOT NULL,offset INTEGER NOT NULL,bytes INTEGER NOT NULL,live INTEGER NOT NULL) WITHOUT ROWID; " +
        "INSERT INTO members SELECT hash,pack,offset,bytes,live FROM " +
        "(SELECT hash,pack,offset,bytes,live,row_number() OVER (PARTITION BY hash ORDER BY live DESC,ordinal) AS choice FROM member_candidates) " +
        "WHERE choice=1 ORDER BY hash; DROP TABLE member_candidates; COMMIT",
    );
    return true;
  }
  async dispose() {
    try {
      this.database.close();
    } finally {
      await rm(this.temporaryDirectory, { recursive: true, force: true });
    }
  }
}

export async function readContentPayloadPackState(store, key, page, signal) {
  if (!hash(key)) return null;
  const raw = await store.get(key);
  if (!raw || digest(raw) !== key) return null;
  let value;
  try {
    value = decodeContentPayloadPackState(JSON.parse(raw));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!value || value.page !== page) return null;
  const state = await ContentPayloadPackState.open(store, signal);
  let accepted = false;
  try {
    const packs =
      value.version === 1
        ? value.packs
        : (async function* () {
            for await (const { value: pack } of logicalRangeRows(
              value.packs,
              (ref) => readStoredLogicalRange(store, ref, signal),
              { signal },
            ))
              yield pack;
          })();
    for await (const pack of packs) if (!state.include(pack)) return null;
    if (value.ownership)
      for await (const { value: direct } of logicalRangeRows(
        value.ownership.direct,
        (ref) => readStoredLogicalRange(store, ref, signal),
        { signal },
      )) {
        if (
          !Array.isArray(direct) ||
          !logicalOutputValid(direct[0], direct[1]) ||
          !(direct[2] === null || (Number.isSafeInteger(direct[2]) && direct[2] >= 0)) ||
          ![0, 1].includes(direct[3])
        )
          return null;
        state.insertDirect.run(...direct);
      }
    if (!state.finish()) return null;
    state.page = value.page;
    state.directory = value.directory;
    state.mounts = value.mounts;
    state.readingImplementation = value.readingImplementation;
    state.reading = value.reading;
    state.ownership = value.ownership;
    state.packingPolicy = value.packingPolicy;
    state.directRangeRoots = value.directRangeRoots;
    state.packsRoot = value.version === 2 ? value.packs : null;
    accepted = true;
    return state;
  } catch (error) {
    if (error.code !== "LOGICAL_RANGE_UNAVAILABLE") throw error;
    return null;
  } finally {
    if (!accepted) await state.dispose();
  }
}

/** Only verified physical outputs certify their private logical members. */
export function contentPackTrustedPayloads(previous, physical) {
  if (!previous || !physical) return physical;
  const result = { ...physical };
  for (const pack of previous.packs())
    if (physical[file(pack.hash)] === pack.hash)
      for (const row of liveContentPackMembers(pack)) result[file(row.digest)] = row.digest;
  return result;
}
