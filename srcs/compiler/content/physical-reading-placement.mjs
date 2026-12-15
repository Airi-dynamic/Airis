import { gunzipSync } from "node:zlib";
import { IndexTree } from "../index/index-tree.mjs";
import { canonical, digest } from "../storage/content-identity.mjs";
import { unwrapPayload } from "../../scripts/page/payload-script.mjs";
import { logicalRangeRefValid } from "../../src/shared/logical/logical-range.mjs";
import {
  logicalAddressLimitsFor,
  logicalAddressValueValid,
} from "../../src/shared/logical/logical-addresses.mjs";
import { ResidentCacheBudget } from "../storage/cache/resident-cache-budget.mjs";
import { compilerResources } from "../execution/execution-access.mjs";

/** Physical delivery records the placement already certified by the completed
 * page index. Local content and its stable author identity remain unchanged. */
export function physicalReadingPlacement(store, manifest, signal, field = "content") {
  const range = manifest?.[field],
    positions = manifest?.[field === "flow" ? "flowPositions" : "shardPositions"];
  if (manifest?.version !== 2 || positions?.version !== 1 || !range?.count) return null;
  if (canonical(positions.root) !== canonical(range))
    throw Error("Reading placement belongs to a different content root");
  const pages = new Map(),
    budget = new ResidentCacheBudget(Math.floor(compilerResources().memoryBytes / 32));
  const tree = new IndexTree(
    {
      get: async (hash) => {
        signal?.throwIfAborted();
        const cached = pages.get(hash);
        if (cached) {
          cached.lease.touch();
          return cached.raw;
        }
        const bytes = await store.get(hash);
        if (!bytes) throw Error("Completed reading placement is unavailable");
        const raw = gunzipSync(unwrapPayload(bytes));
        // The physical operation shares only a bounded directory working set,
        // never all page positions or all decoded local contributions.
        const lease = budget.claim(raw.length + 256, () => pages.delete(hash));
        if (lease) pages.set(hash, { raw, lease });
        return raw;
      },
    },
    logicalAddressLimitsFor(positions.pages.root),
  );
  const many = async (contents) => {
    const result = new Map(),
      pending = new Map();
    for (const content of contents)
      if (logicalRangeRefValid(content) && content.count)
        pending.set(content.digest, { content, cursor: content.digest, ordinal: 0, seen: new Set() });
    while (pending.size) {
      signal?.throwIfAborted();
      const values = await tree.getMany(positions.pages.root, [
        ...new Set([...pending.values()].map(({ cursor }) => digest(cursor))),
      ]);
      for (const [key, state] of pending) {
        const { content, cursor, seen } = state;
        if (seen.has(cursor)) throw Error("Reading placement ancestry contains a cycle");
        seen.add(cursor);
        const page = values.get(digest(cursor));
        if (!logicalAddressValueValid("range-page", page) || page.reference.digest !== cursor)
          throw Error("Completed reading placement is unavailable");
        if (cursor === content.digest && canonical(page.reference) !== canonical(content))
          throw Error("Reading placement has a different local content range");
        state.ordinal += page.beforeCount;
        if (page.parent === null) {
          if (
            canonical(page.reference) !== canonical(range) ||
            page.beforeCount !== 0 ||
            page.beforeExtent !== 0 ||
            !Number.isSafeInteger(state.ordinal) ||
            state.ordinal < 0 ||
            state.ordinal + content.count > range.count
          )
            throw Error("Reading placement is outside the current content root");
          result.set(key, { content, ordinal: state.ordinal });
          pending.delete(key);
        } else state.cursor = page.parent;
      }
    }
    return result;
  };
  const place = async (content) => (await many([content])).get(content?.digest);
  place.many = many;
  return place;
}
