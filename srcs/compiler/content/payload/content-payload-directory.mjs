/** Incremental placement in the existing payload-address radix directory. */
import { gzipSync, gunzipSync } from "node:zlib";
import { digest } from "../../storage/content-identity.mjs";
import { IndexTree } from "../../../src/shared/search/index-tree.mjs";
import { nativeIndexCodec } from "../../index/index-codec.mjs";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { PAYLOAD_DIRECTORY_LIMITS, payloadPackAddress } from "../../../src/shared/wire/payload-pack.mjs";
import { logicalOutputEntries } from "../../logical/storage/logical-output-entries.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";

export async function restorePayloadDirectoryOutputs(store, root, physical, signal) {
  const outputs = {},
    batch = [];
  const accept = async () => {
    const present = await mapBoundedIO(
      batch,
      Math.min(8, store.writeConcurrency ?? 8),
      ([name, hash]) => physical?.[name] === hash || store.has(hash),
      { signal },
    );
    if (!present.every(Boolean)) return false;
    for (const [name, hash] of batch) outputs[name] = hash;
    batch.length = 0;
    return true;
  };
  try {
    for await (const entry of logicalOutputEntries(store, root, signal)) {
      batch.push(entry);
      if (batch.length === 32 && !(await accept())) return null;
    }
    return (await accept()) ? outputs : null;
  } catch (error) {
    if (error.code !== "LOGICAL_OUTPUTS_UNAVAILABLE") throw error;
    return null;
  }
}

/** Placement directories use inline values. Shared reader records additionally
 * own external values: each contains its unique logical node key, so replacing
 * that entry can release its old value without searching unrelated branches. */
export async function updatePayloadIndex({
  store,
  index,
  outputs,
  changes,
  database,
  signal,
  codec,
  ownedValues = false,
}) {
  let root = index.root,
    count = 0,
    batch = [];
  const flush = async () => {
    if (!batch.length) return;
    const read = new Map(),
      written = new Map(),
      tree = new IndexTree(
        {
          get: async (hash) => {
            signal?.throwIfAborted();
            const bytes = await store.get(hash);
            if (!bytes)
              throw Object.assign(Error("Previous payload directory page unavailable"), {
                code: "PAYLOAD_DIRECTORY_UNAVAILABLE",
              });
            const raw = gunzipSync(unwrapPayload(bytes));
            read.set(hash, JSON.parse(raw));
            return raw;
          },
          put: async (raw) => {
            signal?.throwIfAborted();
            const hash = await store.put(wrapPayload(gzipSync(Buffer.from(raw), { level: 6, mtime: 0 })));
            written.set(hash, JSON.parse(raw));
            return hash;
          },
        },
        PAYLOAD_DIRECTORY_LIMITS,
        codec ?? nativeIndexCodec,
      );
    const result = await tree.apply(root, batch),
      reachable = new Set(),
      visit = (reference) => {
        if (!reference || reachable.has(reference.ref)) return;
        const node = written.get(reference.ref) ?? read.get(reference.ref);
        // An unvisited subtree survives unchanged with its previous output
        // closure; this operation never needs to reopen its healthy leaves.
        if (!node) return;
        reachable.add(reference.ref);
        if (node.kind === "branch") for (const child of node.children) visit(child);
        else if (ownedValues && node.kind === "leaf")
          for (const row of node.rows) if (row.inline === undefined) reachable.add(row.value);
      };
    visit(result.root);
    // IndexTree removes through loaded leaves. Its branch collapse flattens
    // (and loads) every discarded descendant before producing the new leaf;
    // one-child compression only discards the loaded parent. Thus all old
    // pages losing reachability are in this read frontier. Payload addresses
    // and group references fit the inline limit; neither owns detached values.
    for (const hash of read.keys()) if (!reachable.has(hash)) delete outputs[logicalAddressFile(hash)];
    if (ownedValues)
      for (const node of read.values())
        if (node.kind === "leaf")
          for (const row of node.rows)
            if (row.inline === undefined && !reachable.has(row.value))
              delete outputs[logicalAddressFile(row.value)];
    for (const hash of written.keys()) if (reachable.has(hash)) outputs[logicalAddressFile(hash)] = hash;
    root = result.root;
    batch = [];
  };
  // A logical ID's order is unrelated to digest(ID), the radix key. Feeding
  // random batches revisits almost every live branch for every 2048 edits.
  // Reuse this physical operation's disposable database to group the actual
  // keys before applying bounded edits; unchanged subtrees still stay closed.
  database.exec("CREATE TEMP TABLE payload_index_changes(key TEXT PRIMARY KEY,value TEXT) WITHOUT ROWID");
  try {
    const put = database.prepare(
      "INSERT INTO payload_index_changes VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    );
    for (const [id, value] of changes) {
      signal?.throwIfAborted();
      put.run(digest(id), value === undefined ? null : JSON.stringify(value));
      count++;
    }
    for (const row of database
      .prepare("SELECT key,value FROM payload_index_changes ORDER BY key")
      .iterate()) {
      signal?.throwIfAborted();
      batch.push(row.value === null ? [row.key] : [row.key, JSON.parse(row.value)]);
      if (batch.length === 2048) await flush();
    }
    await flush();
  } finally {
    database.exec("DROP TABLE payload_index_changes");
  }
  return { index: root ? { ...index, root } : null, outputs, changes: count };
}

export function updateContentPayloadDirectory({ changes, ...options }) {
  return updatePayloadIndex({
    ...options,
    changes: (function* () {
      for (const location of changes)
        yield [
          location.hash,
          location.pack ? payloadPackAddress(logicalAddressFile(location.pack), location) : undefined,
        ];
    })(),
  });
}
