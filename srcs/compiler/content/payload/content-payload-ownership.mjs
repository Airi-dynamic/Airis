import { gunzipSync } from "node:zlib";
import { IndexTree } from "../../../src/shared/search/index-tree.mjs";
import { SortedIndexTreeWriter } from "../../storage/trees/sorted-index-tree.mjs";
import {
  SortedIndexTreeUpdate,
  sortedIndexMutationRanges,
} from "../../storage/trees/sorted-index-tree-update.mjs";
import {
  logicalAddressCodec,
  encodeLogicalAddressPayload,
} from "../../logical/composition/logical-address-codec.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { isInlineAppOutput } from "../../../src/shared/wire/inline-app-path.mjs";
import { logicalOutputDigest, logicalOutputValid } from "../../logical/storage/logical-output-entries.mjs";
import {
  logicalAddressLimitsFor,
  LOGICAL_ADDRESS_WRITE_LIMITS,
} from "../../../src/shared/logical/logical-addresses.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";

/** Ownership keeps directory and count metadata, while the existing output
 * owner retains physical packs. Logical member names never pin loose copies. */
export async function visitPayloadOwnership(store, ownership, signal) {
  for (const root of [...ownership.roots, ownership.direct])
    for await (const _ of logicalRangeRows(root, (ref) => readStoredLogicalRange(store, ref, signal), {
      signal,
    })) {
      /* Directory values name resources already owned by physical delivery. */
    }
  const storage = { get: async (hash) => gunzipSync(unwrapPayload(await store.get(hash))) },
    tree = new IndexTree(storage, logicalAddressLimitsFor(ownership.index), logicalAddressCodec),
    pending = [ownership.index];
  while (pending.length) {
    signal?.throwIfAborted();
    const node = await tree.inspect({ ...pending.pop(), layout: ownership.index.layout });
    if (node.kind === "branch") pending.push(...node.children);
    else for (const row of node.rows) if (row.inline === undefined) await storage.get(row.value);
  }
}

/** Directory references retain completed source closures. Repeated roots are
 * matched by occurrence before deriving file deltas, so a shared resource is
 * removed only after its final current owner disappears. All staging lives in
 * the existing physical operation's disposable SQLite transaction. */
