import { gunzipSync } from "node:zlib";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { IndexTree } from "../../../src/shared/search/index-tree.mjs";
import { SortedIndexTreeWriter } from "../../storage/trees/sorted-index-tree.mjs";
import {
  SortedIndexTreeUpdate,
  sortedIndexMutationRanges,
} from "../../storage/trees/sorted-index-tree-update.mjs";
import { indexTreeChangedKeys } from "../../index/index-tree-diff.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { encodeLogicalAddressPayload, logicalAddressCodec } from "./logical-address-codec.mjs";
import { logicalIndexOutputBuilder, storeLogicalIndexOutputs } from "../logical-index-outputs.mjs";
import {
  LOGICAL_ADDRESS_ENCODING,
  LOGICAL_ADDRESS_LIMITS,
  LOGICAL_ADDRESS_WRITE_LIMITS,
  LOGICAL_ADDRESS_POSITION_LIMITS,
  logicalAddressIndexValid,
  logicalAddressLimitsFor,
  logicalAddressValueValid,
} from "../../../src/shared/logical/logical-addresses.mjs";

/** Cold composition sorts source rows once; warm composition only applies
 * changed source directories. Placement overrides are applied last in both.
 * Paired output roots retain the current index closure without reopening
 * unchanged subtrees. Callers without that pairing still collect the complete
 * current metadata into their ordinary output catalogue. Neither path opens
 * source document, outline or search records behind address values. */
export async function mergeLogicalAddressIndexes({
  store,
  kind,
  previous = null,
  changes,
  overrides = [],
  rawKeys = false,
  signal,
  catalog,
  previousOutputs,
  onOutputs,
  progress,
}) {
  const rootOf = (index) => {
    if (!index) return null;
    if (rawKeys) return index;
    if (!logicalAddressIndexValid(index) || (index.kind ?? "ordinal") !== kind)
      throw Error("Incompatible logical address composition");
    return index.root;
  };
  const storage = {
    get: async (hash) => {
      signal?.throwIfAborted();
      const payload = await (store.getAuthenticated?.(hash) ?? store.get(hash));
      if (!payload) throw Error("Missing logical address page: " + hash);
      return gunzipSync(unwrapPayload(payload));
    },
    put: async (raw) => {
      signal?.throwIfAborted();
      return store.put(encodeLogicalAddressPayload(raw));
    },
  };
  let root = rootOf(previous);
  const limits = root
      ? logicalAddressLimitsFor(root)
      : rawKeys
        ? LOGICAL_ADDRESS_LIMITS
        : kind === "range-page"
          ? LOGICAL_ADDRESS_POSITION_LIMITS
          : LOGICAL_ADDRESS_WRITE_LIMITS,
    tree = new IndexTree(storage, limits, logicalAddressCodec),
    readers = new Map([[tree.layout, tree]]);
  const reader = (reference) => {
    if (!reference) return tree;
    let value = readers.get(reference.layout);
    if (!value) {
      value = new IndexTree(storage, logicalAddressLimitsFor(reference), logicalAddressCodec);
      readers.set(reference.layout, value);
    }
    return value;
  };
  const mutation = (key, value) => {
    if (typeof key !== "string") throw Error("invalid index edit");
    if (value === undefined || value === null) return [key];
    if (!rawKeys && !logicalAddressValueValid(kind, value))
      throw Error("Invalid composed logical address value");
    return [key, value];
  };
  const changedBatches = async function* (before, after) {
    const source = reader(after ?? before),
      keys =
        before && after && before.layout !== after.layout
          ? [
              ...new Set([
                ...(await indexTreeChangedKeys(reader(before), before, null)),
                ...(await indexTreeChangedKeys(source, null, after)),
              ]),
            ].sort()
          : await indexTreeChangedKeys(source, before, after);
    for (let at = 0; at < keys.length; at += 256) {
      signal?.throwIfAborted();
      const batch = keys.slice(at, at + 256),
        values = after ? await source.getMany(after, batch) : new Map();
      yield batch.map((key) => mutation(key, values.get(key)));
    }
  };
  const mutations = async function* () {
    for await (const change of changes) {
      signal?.throwIfAborted();
      const before = rootOf(change.before),
        after = rootOf(change.after);
      if (before?.ref === after?.ref) continue;
      if (!before) {
        const source = reader(after);
        let cursor;
        do {
          const page = await source.range(after, { after: cursor, limit: 256 });
          for (const [key, value] of page.entries) yield mutation(key, value);
          cursor = page.next;
        } while (cursor !== null);
      } else {
        for await (const batch of changedBatches(before, after)) yield* batch;
      }
    }
    for await (const [id, value] of overrides) {
      const [key, next] = mutation(rawKeys ? id : digest(id), value);
      yield [key, next, true];
    }
  };
  let completedOutputs;
  const outputBuilder = onOutputs && logicalIndexOutputBuilder({ store, signal });
  root = await writeComposition({
    store,
    storage,
    limits,
    mutations: mutations(),
    progress,
    previous: root,
    tree,
    signal,
    outputBuilder,
    onOutputs: (outputs) => (completedOutputs = outputs),
  });
  if (onOutputs) {
    await onOutputs(
      completedOutputs ??
        (await storeLogicalIndexOutputs({
          store,
          tree,
          root,
          previous: rootOf(previous),
          previousOutputs,
          signal,
          builder: outputBuilder,
        })),
    );
    return root && (rawKeys ? root : { encoding: LOGICAL_ADDRESS_ENCODING, kind, root });
  }
  const pending = root ? [root] : [];
  while (pending.length) {
    signal?.throwIfAborted();
    const reference = pending.pop(),
      node = await tree.inspect({ ...reference, layout: tree.layout });
    catalog.include(reference.ref);
    if (node.kind === "branch") pending.push(...node.children);
    else for (const row of node.rows) if (row.inline === undefined) catalog.include(row.value);
  }
  return root && (rawKeys ? root : { encoding: LOGICAL_ADDRESS_ENCODING, kind, root });
}

