import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { LogicalRangeWriter } from "../logical/storage/logical-range-writer.mjs";
import { LogicalAddressWriter } from "../logical/composition/logical-addresses.mjs";
import { logicalAddressFile } from "../../src/shared/logical/logical-addresses.mjs";
import { logicalRangeRows } from "../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../logical/storage/logical-range-store.mjs";
import { LogicalOutputCatalog, logicalOutputEntries } from "../logical/storage/logical-output-catalog.mjs";
import { prepareDslInspectionSource } from "./dsl-inspection-source.mjs";

/** Compose closed source products through the existing range encoding. A small
 * disk spool orders dialect/lane/source groups; neither their raw bodies nor
 * an all-source JavaScript table is retained. This metadata order does not
 * prescribe article reparenting. The host supplies its existing memo session;
 * cache storage and verification are outside this production recipe. */
export async function composeDslInspectionCatalogue({
  inventory,
  store,
  include,
  signal,
  onProgress,
  onWork,
  session,
  implementation,
}) {
  await mkdir(store.root, { recursive: true });
  const directory = await mkdtemp(path.join(store.root, "dsl-inspection-")),
    cache = session,
    recipe = implementation ?? inventory.manifest.implementation;
  let database, addresses;
  const pending = new Map();
  let pendingBytes = 0;
  const emit = (bytes, hash) => {
    include(hash);
    if (!pending.has(hash)) {
      pending.set(hash, bytes);
      pendingBytes += bytes.length;
    }
    return logicalAddressFile(hash);
  };
  const drain = async (force = false) => {
    if (!force && pendingBytes < 1024 ** 2) return;
    for (const [hash, bytes] of pending) {
      signal?.throwIfAborted();
      if ((await store.put(bytes)) !== hash) throw Error("DSL 检查目录发布摘要不一致");
    }
    pending.clear();
    pendingBytes = 0;
  };
  try {
    database = new DatabaseSync(path.join(directory, "groups.sqlite"));
    database.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE groups(type TEXT,lane INTEGER,source TEXT,value TEXT,PRIMARY KEY(type,lane,source)) WITHOUT ROWID; BEGIN",
    );
    const insert = database.prepare("INSERT INTO groups VALUES(?,?,?,?)");
    let sources = 0,
      sourcesBuilt = 0,
      sourcesReused = 0;
    for (const source of inventory.sources(signal)) {
      const product = await prepareDslInspectionSource({
        inventory,
        source,
        session: cache,
        implementation: recipe,
        signal,
      });
      if (product.built) sourcesBuilt++;
      else sourcesReused++;
      for (const group of product.manifest.groups)
        insert.run(group.type, group.lane, source.identity, JSON.stringify(group));
      for await (const [, hash] of logicalOutputEntries(store, product.outputs, signal)) include(hash);
      onProgress?.({
        phase: "sources",
        completed: ++sources,
        total: inventory.manifest.documents,
        source: source.identity,
      });
    }
    database.exec("COMMIT");
    const records = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
      identities = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
      groups = [];
    addresses = new LogicalAddressWriter({
      store,
      signal,
      emit: (_bytes, hash) => {
        include(hash);
        return logicalAddressFile(hash);
      },
    });
    let ordinal = 0,
      current;
    for (const row of database
      .prepare("SELECT type,lane,value FROM groups ORDER BY type,lane,source")
      .iterate()) {
      signal?.throwIfAborted();
      const group = JSON.parse(row.value);
      if (!current || current.type !== row.type || current.lane !== row.lane) {
        if (current) groups.push({ ...current, to: ordinal });
        current = { type: row.type, lane: row.lane, from: ordinal };
      }
      records.appendRange(group.records);
      identities.appendRange(group.identities);
      for await (const { value } of logicalRangeRows(
        group.identities,
        (ref) => readStoredLogicalRange(store, ref, signal),
        { signal },
      )) {
        await addresses.append(value.key, ordinal++);
        if (ordinal % 128 === 0)
          onProgress?.({ phase: "build", completed: ordinal, total: inventory.manifest.blocks });
      }
      await drain();
    }
    if (current) groups.push({ ...current, to: ordinal });
    const root = records.finish(),
      compact = identities.finish(),
      index = await addresses.finish();
    await drain(true);
    onProgress?.({ phase: "build", completed: ordinal, total: inventory.manifest.blocks });
    onWork?.({ sourcesBuilt, sourcesReused, records: ordinal });
    return {
      version: 1,
      dataset: "playground/dsl",
      inputs: inventory.manifest.inputs,
      inventory: inventory.manifest.implementation,
      root,
      identities: compact,
      identitiesVersion: 2,
      index,
      counts: inventory.manifest.counts,
      groups,
    };
  } finally {
    try {
      await addresses?.dispose();
    } finally {
      try {
        database?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}

/** The actual manifest/closure envelope belongs to the same producer recipe.
 * The host still owns memo lookup, availability verification and its lease. */
export async function storeDslInspectionCatalogueProduct({
  inventory,
  store,
  signal,
  onProgress,
  onWork,
  session,
  sourceImplementation,
}) {
  const outputs = await LogicalOutputCatalog.open(store, signal);
  try {
    const manifest = await composeDslInspectionCatalogue({
      inventory,
      store,
      signal,
      onProgress,
      onWork,
      session,
      implementation: sourceImplementation,
      include: (hash) => outputs.include(hash),
    });
    return {
      manifest,
      product: {
        manifest: await store.put(Buffer.from(JSON.stringify(manifest))),
        outputs: await outputs.finish(),
      },
    };
  } finally {
    await outputs.dispose();
  }
}
