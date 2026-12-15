import { gunzipSync } from "node:zlib";
import { IndexTree } from "../../index/index-tree.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { logicalAddressLimitsFor } from "../../../src/shared/logical/logical-addresses.mjs";

/** Reading consumes the existing position receipts, independently of their
 * producer. Keep only the current ancestor frontier; internal parent hints
 * stop at a borrowed product's root, whose current placement stays authoritative. */
export function readingPositionReader(store, reference, signal) {
  const index = (value) =>
      value &&
      new IndexTree(
        {
          get: async (hash) => {
            signal?.throwIfAborted();
            const bytes = await store.get(hash);
            if (!bytes) throw Error("Logical reading placement unavailable");
            return gunzipSync(unwrapPayload(bytes));
          },
        },
        logicalAddressLimitsFor(value.root),
      ),
    anchors = index(reference.anchors),
    pages = index(reference.pages),
    get = async (tree, root, key) => (await tree.getMany(root, [digest(key)])).get(digest(key));
  let frontier = new Map();
  const pagePosition = async (address) => {
    const path = [],
      parents = new Map(),
      seen = new Set(),
      next = new Map();
    let cursor = address,
      placed;
    for (;;) {
      signal?.throwIfAborted();
      placed = frontier.get(cursor);
      if (placed) {
        next.set(cursor, placed);
        break;
      }
      if (seen.has(cursor)) throw Error("Logical reading placement ancestry forms a cycle");
      seen.add(cursor);
      let page = parents.get(cursor);
      if (!page) {
        page = await get(pages, reference.pages.root, cursor);
        if (!page || page.reference.digest !== cursor)
          throw Error("Logical reading position page unavailable");
        for (const [key, parent, beforeCount, beforeExtent] of page.parents ?? [])
          if (!parents.has(key)) parents.set(key, { parent, beforeCount, beforeExtent });
      }
      path.push({ digest: cursor, page });
      if (page.parent === null) {
        if (cursor !== reference.root.digest || page.beforeCount !== 0 || page.beforeExtent !== 0)
          throw Error("Logical reading placement differs from its document root");
        placed = { reference: reference.root, ordinal: 0, start: 0 };
        break;
      }
      cursor = page.parent;
    }
    for (let at = path.length - 1; at >= 0; at--) {
      const { digest, page } = path[at];
      placed = {
        reference: "reference" in page ? page.reference : placed.reference,
        ordinal: placed.ordinal + page.beforeCount,
        start: placed.start + page.beforeExtent,
      };
      if ("reference" in page) next.set(digest, placed);
    }
    if (frontier.has(reference.root.digest))
      next.set(reference.root.digest, frontier.get(reference.root.digest));
    frontier = next;
    return placed;
  };
  return async (key) => {
    const anchor = anchors && (await get(anchors, reference.anchors.root, key));
    if (!anchor) return null;
    const [address, slot] = anchor,
      placed = await pagePosition(address),
      leaf = await readStoredLogicalRange(store, placed.reference, signal);
    if (!leaf.rows || slot >= leaf.rows.length) throw Error("Logical reading anchor is outside its leaf");
    let start = placed.start;
    for (let at = 0; at < slot; at++) start += leaf.rows[at].extent;
    return { ordinal: placed.ordinal + slot, start };
  };
}
