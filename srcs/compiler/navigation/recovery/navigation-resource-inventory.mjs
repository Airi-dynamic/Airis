/** Retained membership at the document assembly boundary. Counts represent
 * distinct parent edges (plus selected roots), not paths through the DAG.
 * Adding new roots before retiring old roots preserves shared subtrees.
 * This proves membership, not continued availability of mutable CAS bytes;
 * ordinary output authentication and scrub remain responsible for those. */
import { fileURLToPath } from "node:url";
import { IndexTree } from "../../index/index-tree.mjs";
import { buildColdIndexTree } from "../../index/cold-index-tree.mjs";
import { prepareIndexValue } from "../../../src/shared/search/index-tree.mjs";
import { nativeIndexCodec } from "../../index/index-codec.mjs";
import { canonical } from "../../storage/content-identity.mjs";
import { validateRef } from "../navigation-protocol.mjs";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { NavigationIndexTree } from "../records/navigation-index-read-session.mjs";

const equal = (a, b) => a.hash === b.hash && a.data === b.data && a.bytes === b.bytes;
// A normal membership record contains one ref and a few edges. Keep these
// together in bounded tree pages, not one extra CAS file per resource.
export const navigationInventoryTree = (store, options) =>
  new (options?.readSession ? NavigationIndexTree : IndexTree)(store, { inlineBytes: 4096 }, options);
const retainedFailure = (message) => Object.assign(Error(message), { code: "NAV_INVENTORY_INVALID" });
// These names are the exact recursive canonical order of a newly constructed
// inventory row and unique()'s private three-primitive reference projections.
const inventoryValueFields = ["edges", "incoming", "ref", "bytes", "data", "hash"];
const projectedRef = (ref) =>
  typeof ref.hash === "string" && typeof ref.data === "string" && typeof ref.bytes === "number";
