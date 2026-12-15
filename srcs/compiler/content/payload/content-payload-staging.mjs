import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { liveContentPackMembers } from "./content-payload-state.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import {
  readStoredLogicalRange,
  storeLogicalRangeEntries,
} from "../../logical/storage/logical-range-store.mjs";
import { publishContentBatch } from "../content-publication-buffer.mjs";

/** Disposable placement work, independent of the published pack/index codecs.
 * Unique resources keep their first occurrence order on disk; batches contain
 * at most the next physical read window. No corpus-sized Map or key copy is
 * needed for membership, byte placement or directory construction. */
export class ContentPayloadStaging {
  static async open(store, signal) {
    signal?.throwIfAborted();
    await mkdir(store.root, { recursive: true });
    const directory = await mkdtemp(path.join(store.root, "payload-placement-"));
    let database;
    try {
      database = new DatabaseSync(path.join(directory, "placement.sqlite"));
      database.exec(
        "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; " +
          "CREATE TABLE resources(ordinal INTEGER PRIMARY KEY,hash TEXT NOT NULL UNIQUE,changed INTEGER NOT NULL,pack TEXT,offset INTEGER,bytes INTEGER,sourcePack TEXT,sourceOffset INTEGER,sourceBytes INTEGER,mountGroup INTEGER,direct INTEGER NOT NULL DEFAULT 0,readyDirect INTEGER NOT NULL DEFAULT 0,seed INTEGER NOT NULL DEFAULT 0); " +
          "CREATE INDEX resource_packs ON resources(pack); " +
          "CREATE TABLE previous_locations(hash TEXT PRIMARY KEY,pack TEXT NOT NULL,offset INTEGER NOT NULL,bytes INTEGER NOT NULL) WITHOUT ROWID; " +
          "CREATE TABLE packs(ordinal INTEGER PRIMARY KEY,hash TEXT NOT NULL UNIQUE,rawBytes INTEGER NOT NULL,members INTEGER NOT NULL,value TEXT NOT NULL); BEGIN",
      );
      return new ContentPayloadStaging(directory, database, signal);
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
    this.directory = directory;
    this.database = database;
    this.signal = signal;
    this.size = 0;
    this.packCount = 0;
    this.packedRecords = 0;
    this.insert = database.prepare("INSERT OR IGNORE INTO resources(hash,changed) VALUES(?,?)");
    this.find = database.prepare(
      "SELECT pack,offset,bytes,changed,sourcePack,sourceOffset,sourceBytes,direct FROM resources WHERE hash=?",
    );
    this.setDirect = database.prepare("UPDATE resources SET direct=1 WHERE hash=?");
    this.findPack = database.prepare("SELECT rawBytes FROM packs WHERE hash=?");
    this.setDirectBytes = database.prepare("UPDATE resources SET bytes=? WHERE hash=? AND pack IS NULL");
    this.insertPack = database.prepare("INSERT INTO packs(hash,rawBytes,members,value) VALUES(?,?,?,?)");
    this.sourceMember = database.prepare(
      "UPDATE resources SET sourcePack=?,sourceOffset=?,sourceBytes=? WHERE hash=? AND pack IS NULL",
    );
    this.previousMember = database.prepare(
      "INSERT INTO previous_locations(hash,pack,offset,bytes) VALUES(?,?,?,?)",
    );
    this.placeMember = database.prepare("UPDATE resources SET pack=?,offset=?,bytes=? WHERE hash=?");
    this.placeMount = database.prepare(
      "UPDATE resources SET mountGroup=? WHERE hash=? AND pack IS NULL AND mountGroup IS NULL",
    );
  }
  include(hash, unchangedDirect = false, seed = false) {
    this.signal?.throwIfAborted();
    const added = this.insert.run(hash, Number(!unchangedDirect)).changes;
    this.size += added;
    if (seed) this.database.prepare("UPDATE resources SET seed=1 WHERE hash=?").run(hash);
    if (added && this.inherited)
      this.database
        .prepare(
          "UPDATE resources SET (sourcePack,sourceOffset,sourceBytes)=(SELECT pack,offset,bytes FROM previous_payload.members WHERE hash=resources.hash) WHERE hash=?",
        )
        .run(hash);
  }
  inherit(previous) {
    this.database
      .prepare("ATTACH DATABASE ? AS previous_payload")
      .run(path.join(previous.temporaryDirectory, "state.sqlite"));
    this.database.exec(
      "DROP TABLE previous_locations; DROP INDEX resource_packs; " +
        "CREATE TEMP VIEW previous_locations AS SELECT hash,pack,offset,bytes FROM previous_payload.members WHERE live=1; " +
        "INSERT INTO resources(hash,changed,pack,offset,bytes,sourcePack,sourceOffset,sourceBytes) " +
        "SELECT hash,1,pack,offset,bytes,pack,offset,bytes FROM previous_payload.members WHERE live=1 ORDER BY hash; " +
        "INSERT OR IGNORE INTO resources(hash,changed,bytes) SELECT hash,1,bytes FROM previous_payload.direct_outputs WHERE file='content-shards/' || hash || '.bin' OR file='search-seeds/' || hash || '.bin' ORDER BY hash; " +
        "UPDATE resources SET seed=1 WHERE hash IN (SELECT hash FROM previous_payload.direct_outputs WHERE file='search-seeds/' || hash || '.bin')",
    );
    this.size = this.database.prepare("SELECT count(*) AS count FROM resources").get().count;
    this.inherited = true;
  }
  remove(hash) {
    this.size -= this.database.prepare("DELETE FROM resources WHERE hash=?").run(hash).changes;
  }
  affectedPacks(minimumBytes = 0) {
    this.database.exec(
      "CREATE INDEX resource_packs ON resources(pack); " +
        "CREATE TEMP TABLE affected_packs(hash TEXT PRIMARY KEY) WITHOUT ROWID; " +
        "INSERT INTO affected_packs SELECT DISTINCT old.pack FROM previous_payload.members old LEFT JOIN resources current ON current.hash=old.hash " +
        "WHERE (old.live=1 AND current.hash IS NULL) OR (old.live=0 AND current.hash IS NOT NULL)",
    );
    if (minimumBytes)
      this.database
        .prepare(
          "INSERT OR IGNORE INTO affected_packs SELECT hash FROM previous_payload.packs WHERE rawBytes<?",
        )
        .run(minimumBytes);
    const find = this.database.prepare("SELECT 1 FROM affected_packs WHERE hash=?");
    return (hash) => Boolean(find.get(hash));
  }
  retainHealthy() {
    this.database.exec(
      "INSERT INTO packs(hash,rawBytes,members,value) SELECT hash,rawBytes,members,value FROM previous_payload.packs old WHERE NOT EXISTS(SELECT 1 FROM affected_packs changed WHERE changed.hash=old.hash) ORDER BY ordinal",
    );
    const result = this.database
      .prepare("SELECT count(*) AS count,coalesce(sum(members),0) AS members FROM packs")
      .get();
    this.packCount += result.count;
    this.packedRecords += result.members;
    this.healthyInherited = true;
    return result.members;
  }
  release(hash, available = true) {
    this.database
      .prepare(
        "UPDATE resources SET pack=NULL,offset=NULL,bytes=CASE WHEN direct=1 THEN bytes ELSE NULL END WHERE pack=?",
      )
      .run(hash);
    if (!available)
      this.database
        .prepare("UPDATE resources SET sourcePack=NULL,sourceOffset=NULL,sourceBytes=NULL WHERE sourcePack=?")
        .run(hash);
  }
  releaseAll() {
    this.database.exec(
      "UPDATE resources SET pack=NULL,offset=NULL,bytes=CASE WHEN direct=1 THEN bytes ELSE NULL END,sourcePack=NULL,sourceOffset=NULL,sourceBytes=NULL",
    );
  }
  restoreDirect(hash, bytes, direct) {
    this.database
      .prepare("UPDATE resources SET bytes=COALESCE(bytes,?),direct=?,readyDirect=1,changed=0 WHERE hash=?")
      .run(bytes, direct, hash);
  }
  *directOutputs(outputs) {
    for (const [file, hash] of Object.entries(outputs))
      if (file !== logicalAddressFile(hash)) yield [file, hash, null, 0];
    for (const row of this.database
      .prepare("SELECT hash,bytes,direct FROM resources WHERE pack IS NULL OR direct=1 ORDER BY hash")
      .iterate())
      yield [logicalAddressFile(row.hash), row.hash, row.bytes, row.direct];
  }
  directSeeds() {
    this.database.prepare("UPDATE resources SET direct=1 WHERE seed=1").run();
  }
  *seedDirect() {
    for (const row of this.database
      .prepare("SELECT hash FROM resources WHERE seed=1 AND (pack IS NULL OR direct=1)")
      .iterate())
      yield row.hash;
  }
  location(hash) {
    const row = this.find.get(hash);
    return row?.pack ? row : null;
  }
  resource(hash) {
    return this.find.get(hash);
  }
  packBytes(hash) {
    return this.findPack.get(hash)?.rawBytes;
  }
  retainsPhysical(hash) {
    return Boolean(this.findPack.get(hash) || this.find.get(hash)?.changed === 0);
  }
  directBytes(hash, bytes) {
    this.setDirectBytes.run(bytes, hash);
  }
  direct(hash) {
    this.setDirect.run(hash);
  }
  mount(hash, group) {
    this.signal?.throwIfAborted();
    this.placeMount.run(group, hash);
  }
  source(pack, available = true) {
    const live = [];
    let bytes = 0;
    if (!this.inherited)
      for (const row of liveContentPackMembers(pack)) {
        this.signal?.throwIfAborted();
        // Missing physical bytes cannot recover a source, but the previous
        // directory still owns this address and needs an exact removal/change.
        this.previousMember.run(row.digest, pack.hash, row.offset, row.bytes);
      }
    if (available)
      for (let slot = 0; slot < pack.members.length; slot++) {
        this.signal?.throwIfAborted();
        const row = pack.members[slot];
        // A formerly unused member may become current again. Its original
        // bytes remain available, but an already retained current placement
        // must not acquire a second owner through another pack's dead space.
        if (this.sourceMember.run(pack.hash, row.offset, row.bytes, row.digest).changes) {
          live.push(slot);
          bytes += Math.ceil(row.bytes / 3) * 3;
        }
      }
    return { live, bytes };
  }
  place(pack) {
    this.signal?.throwIfAborted();
    const count = pack.live?.length ?? pack.members.length;
    this.insertPack.run(pack.hash, pack.rawBytes, count, JSON.stringify(pack));
    this.packCount++;
    this.packedRecords += count;
    for (const row of liveContentPackMembers(pack))
      this.placeMember.run(pack.hash, row.offset, row.bytes, row.digest);
  }
  preparePackingOrder() {
    // Only the current unplaced frontier receives a new transport order.
    // Retained packs keep their original offsets, including any unused slots.
    this.database.exec(
      "CREATE TEMP TABLE packing_order(ordinal INTEGER PRIMARY KEY,hash TEXT NOT NULL UNIQUE); " +
        "INSERT INTO packing_order(hash) SELECT hash FROM resources WHERE pack IS NULL AND direct=0 AND readyDirect=0 " +
        "ORDER BY mountGroup IS NULL,mountGroup,ordinal",
    );
    this.next = this.database.prepare(
      "SELECT p.ordinal,r.hash,r.pack,r.sourcePack,r.sourceOffset,r.sourceBytes,r.mountGroup " +
        "FROM packing_order p JOIN resources r ON r.hash=p.hash WHERE p.ordinal>? ORDER BY p.ordinal LIMIT ?",
    );
  }
  page(after, limit = 16) {
    return this.next.all(after, limit);
  }
  *locations() {
    for (const row of this.database
      .prepare("SELECT hash,pack,offset,bytes FROM resources WHERE pack IS NOT NULL ORDER BY ordinal")
      .iterate()) {
      this.signal?.throwIfAborted();
      yield row;
    }
  }
  *locationChanges() {
    const changes = this.database.prepare(
      "SELECT current.hash,current.pack,current.offset,current.bytes FROM resources AS current " +
        "LEFT JOIN previous_locations AS old ON old.hash=current.hash " +
        "WHERE current.pack IS NOT NULL AND (old.hash IS NULL OR current.pack IS NOT old.pack " +
        "OR current.offset IS NOT old.offset OR current.bytes IS NOT old.bytes) " +
        "UNION ALL SELECT old.hash,NULL,NULL,NULL FROM previous_locations AS old " +
        "LEFT JOIN resources AS current ON current.hash=old.hash WHERE current.pack IS NULL ORDER BY 1",
    );
    for (const row of changes.iterate()) {
      this.signal?.throwIfAborted();
      yield row;
    }
  }
  *packs() {
    for (const row of this.database.prepare("SELECT value FROM packs ORDER BY ordinal").iterate()) {
      this.signal?.throwIfAborted();
      yield JSON.parse(row.value);
    }
  }
  async storePacks(store, previous) {
    if (!this.inherited || !previous?.packsRoot)
      return storeLogicalRangeEntries(store, this.packs(), this.signal);
    this.database.exec("CREATE TEMP TABLE changed_old_packs(ordinal INTEGER PRIMARY KEY)");
    this.database.exec(
      this.healthyInherited
        ? "INSERT INTO changed_old_packs SELECT old.ordinal FROM previous_payload.packs old JOIN affected_packs changed ON changed.hash=old.hash"
        : "INSERT INTO changed_old_packs SELECT old.ordinal FROM previous_payload.packs old LEFT JOIN packs current ON current.hash=old.hash WHERE current.hash IS NULL OR current.value<>old.value",
    );
    const changed = this.database.prepare(
        "SELECT 1 FROM changed_old_packs WHERE ordinal>? AND ordinal<=? LIMIT 1",
      ),
      current = this.database.prepare("SELECT value FROM packs WHERE hash=?"),
      pending = new Map(),
      writer = new LogicalRangeWriter((bytes, hash) => {
        pending.set(hash, bytes);
        return logicalAddressFile(hash);
      }),
      flush = async () => {
        await publishContentBatch(store, pending, this.signal);
        pending.clear();
      },
      visit = async (ref, ordinal = 0) => {
        this.signal?.throwIfAborted();
        if (!changed.get(ordinal, ordinal + ref.count)) {
          writer.appendRange(ref);
          return;
        }
        const page = await readStoredLogicalRange(store, ref, this.signal);
        if (page.children)
          for (const child of page.children) {
            await visit(child, ordinal);
            ordinal += child.count;
          }
        else
          for (const row of page.rows) {
            const entry = current.get(row.value.hash);
            if (entry) writer.append(JSON.parse(entry.value));
          }
        if (pending.size >= 32) await flush();
      };
    await visit(previous.packsRoot);
    for (const row of this.database
      .prepare(
        "SELECT value FROM packs current WHERE NOT EXISTS(SELECT 1 FROM previous_payload.packs old WHERE old.hash=current.hash) ORDER BY ordinal",
      )
      .iterate()) {
      writer.append(JSON.parse(row.value));
      if (pending.size >= 32) await flush();
    }
    const root = writer.finish();
    await flush();
    return root;
  }
  async dispose() {
    try {
      this.database.close();
    } finally {
      await rm(this.directory, { recursive: true, force: true });
    }
  }
}