/** This spool is derivation work, not a retained product. A key can move from
 * the structural writer to a graft: removing its old owner must not erase its
 * current value. Current owners retain their last-write priority; explicit
 * placement overrides, including deletions, are applied last. */
async function writeComposition({
  store,
  storage,
  limits,
  mutations,
  progress,
  previous,
  tree,
  signal,
  outputBuilder,
  onOutputs,
}) {
  signal?.throwIfAborted();
  const directory = await mkdtemp(path.join(store.root, "logical-address-composition-"));
  let database;
  try {
    database = new DatabaseSync(path.join(directory, "addresses.sqlite"));
    database.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; " +
        "CREATE TABLE mutations(ordinal INTEGER PRIMARY KEY,sort BLOB NOT NULL,key TEXT NOT NULL,value TEXT,priority INTEGER NOT NULL); BEGIN",
    );
    const put = database.prepare("INSERT INTO mutations(sort,key,value,priority) VALUES(?,?,?,?)");
    const incoming = progress?.meter("mutations", { unit: "条地址变更", primary: false });
    let received = 0;
    for await (const [key, value, explicit] of mutations) {
      signal?.throwIfAborted();
      put.run(
        Buffer.from(key, "utf16le").swap16(),
        key,
        value === undefined ? null : logicalAddressCodec.canonical(value),
        explicit ? 2 : value === undefined ? 0 : 1,
      );
      if (incoming && ++received % 256 === 0) incoming.set(received);
    }
    incoming?.set(received);
    // Contribution order scatters hashes across the complete address space.
    // Append those mutations sequentially, then sort once instead of repeatedly
    // dirtying a large primary-key B-tree through a small SQLite page cache.
    // A live owner beats another owner's removal; final placement overrides
    // (including deletions) retain their existing last-write precedence.
    progress?.action("按地址排序与去重");
    database.exec(
      "CREATE TABLE entries(sort BLOB PRIMARY KEY,key TEXT NOT NULL,value TEXT) WITHOUT ROWID; " +
        "INSERT INTO entries SELECT sort,key,value FROM " +
        "(SELECT sort,key,value,row_number() OVER (PARTITION BY sort ORDER BY priority DESC,ordinal DESC) AS choice FROM mutations) " +
        "WHERE choice=1 ORDER BY sort; DROP TABLE mutations",
    );
    const edits = database.prepare("SELECT count(*) AS count FROM entries").get().count;
    if (!edits) return previous;
    // Contributions have independent, widely distributed names. Applying each
    // one's edits immediately rewrites the same radix ancestors repeatedly.
    // Coalesce this generation's edits and apply each key once in index order.
    // When most rows change, construct the final tree once instead of replaying
    // an almost complete replacement through the incremental mutation path.
    const incremental = previous && edits < previous.count / 2;
    progress?.action(incremental ? "增量更新地址索引" : "拼接地址索引");
    const accepted = progress?.meter("addresses", { unit: "个去重地址", total: edits, primary: true });
    if (incremental) {
      let completed = 0,
        reported = 0;
      return (
        await new SortedIndexTreeUpdate(storage, limits, {
          signal,
          mutations: sortedIndexMutationRanges(database),
          onApplied:
            accepted &&
            ((amount) => {
              completed += amount;
              if (completed === edits || completed - reported >= 256) {
                accepted.set(completed);
                reported = completed;
              }
            }),
        }).write(previous)
      ).root;
    }
    const entries = function* () {
      let read = 0;
      for (const row of database.prepare("SELECT key,value FROM entries ORDER BY sort").iterate()) {
        yield [row.key, row.value === null ? undefined : JSON.parse(row.value)];
        if (accepted && ++read % 256 === 0) accepted.set(read);
      }
      accepted?.set(read);
    };
    const priorRows = async function* () {
      if (!previous) return;
      let cursor;
      do {
        const page = await tree.range(previous, { after: cursor, limit: 256 });
        yield* page.entries;
        cursor = page.next;
      } while (cursor !== null);
    };
    const merged = async function* () {
      const old = priorRows()[Symbol.asyncIterator](),
        changes = entries();
      let left = await old.next(),
        right = changes.next();
      try {
        while (!left.done || !right.done) {
          signal?.throwIfAborted();
          if (right.done || (!left.done && left.value[0] < right.value[0])) {
            yield left.value;
            left = await old.next();
          } else {
            if (!left.done && left.value[0] === right.value[0]) left = await old.next();
            if (right.value[1] !== undefined) yield right.value;
            right = changes.next();
          }
        }
      } finally {
        await old.return?.();
        changes.return?.();
      }
    };
    const nodeOutputs = new WeakMap();
    let completedOutputs;
    class OwnedIndexWriter extends SortedIndexTreeWriter {
      async publish(node) {
        const reference = await super.publish(node);
        const outputs =
          node.kind === "branch"
            ? await outputBuilder.branch(
                reference,
                node.children.map((child) => nodeOutputs.get(child)),
              )
            : await outputBuilder.leaf(reference, node.rows);
        nodeOutputs.set(reference, outputs);
        completedOutputs = outputs;
        return reference;
      }
    }
    const Writer = outputBuilder ? OwnedIndexWriter : SortedIndexTreeWriter;
    const result = await new Writer(storage, limits, {
      signal,
      codec: logicalAddressCodec,
    }).write(merged());
    if (outputBuilder && result.root)
      onOutputs({ version: 1, root: result.root.ref, outputs: completedOutputs });
    return result.root;
  } finally {
    try {
      database?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
