/** Stable names address bounded leaves. Prefixes belong to the current range
 * ancestry, so inserting before an unchanged subtree does not relocate every
 * name inside it. The ordinary range and index codecs own all stored bytes. */
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { LogicalAddressWriter } from "../composition/logical-addresses.mjs";
import { readStoredLogicalRange } from "./logical-range-store.mjs";
import { IndexTree } from "../../index/index-tree.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import {
  logicalAddressFile,
  logicalAddressLimitsFor,
} from "../../../src/shared/logical/logical-addresses.mjs";

export async function storeRangePositions({ store, root, anchors, signal, catalog, opaque = [] }) {
  const directory = await mkdtemp(path.join(store.root, "logical-range-positions-"));
  let database;
  const emit = (_bytes, hash) => {
    catalog.include(hash);
    return logicalAddressFile(hash);
  };
  const names = new LogicalAddressWriter({ store, signal, emit, kind: "range-anchor" }),
    pages = new LogicalAddressWriter({ store, signal, emit, kind: "range-page" });
  try {
    database = new DatabaseSync(path.join(directory, "positions.sqlite"));
    database.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; " +
        "CREATE TABLE anchors(identity TEXT PRIMARY KEY,ordinal INTEGER NOT NULL) WITHOUT ROWID; " +
        "CREATE INDEX anchor_order ON anchors(ordinal); BEGIN",
    );
    const insert = database.prepare("INSERT OR IGNORE INTO anchors VALUES(?,?)"),
      inside = database.prepare(
        "SELECT identity,ordinal FROM anchors WHERE ordinal>=? AND ordinal<? ORDER BY ordinal,identity",
      );
    for await (const [key, ordinal] of anchors) {
      signal?.throwIfAborted();
      insert.run(key, ordinal);
    }
    const borrowed = new Set(opaque.map((reference) => reference.digest));
    const leafAt = async (reference, ordinal) => {
      let page = await readStoredLogicalRange(store, reference, signal);
      while (page.children) {
        let selected;
        for (const child of page.children) {
          if (ordinal < child.count) {
            selected = child;
            break;
          }
          ordinal -= child.count;
        }
        if (!selected) throw Error("Logical range anchor is outside its subtree");
        reference = selected;
        page = await readStoredLogicalRange(store, reference, signal);
      }
      return [reference.digest, ordinal];
    };
    const visit = async (reference, parent, slot, beforeCount, beforeExtent, ordinal, parents = []) => {
      signal?.throwIfAborted();
      await pages.append(reference.digest, {
        reference,
        parent,
        slot,
        beforeCount,
        beforeExtent,
        ...(parents.length ? { parents } : {}),
      });
      if (borrowed.has(reference.digest)) {
        // Only structural ancestors can introduce names here. The completed
        // subtree already owns every descendant's anchors and page paths.
        for (const row of inside.iterate(ordinal, ordinal + reference.count))
          await names.append(row.identity, await leafAt(reference, row.ordinal - ordinal));
        return;
      }
      const page = await readStoredLogicalRange(store, reference, signal);
      if (page.source) throw Error("Published reading coordinates cannot use a visibility mask");
      if (page.children) {
        let count = 0,
          extent = 0;
        for (const [index, child] of page.children.entries()) {
          // A closed component keeps its complete local path. Composition
          // borrows those roots: copying its whole changing ancestry into
          // every descendant would invalidate unrelated completed pages.
          await visit(
            child,
            reference.digest,
            index,
            count,
            extent,
            ordinal + count,
            parent === null
              ? []
              : [[reference.digest, parent, beforeCount, beforeExtent], ...(borrowed.size ? [] : parents)],
          );
          count += child.count;
          extent += child.extent;
        }
      } else {
        for (const row of inside.iterate(ordinal, ordinal + reference.count))
          await names.append(row.identity, [reference.digest, row.ordinal - ordinal]);
      }
    };
    await visit(root, null, 0, 0, 0, 0);
    return { version: 1, root, anchors: await names.finish(), pages: await pages.finish() };
  } finally {
    try {
      await Promise.all([names.dispose(), pages.dispose()]);
    } finally {
      database?.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export function rangePositionReader(store, reference, signal) {
  const readIndex = (index) =>
    index &&
    new IndexTree(
      {
        get: async (hash) => {
          signal?.throwIfAborted();
          const bytes = await store.get(hash);
          if (!bytes) throw Error("Logical range placement unavailable");
          return gunzipSync(unwrapPayload(bytes));
        },
      },
      logicalAddressLimitsFor(index.root),
    );
  const anchors = readIndex(reference.anchors),
    pages = readIndex(reference.pages),
    get = async (tree, index, key) => (await tree.getMany(index.root, [digest(key)])).get(digest(key));
  return async (key) => {
    const anchor = anchors && (await get(anchors, reference.anchors, key));
    if (!anchor) return null;
    let [address, slot] = anchor,
      count = 0,
      extent = 0;
    const first = await get(pages, reference.pages, address);
    const leaf = await readStoredLogicalRange(store, first.reference, signal);
    if (!leaf.rows || slot >= leaf.rows.length) throw Error("Logical range anchor is outside its leaf");
    count += slot;
    for (let index = 0; index < slot; index++) extent += leaf.rows[index].extent;
    let page = first;
    for (;;) {
      signal?.throwIfAborted();
      count += page.beforeCount;
      extent += page.beforeExtent;
      if (page.parent === null) {
        if (page.reference.digest !== reference.root.digest) throw Error("Logical range ancestry differs");
        return { ordinal: count, start: extent };
      }
      address = page.parent;
      page = await get(pages, reference.pages, address);
    }
  };
}
