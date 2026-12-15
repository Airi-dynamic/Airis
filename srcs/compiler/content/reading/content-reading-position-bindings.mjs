import { IndexTree } from "../../index/index-tree.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { logicalAddressLimitsFor } from "../../../src/shared/logical/logical-addresses.mjs";
import { logicalNodeAddress } from "../../../src/shared/logical/logical-document.mjs";

/** Compare the existing sequence products, stopping at equal subtrees. A
 * shared subtree at the same row ordinal retains all its identities; only
 * its aggregate prefix may have moved. No descendant rows are reopened. */
async function sharedPositionRanges(before, after, read, retain, signal) {
  const prior = [{ reference: before, ordinal: 0, start: 0 }],
    current = [{ reference: after, ordinal: 0, start: 0 }];
  const expand = async (stack) => {
    const frame = stack.at(-1);
    if (frame.leaf) return false;
    const page = await read(frame.reference);
    if (!page.children) {
      frame.leaf = true;
      return false;
    }
    stack.pop();
    let ordinal = frame.ordinal,
      start = frame.start;
    const children = page.children.map((reference) => {
      const child = { reference, ordinal, start };
      ordinal += reference.count;
      start += reference.extent;
      return child;
    });
    stack.push(...children.reverse());
    return true;
  };
  while (prior.length && current.length) {
    signal?.throwIfAborted();
    const a = prior.at(-1),
      b = current.at(-1);
    if (a.ordinal === b.ordinal && a.reference.digest === b.reference.digest) {
      retain(a, b);
      prior.pop();
      current.pop();
    } else if (a.ordinal + a.reference.count <= b.ordinal) prior.pop();
    else if (b.ordinal + b.reference.count <= a.ordinal) current.pop();
    else if (a.reference.count >= b.reference.count) {
      if (!(await expand(prior)) && !(await expand(current))) prior.pop();
    } else if (!(await expand(current)) && !(await expand(prior))) current.pop();
  }
}

/** Reuse completed coordinates only under the same native position inputs.
 * Changed inputs use the current paged indexes, sharing their ancestor work
 * in the physical operation's existing disposable placement transaction. */