export async function preparePayloadOwnership({ store, database, roots, previous, signal, progress }) {
  if (!roots) return null;
  const directories = progress?.meter("directories", { unit: "资源目录" });
  const changes = progress?.meter("changes", { unit: "归属变更" });
  database.exec(
    "CREATE TEMP TABLE app_members(file TEXT PRIMARY KEY,hash TEXT NOT NULL) WITHOUT ROWID; " +
      "CREATE TEMP TABLE ownership_events(key TEXT NOT NULL,delta INTEGER NOT NULL); " +
      "CREATE TEMP TABLE ownership_claims(digest TEXT PRIMARY KEY,reference TEXT NOT NULL,count INTEGER NOT NULL) WITHOUT ROWID",
  );
  const add = database.prepare("INSERT INTO ownership_events VALUES(?,?)"),
    appMember = database.prepare("INSERT OR IGNORE INTO app_members VALUES(?,?)"),
    claim = database.prepare(
      "INSERT INTO ownership_claims VALUES(?,?,1) ON CONFLICT(digest) DO UPDATE SET count=count+1",
    ),
    take = database.prepare("UPDATE ownership_claims SET count=count-1 WHERE digest=? AND count>0"),
    storage = {
      get: async (hash) => {
        signal?.throwIfAborted();
        return gunzipSync(unwrapPayload(await store.get(hash)));
      },
      put: (raw) => store.put(encodeLogicalAddressPayload(raw)),
    },
    limits = previous ? logicalAddressLimitsFor(previous.index) : LOGICAL_ADDRESS_WRITE_LIMITS,
    tree = new IndexTree(storage, limits, logicalAddressCodec),
    read = (ref) => readStoredLogicalRange(store, ref, signal);
  const expand = async (reference, delta, children) => {
    signal?.throwIfAborted();
    add.run("directory:" + reference.digest, delta);
    const page = await read(reference);
    directories?.add(1);
    if (page.children) await children(page.children, delta);
    else
      for (const { value } of page.rows) {
        if (!Array.isArray(value) || !logicalOutputValid(value[0], value[1]))
          throw Error("Physical ownership requires a complete output directory");
        if (isInlineAppOutput(value[0])) appMember.run(value[0], value[1]);
        add.run("file:" + value[0], delta);
      }
  };
  const addNew = async (references) => {
    const known = previous
      ? await tree.getMany(
          previous.index,
          references.map((ref) => "directory:" + ref.digest),
        )
      : new Map();
    for (const reference of references) {
      if ((known.get("directory:" + reference.digest) ?? 0) > 0)
        claim.run(reference.digest, JSON.stringify(reference));
      else await expand(reference, 1, addNew);
    }
  };
  const removeOld = async (references) => {
    for (const reference of references)
      if (!take.run(reference.digest).changes) await expand(reference, -1, removeOld);
  };
  const addRemaining = async (references, delta) => {
    for (const reference of references) await expand(reference, delta, addRemaining);
  };
  await addNew(roots);
  if (previous) await removeOld(previous.roots);
  for (const row of database.prepare("SELECT reference,count FROM ownership_claims WHERE count>0").iterate())
    await addRemaining([JSON.parse(row.reference)], row.count);

  // Source order need not be hash order. Sort the final deltas once rather
  // than updating a large random-key primary table for every source member.
  database.exec(
    "CREATE TEMP TABLE ownership_changes(sort BLOB PRIMARY KEY,key TEXT NOT NULL,value TEXT,delta INTEGER NOT NULL,first INTEGER NOT NULL,previous INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID",
  );
  const put = database.prepare(
      "INSERT INTO ownership_changes(sort,key,value,delta,first) VALUES(?,?,NULL,?,?)",
    ),
    set = database.prepare("UPDATE ownership_changes SET value=?,previous=? WHERE sort=?");
  for (const row of database
    .prepare(
      "SELECT key,sum(delta) AS delta,min(rowid) AS first FROM ownership_events GROUP BY key HAVING sum(delta)<>0 ORDER BY key",
    )
    .iterate())
    put.run(Buffer.from(row.key, "utf16le").swap16(), row.key, row.delta, row.first);
  const batch = [];
  const resolve = async () => {
    const counts = previous
      ? await tree.getMany(
          previous.index,
          batch.map((row) => row.key),
        )
      : new Map();
    for (const row of batch) {
      const before = counts.get(row.key) ?? 0,
        count = before + row.delta;
      if (!Number.isSafeInteger(count) || count < 0) throw Error("Physical resource ownership differs");
      set.run(count ? String(count) : null, before, row.sort);
    }
    changes?.add(batch.length);
    batch.length = 0;
  };
  for (const row of database
    .prepare("SELECT sort,key,delta FROM ownership_changes ORDER BY sort")
    .iterate()) {
    batch.push(row);
    if (batch.length === 256) await resolve();
  }
  if (batch.length) await resolve();
  let index;
  if (previous)
    index = (
      await new SortedIndexTreeUpdate(storage, limits, {
        signal,
        mutations: sortedIndexMutationRanges(database, "ownership_changes"),
      }).write(previous.index)
    ).root;
  else
    index = (
      await new SortedIndexTreeWriter(storage, limits, { signal, codec: logicalAddressCodec }).write(
        (function* () {
          for (const row of database
            .prepare("SELECT key,value FROM ownership_changes WHERE value IS NOT NULL ORDER BY sort")
            .iterate())
            yield [row.key, Number(row.value)];
        })(),
      )
    ).root;
  return {
    receipt: { version: 1, roots, index },
    *files() {
      for (const row of database
        .prepare(
          "SELECT substr(key,6) AS file,value,previous,app_members.hash FROM ownership_changes LEFT JOIN app_members ON app_members.file=substr(key,6) WHERE key LIKE 'file:%' ORDER BY first",
        )
        .iterate()) {
        signal?.throwIfAborted();
        yield {
          file: row.file,
          hash: row.hash ?? logicalOutputDigest(row.file),
          count: Number(row.value),
          previous: row.previous,
        };
      }
    },
  };
}