const inventoryValueCodec = {
  ...nativeIndexCodec,
  canonical: (value) =>
    projectedRef(value.ref) && value.edges.every(projectedRef)
      ? JSON.stringify(value, inventoryValueFields)
      : canonical(value),
};
function unique(refs) {
  const result = new Map();
  for (const ref of refs) {
    validateRef(ref);
    const previous = result.get(ref.hash);
    if (previous && !equal(previous, ref)) throw Error("conflicting inventory resource identity");
    result.set(ref.hash, { hash: ref.hash, data: ref.data, bytes: ref.bytes });
  }
  return [...result.values()].sort((a, b) => a.hash.localeCompare(b.hash));
}
export async function navigationInventoryVerifier(additionalModules = []) {
  const closure = await semanticModuleClosure(
    [
      "srcs/compiler/navigation/recovery/navigation-resource-inventory.mjs",
      "srcs/compiler/navigation/records/navigation-codec.mjs",
      ...additionalModules,
    ],
    { root: fileURLToPath(new URL("../../../../", import.meta.url)) },
  );
  return closure.identity;
}
export async function advanceNavigationInventory({
  graph,
  store,
  roots,
  baseline,
  verifier,
  concurrency = 4,
  signal,
  captureMembers = false,
  captureChanges = false,
  onEdgesComplete,
  readSession,
}) {
  if (typeof verifier !== "string" || !verifier) throw Error("inventory verifier is required");
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error("invalid inventory concurrency");
  roots = unique(roots);
  signal?.throwIfAborted();
  const prior = baseline?.version === 1 && baseline.verifier === verifier ? baseline : null;
  if (
    prior &&
    (!Array.isArray(prior.roots) ||
      canonical(unique(prior.roots)) !== canonical(prior.roots) ||
      (!prior.tree && prior.roots.length))
  )
    throw retainedFailure("invalid retained navigation inventory");
  const tree = navigationInventoryTree(store, { concurrency, readSession: prior ? readSession : undefined }),
    cached = new Map(),
    original = new Map(),
    changed = new Set();
  const work = { reused: Boolean(prior), sourceObjectsRead: 0, retainedEntriesRead: 0, changedEntries: 0 };
  let sourceEdgesRead = 0,
    maxIncoming = 0;
  const load = async (refs) => {
    const missing = [...new Set(refs.map((ref) => ref.hash))].filter((hash) => !cached.has(hash));
    let rows;
    try {
      rows = await tree.getMany(prior?.tree ?? null, missing);
    } catch (error) {
      if (error.code && error.code !== "ENOENT") throw error;
      throw retainedFailure("unavailable retained inventory: " + error.message);
    }
    work.retainedEntriesRead += missing.length;
    for (const hash of missing) {
      const row = rows.get(hash);
      if (row) {
        try {
          validateRef(row.ref);
        } catch (error) {
          throw retainedFailure("invalid retained inventory ref: " + error.message);
        }
        if (
          row.ref.hash !== hash ||
          !Number.isSafeInteger(row.incoming) ||
          row.incoming < 1 ||
          !Array.isArray(row.edges) ||
          canonical(unique(row.edges)) !== canonical(row.edges)
        )
          throw retainedFailure("invalid retained inventory member");
      }
      original.set(hash, row);
      cached.set(hash, row ? structuredClone(row) : null);
    }
    for (const ref of refs) {
      const row = cached.get(ref.hash);
      if (row && !equal(row.ref, ref)) throw Error("conflicting inventory resource identity");
    }
  };
  const beforeRoots = new Map((prior?.roots ?? []).map((ref) => [ref.hash, ref])),
    afterRoots = new Map(roots.map((ref) => [ref.hash, ref]));
  const sourceBatch = graph.closureBatchSize?.(concurrency) ?? concurrency;
  for (const ref of roots)
    if (beforeRoots.has(ref.hash) && !equal(beforeRoots.get(ref.hash), ref))
      throw Error("conflicting inventory root identity");
  let pending = roots.filter((ref) => !beforeRoots.has(ref.hash));
  while (pending.length) {
    signal?.throwIfAborted();
    const next = [],
      fresh = [];
    // A cold inventory has no persistent members. The loop below checks every
    // repeated ref against its in-capture row; a lookup on a null tree only
    // sorts the whole frontier and allocates empty slots for the same keys.
    if (prior) await load(pending);
    for (const ref of pending) {
      let row = cached.get(ref.hash);
      if (prior) changed.add(ref.hash);
      if (row && !equal(row.ref, ref)) throw Error("conflicting inventory resource identity");
      if (!row) {
        row = { ref, incoming: 0, edges: [] };
        cached.set(ref.hash, row);
        fresh.push(ref);
      }
      row.incoming++;
      if (!Number.isSafeInteger(row.incoming)) throw Error("inventory reference count overflow");
      maxIncoming = Math.max(maxIncoming, row.incoming);
    }
    for (let at = 0; at < fresh.length; at += sourceBatch) {
      signal?.throwIfAborted();
      const batch = fresh.slice(at, at + sourceBatch),
        edges = await graph.readEdgesBatch(batch, concurrency);
      if (edges.length !== batch.length) throw Error("incomplete navigation edge batch");
      work.sourceObjectsRead += batch.length;
      for (let i = 0; i < batch.length; i++) {
        const children = unique(edges[i]),
          row = cached.get(batch[i].hash);
        row.edges = children;
        sourceEdgesRead += children.length;
        next.push(...children);
      }
    }
    pending = next;
  }
  pending = (prior?.roots ?? []).filter((ref) => !afterRoots.has(ref.hash));
  while (pending.length) {
    signal?.throwIfAborted();
    await load(pending);
    const next = [];
    for (const ref of pending) {
      const row = cached.get(ref.hash);
      if (!row || row.incoming < 1) throw retainedFailure("missing retained inventory edge");
      changed.add(ref.hash);
      row.incoming--;
      if (row.incoming === 0) {
        next.push(...row.edges);
        cached.set(ref.hash, null);
      }
    }
    pending = next;
  }
  // No closure kernel or retained-edge validation remains. The caller may
  // retire edge readers before the coordinator persists the membership tree.
  const closedInventory = !prior
    ? {
        members: work.sourceObjectsRead,
        edges: sourceEdgesRead,
        maxPayloadBytes: graph.maxPayloadBytes ?? 0,
        maxIncoming,
      }
    : undefined;
  signal?.throwIfAborted();
  await onEdgesComplete?.(closedInventory);
  signal?.throwIfAborted();
  if (!prior) {
    // The traversal has already collected exactly one row per hash, in
    // discovery order. Build the tree without the edit-coalescing maps.
    const updated = await buildColdIndexTree(tree, cached, inventoryValueCodec);
    signal?.throwIfAborted();
    work.changedEntries = cached.size;
    return {
      inventory: { version: 1, verifier, roots, tree: updated.root },
      added: Array.from(cached.values(), ({ ref }) => ref),
      removed: [],
      work,
      ...(captureMembers
        ? { members: Array.from(cached.values(), ({ ref, edges }) => ({ ref, edges })) }
        : {}),
      closedInventory,
    };
  }
  const edits = [],
    added = [],
    removed = [];
  for (const hash of changed) {
    const before = original.get(hash),
      after = cached.get(hash);
    // Attach before detach, so a retained member keeps its ref and edges.
    // Only its incoming count can have changed.
    if (!before && after) {
      added.push(after.ref);
      edits.push([hash, prepareIndexValue(after, inventoryValueCodec)]);
    } else if (before && !after) {
      removed.push(hash);
      edits.push([hash]);
    } else if (before && after && before.incoming !== after.incoming) edits.push([hash, after]);
  }
  signal?.throwIfAborted();
  const updated = await tree.apply(prior.tree, edits);
  signal?.throwIfAborted();
  work.changedEntries = edits.length;
  return {
    inventory: { version: 1, verifier, roots, tree: updated.root },
    added,
    removed,
    work,
    ...(captureChanges
      ? {
          changes: new Map(
            [...changed].map((hash) => [hash, { before: original.get(hash), after: cached.get(hash) }]),
          ),
        }
      : {}),
  };
}