export async function bindReadingPositions({
  store,
  database,
  manifest,
  previous,
  priorManifest,
  get,
  signal,
}) {
  const positionAt = database.prepare("SELECT ordinal FROM scope_placements WHERE document=?"),
    putPosition = database.prepare("INSERT OR IGNORE INTO scope_placements VALUES(?,?)"),
    kinds = [
      ["flow", "flowPositions", "flow-node:"],
      ["shard", "shardPositions", "shard-node:"],
    ],
    carried = kinds.filter(
      ([, field]) =>
        priorManifest?.[field] && manifest[field] && keyOf(priorManifest[field]) === keyOf(manifest[field]),
    );
  database.exec(
    "CREATE TEMP TABLE reading_position_intervals(kind TEXT NOT NULL,start REAL NOT NULL,end REAL NOT NULL,delta REAL NOT NULL,PRIMARY KEY(kind,start,end)) WITHOUT ROWID",
  );
  const interval = database.prepare("INSERT OR IGNORE INTO reading_position_intervals VALUES(?,?,?,?)"),
    insideFlow = database.prepare(
      "SELECT end,delta FROM reading_position_intervals WHERE kind='flow' AND start<? ORDER BY start DESC LIMIT 1",
    ),
    insideShard = database.prepare(
      "SELECT end,delta FROM reading_position_intervals WHERE kind='shard' AND start<=? ORDER BY start DESC LIMIT 1",
    );
  if (previous?.placementValues)
    for (const [kind, field] of kinds) {
      if (carried.some(([name]) => name === kind) || !priorManifest?.[field]?.root || !manifest[field]?.root)
        continue;
      try {
        await sharedPositionRanges(
          priorManifest[field].root,
          manifest[field].root,
          (ref) => readStoredLogicalRange(store, ref, signal),
          (before, after) => {
            const start = kind === "flow" ? before.start : before.ordinal,
              end = start + (kind === "flow" ? before.reference.extent : before.reference.count),
              delta = (kind === "flow" ? after.start : after.ordinal) - start;
            if (end > start) interval.run(kind, start, end, delta);
          },
          signal,
        );
      } catch (error) {
        if (error.code !== "LOGICAL_RANGE_UNAVAILABLE") throw error;
        database.prepare("DELETE FROM reading_position_intervals WHERE kind=?").run(kind);
      }
    }
  if (previous?.placementValues)
    for await (const {
      value: [name, value],
    } of logicalRangeRows(previous.placementValues, (ref) => readStoredLogicalRange(store, ref, signal), {
      signal,
    }))
      if (carried.some(([, , prefix]) => name.startsWith(prefix))) putPosition.run(name, value);
      else {
        // A zero-extent row can share a boundary with a different subtree.
        // Its exact current anchor still resolves through the ordinary path.
        const known = name.startsWith("flow-node:")
          ? insideFlow.get(value)
          : name.startsWith("shard-node:")
            ? insideShard.get(value)
            : null;
        if (known && value < known.end) putPosition.run(name, value + known.delta);
      }

  database.exec(
    "CREATE TEMP TABLE reading_position_pages(kind TEXT NOT NULL,hash TEXT NOT NULL,value TEXT NOT NULL,ordinal INTEGER,start REAL,PRIMARY KEY(kind,hash)) WITHOUT ROWID",
  );
  const pageAt = database.prepare(
      "SELECT value,ordinal,start FROM reading_position_pages WHERE kind=? AND hash=?",
    ),
    putPage = database.prepare(
      "INSERT INTO reading_position_pages(kind,hash,value) VALUES(?,?,?) ON CONFLICT(kind,hash) DO UPDATE SET value=excluded.value " +
        "WHERE json_type(reading_position_pages.value,'$.reference') IS NULL AND json_type(excluded.value,'$.reference') IS NOT NULL",
    ),
    placePage = database.prepare(
      "UPDATE reading_position_pages SET ordinal=?,start=? WHERE kind=? AND hash=?",
    ),
    readers = new Map();
  for (const [kind, field, prefix] of kinds) {
    const reference = manifest[field];
    if (!reference?.anchors || !reference.pages) continue;
    const anchors = new IndexTree({ get }, logicalAddressLimitsFor(reference.anchors.root)),
      pages = new IndexTree({ get }, logicalAddressLimitsFor(reference.pages.root)),
      root = reference.root;
    putPage.run(kind, root.digest, JSON.stringify({ reference: root, parent: null }));
    placePage.run(0, 0, kind, root.digest);
    readers.set(prefix, async (names) => {
      signal?.throwIfAborted();
      const found = await anchors.getMany(
          reference.anchors.root,
          names.map((name) => digest(logicalNodeAddress("node", name.slice(prefix.length)))),
        ),
        leaves = new Map();
      for (const name of names) {
        const anchor = found.get(digest(logicalNodeAddress("node", name.slice(prefix.length))));
        if (!anchor) throw Error("Compiled reading position is unavailable");
        const [hash, slot] = anchor;
        let slots = leaves.get(hash);
        if (!slots) leaves.set(hash, (slots = new Map()));
        let keys = slots.get(slot);
        if (!keys) slots.set(slot, (keys = []));
        keys.push(name);
      }
      // Discover the current ancestor union once. The spool retains verified
      // facts across adjacent groups; no old coordinate crosses this branch.
      let frontier = new Set(leaves.keys());
      const visited = new Set();
      while (frontier.size) {
        const missing = [],
          next = new Set();
        for (const hash of frontier) {
          if (visited.has(hash)) continue;
          visited.add(hash);
          const cached = pageAt.get(kind, hash),
            value = cached && JSON.parse(cached.value);
          if (!cached || (leaves.has(hash) && !value.reference)) missing.push(hash);
          else if (cached.ordinal === null) next.add(value.parent);
        }
        for (let at = 0; at < missing.length; at += 256) {
          signal?.throwIfAborted();
          const batch = missing.slice(at, at + 256),
            values = await pages.getMany(reference.pages.root, batch.map(digest));
          for (const hash of batch) {
            const page = values.get(digest(hash));
            if (!page || page.reference.digest !== hash)
              throw Error("Logical reading position page unavailable");
            if (page.parent === null) throw Error("Logical reading placement differs from its document root");
            putPage.run(kind, hash, JSON.stringify(page));
            // Borrowed native ranges may carry their local ancestor facts in
            // this checked receipt instead of duplicating every intermediate
            // page in the outer position index. A demanded leaf still obtains
            // its own full reference before native row-prefix decoding.
            for (const [key, parent, beforeCount, beforeExtent] of page.parents ?? [])
              putPage.run(kind, key, JSON.stringify({ parent, beforeCount, beforeExtent }));
            next.add(page.parent);
          }
        }
        frontier = next;
      }
      const resolving = new Set(),
        placed = (hash) => {
          const row = pageAt.get(kind, hash);
          if (row.ordinal !== null) return row;
          if (resolving.has(hash)) throw Error("Logical reading placement ancestry forms a cycle");
          resolving.add(hash);
          const page = JSON.parse(row.value),
            parent = placed(page.parent),
            ordinal = parent.ordinal + page.beforeCount,
            start = parent.start + page.beforeExtent;
          placePage.run(ordinal, start, kind, hash);
          resolving.delete(hash);
          return { ordinal, start };
        };
      for (const [hash, slots] of leaves) {
        const location = placed(hash),
          reference = JSON.parse(pageAt.get(kind, hash).value).reference,
          page = await readStoredLogicalRange(store, reference, signal);
        if (!page.rows || [...slots.keys()].some((slot) => slot >= page.rows.length))
          throw Error("Logical reading anchor is outside its leaf");
        let start = location.start;
        for (const [slot, row] of page.rows.entries()) {
          for (const name of slots.get(slot) ?? [])
            putPosition.run(name, kind === "flow" ? start : location.ordinal + slot);
          start += row.extent;
        }
      }
    });
  }
  return async (keys) => {
    const missing = [...new Set(keys)].filter((name) => !positionAt.get(name));
    for (const [prefix, read] of readers) {
      const names = missing.filter((name) => name.startsWith(prefix));
      for (let at = 0; at < names.length; at += 256) await read(names.slice(at, at + 256));
    }
  };
}
