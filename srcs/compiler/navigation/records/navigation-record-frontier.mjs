/** Command-owned updates of exact semantic ownership and direct-record links.
 * Unchanged nodes are read only when a real owner/physical frontier reaches
 * them. The private tree is disposable; old checkpoints bootstrap once. */
import { setImmediate as yieldIO } from "node:timers/promises";
import { IndexTree } from "../../index/index-tree.mjs";
import { prepareIndexValue } from "../../../src/shared/search/index-tree.mjs";
import { nativeIndexCodec } from "../../index/index-codec.mjs";
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { validateRef } from "../navigation-protocol.mjs";
import { navigationInventoryTree } from "../recovery/navigation-resource-inventory.mjs";
import {
  NavigationIndexOperation,
  NavigationIndexReadSession,
  NavigationIndexTree,
} from "./navigation-index-read-session.mjs";
import { prepareNavigationRecordOwners } from "./navigation-record-ownership.mjs";
import {
  navigationRecordCatalogTree,
  navigationRecordImplementation,
  navigationRecordCatalogCodec as catalogCodec,
} from "./navigation-record-plan.mjs";
import { composeOutputManifests } from "../../output/output-manifest.mjs";
import { consumeBoundedIO } from "../../execution/resources/bounded-io.mjs";
import {
  encodeNavigationRecord,
  unwrapNavigationRecordSource,
  wrapNavigationRecordPack,
} from "./navigation-record-native-codec.mjs";
import {
  NAVIGATION_RECORD_TARGET_BYTES,
  NAVIGATION_RECORD_MAX_PACK_BYTES,
  navigationRecordLocation,
} from "../../../src/shared/navigation/navigation-record-codec.mjs";

const implementation = "navigation-record-owner-frontier/1";
const metadataBatchSize = 2048;
export const NAVIGATION_OWNERSHIP_BOOTSTRAP_BATCH_BYTES = 4 * 2 ** 20;
const ownershipBootstrapBatchRows = 8192;
const equalRef = (a, b) => a.hash === b.hash && a.data === b.data && a.bytes === b.bytes;
const sameLocation = (a, b) =>
  !!a && !!b && a.pack === b.pack && a.hash === b.hash && a.offset === b.offset && a.bytes === b.bytes;
const file = (hash) => "symbol-records/" + hash + ".js";
const groupKey = (owners) => keyOf("navigation-record-owners/1", owners);
const metadataCodec = {
  ...nativeIndexCodec,
  canonical: (value) => JSON.stringify({ counts: value.counts, parents: value.parents, rank: value.rank }),
};
const token = (inventory) => inventory?.tree?.ref ?? null;
const rootsToken = (roots) => keyOf("navigation-record-owner-root-contributions/1", roots);
const validState = (value, inventory, roots) =>
  value?.version === 1 &&
  value.implementation === implementation &&
  value.inventory === token(inventory) &&
  value.roots === rootsToken(roots) &&
  Array.isArray(value.registry) &&
  value.registry.every((name) => typeof name === "string") &&
  new Set(value.registry).size === value.registry.length;
// A private brand, not a public error code that source/pack IO can imitate.
// The saved metrics contain only numbers, never an owned graph or CAS value.
const unavailableOwnership = new WeakMap();
function ownershipUnavailable(cause, work) {
  if (unavailableOwnership.has(cause)) return cause;
  const error = new Error("Unavailable disposable navigation ownership metadata", { cause });
  unavailableOwnership.set(error, work);
  return error;
}
class OwnershipIndexOperation extends NavigationIndexOperation {
  constructor(tree) {
    super(tree, tree.session);
    this.signal = tree.signal;
    this.work = tree.work;
  }
  async #read(operation) {
    this.signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      this.signal?.throwIfAborted();
      throw ownershipUnavailable(error, this.work);
    }
  }
  // load/readValue perform only CAS reads and decoding, including reads made
  // while apply rewrites/collapses an old path. put/apply errors stay unbranded.
  load(descriptor) {
    return this.#read(() => super.load(descriptor));
  }
  readValue(row) {
    return this.#read(() => super.readValue(row));
  }
}
class OwnershipIndexTree extends NavigationIndexTree {
  constructor(store, signal, work, options) {
    super(store, { inlineBytes: 4096 }, options);
    this.signal = signal;
    this.work = work;
  }
  createOperation() {
    return new OwnershipIndexOperation(this);
  }
}

// One bucket per pending height; every dirty node enters its bucket once.
// A whole-owner migration must not rescan D remaining nodes at each of H
// heights (quadratic for a long semantic chain).
function heightFrontier() {
  const heap = [],
    buckets = new Map();
  return {
    get size() {
      return buckets.size;
    },
    add(hash, rank) {
      let bucket = buckets.get(rank);
      if (bucket) {
        bucket.add(hash);
        return;
      }
      buckets.set(rank, new Set([hash]));
      let at = heap.length;
      heap.push(rank);
      while (at) {
        const parent = (at - 1) >>> 1;
        if (heap[parent] <= rank) break;
        heap[at] = heap[parent];
        at = parent;
      }
      heap[at] = rank;
    },
    take() {
      const rank = heap[0],
        last = heap.pop();
      if (heap.length) {
        let at = 0;
        while (at * 2 + 1 < heap.length) {
          let child = at * 2 + 1;
          if (child + 1 < heap.length && heap[child + 1] < heap[child]) child++;
          if (heap[child] >= last) break;
          heap[at] = heap[child];
          at = child;
        }
        heap[at] = last;
      }
      const hashes = [...buckets.get(rank)].sort();
      buckets.delete(rank);
      return { rank, hashes };
    },
  };
}

/** The cold owner planner already has exact typed adjacency and masks. Build
 * only missing persistent facts from those accepted arrays; no catalog read. */
export async function bootstrapNavigationOwnership(
  { store, inventory, collectionRoots, concurrency = 1, signal, meters },
  input,
) {
  const began = performance.now(),
    { members, owners, ids, offsets, edges, masks, words } = input,
    count = members.length;
  const counts = new Uint32Array(count * owners.length),
    parentOffsets = new Uint32Array(count + 1);
  for (let at = 0; at < edges.length; at++) parentOffsets[edges[at] + 1]++;
  for (let id = 0; id < count; id++) parentOffsets[id + 1] += parentOffsets[id];
  const parentEdges = new Uint32Array(edges.length),
    positions = parentOffsets.slice(0, count);
  for (let parent = 0; parent < count; parent++)
    for (let at = offsets[parent]; at < offsets[parent + 1]; at++)
      parentEdges[positions[edges[at]]++] = parent;
  for (let owner = 0; owner < owners.length; owner++)
    for (const ref of new Map(collectionRoots[owners[owner]].map((ref) => [ref.hash, ref])).values()) {
      const id = ids.get(ref.hash);
      if (id === undefined || !equalRef(members[id].ref, ref)) throw Error("Missing navigation owner root");
      counts[id * owners.length + owner]++;
    }
  for (let parent = 0; parent < count; parent++) {
    if (!(parent % 4096)) {
      signal?.throwIfAborted();
      await yieldIO();
    }
    for (let owner = 0; owner < owners.length; owner++)
      if (masks[parent * words + (owner >>> 5)] & (1 << (owner & 31)))
        for (let at = offsets[parent]; at < offsets[parent + 1]; at++)
          counts[edges[at] * owners.length + owner]++;
  }
  const ranks = new Uint32Array(count),
    waiting = new Uint32Array(count),
    queue = new Uint32Array(count);
  let tail = 0;
  for (let id = 0; id < count; id++) {
    waiting[id] = offsets[id + 1] - offsets[id];
    if (!waiting[id]) queue[tail++] = id;
  }
  for (let head = 0; head < tail; head++) {
    const child = queue[head];
    for (let at = parentOffsets[child]; at < parentOffsets[child + 1]; at++) {
      const parent = parentEdges[at];
      ranks[parent] = Math.max(ranks[parent], ranks[child] + 1);
      if (!--waiting[parent]) queue[tail++] = parent;
    }
  }
  if (tail !== count) throw Error("Cyclic navigation ownership DAG");
  const tree = new IndexTree(store, { inlineBytes: 4096 }, { concurrency: Math.min(concurrency, 8) });
  let root = null,
    edits = [],
    encodedBytes = 0,
    batchBytes = 0;
  const captureCodec = {
    ...metadataCodec,
    byteLength: (raw) => {
      const bytes = Buffer.byteLength(raw);
      encodedBytes += bytes;
      batchBytes += bytes;
      return bytes;
    },
  };
  // Contiguous batches avoid retaining the complete metadata and let the tree
  // write independent child pages together. Batches commit in hash order.
  const flush = async () => {
    if (!edits.length) return;
    root = (await tree.apply(root, edits)).root;
    meters?.saved.add(edits.length);
    edits = [];
    batchBytes = 0;
    signal?.throwIfAborted();
  };
  for (let id = 0; id < count; id++) {
    const sparse = [];
    for (let owner = 0; owner < owners.length; owner++)
      if (counts[id * owners.length + owner]) sparse.push([owner, counts[id * owners.length + owner]]);
    if (!sparse.length) throw Error("Unowned navigation member during bootstrap");
    const parents = [];
    for (let at = parentOffsets[id]; at < parentOffsets[id + 1]; at++)
      parents.push(members[parentEdges[at]].ref.hash);
    parents.sort();
    const row = { counts: sparse, parents, rank: ranks[id] };
    edits.push([members[id].ref.hash, prepareIndexValue(row, captureCodec)]);
    if (
      edits.length === ownershipBootstrapBatchRows ||
      batchBytes >= NAVIGATION_OWNERSHIP_BOOTSTRAP_BATCH_BYTES
    )
      await flush();
  }
  await flush();
  return {
    checkpoint: {
      version: 1,
      implementation,
      inventory: token(inventory),
      roots: rootsToken(collectionRoots),
      registry: [...owners],
      tree: root,
    },
    work: {
      ownershipBootstrapMs: performance.now() - began,
      ownershipNodesRead: 0,
      ownershipNodesWritten: count,
      ownershipMetadataBytes: encodedBytes,
      ownershipBootstrapTypedBytes:
        counts.byteLength +
        parentOffsets.byteLength +
        parentEdges.byteLength +
        positions.byteLength +
        ranks.byteLength +
        waiting.byteLength +
        queue.byteLength,
    },
  };
}

async function fullNavigationOwnership({
  meters,
  delta,
  previous,
  collectionRoots,
  members,
  restoreMembers,
  source,
  store,
  concurrency = 32,
  signal,
  recordWorkers,
}) {
  signal?.throwIfAborted();
  members ??= await restoreMembers?.();
  if (!members) throw Error("Navigation ownership bootstrap requires complete native members");
  signal?.throwIfAborted();
  members.sort((a, b) => a.ref.hash.localeCompare(b.ref.hash));
  return prepareNavigationRecordOwners({
    meters,
    members,
    collectionRoots,
    previous,
    source,
    store,
    concurrency,
    signal,
    recordWorkers,
    captureOwnership: (input) =>
      bootstrapNavigationOwnership(
        { store, inventory: delta.inventory, collectionRoots, concurrency, signal, meters },
        input,
      ),
  });
}
export async function prepareNavigationRecordFrontier(options) {
  const { delta, previousInventory, previous, previousCollectionRoots, signal } = options;
  if (!validState(previous?.ownership, previousInventory, previousCollectionRoots) || !delta.work.reused)
    return fullNavigationOwnership(options);
  try {
    return await advanceNavigationRecordFrontier(options);
  } catch (error) {
    signal?.throwIfAborted();
    if (!unavailableOwnership.has(error) || !options.restoreMembers) throw error;
    // The failed incremental producer has drained its admitted IO. Rebuild once
    // from the current native inventory and accepted old group catalogs; never
    // re-enter this catch or treat the old metadata header as new content proof.
    const result = await fullNavigationOwnership({ ...options, members: undefined });
    result.work.ownershipMetadataRecoveries = 1;
    const discarded = unavailableOwnership.get(error);
    for (const name of ["sourceObjects", "sourceBytes", "recordBytes", "packsProduced"]) {
      result.work[name] += discarded?.[name] ?? 0;
      result.work["ownershipRecoveryDiscarded" + name[0].toUpperCase() + name.slice(1)] =
        discarded?.[name] ?? 0;
    }
    return result;
  }
}
async function advanceNavigationRecordFrontier({
  meters,
  delta,
  previous,
  collectionRoots,
  previousCollectionRoots,
  source,
  store,
  concurrency = 32,
  signal,
  readSession = new NavigationIndexReadSession(store),
}) {
  if (!delta.changes) throw Error("Navigation owner frontier requires native inventory changes");
  const started = performance.now(),
    old = previous.ownership,
    registry = [...old.registry];
  for (const name of Object.keys(collectionRoots).sort()) if (!registry.includes(name)) registry.push(name);
  const ownerIds = new Map(registry.map((name, id) => [name, id])),
    nodes = new Map(),
    before = new Map(),
    rows = new Map();
  const added = new Set(delta.added.map((ref) => ref.hash)),
    removed = new Set(delta.removed),
    inventory = navigationInventoryTree(store, { concurrency, readSession }),
    catalogs = navigationRecordCatalogTree(store, { concurrency, readSession });
  const work = {
    ownershipBootstrapMs: 0,
    ownershipNodesRead: 0,
    ownershipNodesWritten: 0,
    ownershipMetadataBytes: 0,
    ownershipTypedBytes: 0,
    ownershipQueueVisits: 0,
    ownershipPhysicalVisits: 0,
    ownershipPhysicalMetadataBatches: 0,
    catalogRowsRestored: 0,
    groupsReconciled: 0,
    groups: 0,
    groupsReused: 0,
    groupsRebuilt: 0,
    sourceObjects: 0,
    sourceBytes: 0,
    recordBytes: 0,
    packsProduced: 0,
    livePacks: 0,
  };
  const meta = new OwnershipIndexTree(store, signal, work, { concurrency, readSession });
  const invalidMetadata = (message) => ownershipUnavailable(Error(message), work);
  const check = () => signal?.throwIfAborted();
  for (const [hash, change] of delta.changes)
    if (change.after ?? change.before) rows.set(hash, change.after ?? change.before);
  const loadNodes = async (hashes) => {
    const missing = [...new Set(hashes)].filter((hash) => !nodes.has(hash));
    if (!missing.length) return;
    check();
    const loaded = await meta.getMany(old.tree, missing);
    check();
    work.ownershipNodesRead += missing.length;
    meters?.loaded.add(missing.length);
    for (const hash of missing) {
      const row = loaded.get(hash);
      if (!row && !added.has(hash))
        throw invalidMetadata("Missing retained navigation owner metadata: " + hash);
      if (
        row &&
        (!Array.isArray(row.counts) ||
          !row.counts.length ||
          !Array.isArray(row.parents) ||
          !Number.isSafeInteger(row.rank) ||
          row.rank < 0)
      )
        throw invalidMetadata("Invalid navigation owner metadata");
      let prior = -1;
      for (const pair of row?.counts ?? []) {
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          !Number.isSafeInteger(pair[0]) ||
          pair[0] <= prior ||
          pair[0] >= old.registry.length ||
          !Number.isSafeInteger(pair[1]) ||
          pair[1] < 1
        )
          throw invalidMetadata("Invalid navigation owner contribution");
        prior = pair[0];
      }
      let priorParent = "";
      for (const parent of row?.parents ?? []) {
        if (typeof parent !== "string" || !/^[0-9a-f]{64}$/.test(parent) || parent <= priorParent)
          throw invalidMetadata("Invalid navigation owner parent");
        priorParent = parent;
      }
      before.set(hash, row);
      nodes.set(
        hash,
        row
          ? { counts: new Map(row.counts), parents: new Set(row.parents), rank: row.rank }
          : { counts: new Map(), parents: new Set(), rank: undefined },
      );
    }
  };
  const loadRows = async (hashes) => {
    const missing = [...new Set(hashes)].filter((hash) => !rows.has(hash));
    if (!missing.length) return;
    check();
    const values = await inventory.getMany(delta.inventory.tree, missing);
    check();
    for (const hash of missing) {
      const value = values.get(hash);
      if (!value || value.ref.hash !== hash) throw Error("Missing live navigation inventory member: " + hash);
      validateRef(value.ref);
      rows.set(hash, value);
    }
  };
  // Reverse edges depend on union-live immutable nodes, not owner masks.
  const structural = [...added, ...removed];
  await loadNodes(structural);
  await loadRows([...added]);
  const children = [
    ...new Set(structural.flatMap((hash) => (rows.get(hash)?.edges ?? []).map((ref) => ref.hash))),
  ];
  await loadNodes(children);
  for (const hash of added) for (const ref of rows.get(hash).edges) nodes.get(ref.hash).parents.add(hash);
  for (const hash of removed) {
    const row = rows.get(hash);
    if (!row) throw Error("Missing retired native navigation row");
    for (const ref of row.edges) nodes.get(ref.hash).parents.delete(hash);
  }
  const propagate = async (seeds) => {
    let pending = seeds;
    while (pending.length) {
      check();
      const hashes = pending.map((event) => event[0]);
      await loadNodes(hashes);
      await loadRows(hashes.filter((hash) => !removed.has(hash)));
      const next = [];
      for (const [hash, owner, increment] of pending) {
        work.ownershipQueueVisits++;
        const node = nodes.get(hash),
          count = node.counts.get(owner) ?? 0,
          after = count + increment;
        if (!Number.isSafeInteger(after) || after < 0)
          throw Error("Navigation owner contribution underflow/overflow");
        if (after) node.counts.set(owner, after);
        else node.counts.delete(owner);
        if (Boolean(count) !== Boolean(after)) {
          const row = rows.get(hash);
          if (!row) throw Error("Missing native ownership edge frontier");
          for (const ref of row.edges) next.push([ref.hash, owner, after ? 1 : -1]);
        }
      }
      pending = next;
      await yieldIO();
    }
  };
  const rootMap = (refs) => new Map((refs ?? []).map((ref) => [ref.hash, ref]));
  const additions = [],
    deletions = [];
  for (const name of new Set([
    ...Object.keys(previousCollectionRoots ?? {}),
    ...Object.keys(collectionRoots),
  ])) {
    const a = rootMap(
        Object.hasOwn(previousCollectionRoots ?? {}, name) ? previousCollectionRoots[name] : [],
      ),
      b = rootMap(Object.hasOwn(collectionRoots, name) ? collectionRoots[name] : []),
      owner = ownerIds.get(name);
    if (owner === undefined) throw Error("Missing stable navigation owner identity");
    for (const [hash, ref] of b) {
      const prior = a.get(hash);
      if (prior && !equalRef(prior, ref)) throw Error("Conflicting navigation owner root");
      if (!prior) additions.push([hash, owner, 1]);
    }
    for (const hash of a.keys()) if (!b.has(hash)) deletions.push([hash, owner, -1]);
  }
  await propagate(additions);
  await propagate(deletions);
  // Height is immutable with semantic hash/edges. Only new union members need
  // a topological calculation; old nodes retain their authenticated height.
  await loadNodes([...added]);
  await loadNodes([...new Set([...added].flatMap((hash) => rows.get(hash).edges.map((ref) => ref.hash)))]);
  const waiting = new Map(),
    parents = new Map(),
    ready = [];
  for (const hash of added) {
    let n = 0;
    for (const ref of rows.get(hash).edges)
      if (added.has(ref.hash)) {
        n++;
        const list = parents.get(ref.hash) ?? [];
        list.push(hash);
        parents.set(ref.hash, list);
      }
    waiting.set(hash, n);
    if (!n) ready.push(hash);
  }
  for (let at = 0; at < ready.length; at++) {
    const hash = ready[at],
      node = nodes.get(hash);
    node.rank = 0;
    for (const ref of rows.get(hash).edges) {
      const rank = nodes.get(ref.hash).rank;
      if (!Number.isSafeInteger(rank) || rank < 0) throw Error("Missing navigation child height");
      node.rank = Math.max(node.rank, rank + 1);
    }
    for (const parent of parents.get(hash) ?? []) {
      const n = waiting.get(parent) - 1;
      waiting.set(parent, n);
      if (!n) ready.push(parent);
    }
  }
  if (ready.length !== added.size) throw Error("Cyclic new navigation ownership frontier");
  // The retained registry is a prefix of the current registry. Numeric owner
  // sets can share their canonical group name and digest across every record.
  const ownerGroups = new Map();
  const ownerGroup = (ids) => {
    ids.sort((a, b) => a - b);
    const signature = ids.join(",");
    let group = ownerGroups.get(signature);
    if (!group) {
      const names = ids.map((id) => registry[id]).sort();
      group = { names, key: groupKey(names) };
      ownerGroups.set(signature, group);
    }
    return group;
  };
  const currentGroup = (node) => ownerGroup([...node.counts.keys()]);
  const previousGroup = (hash) => ownerGroup((before.get(hash)?.counts ?? []).map(([id]) => id));
  for (const [hash, node] of nodes) {
    if (removed.has(hash)) {
      if (node.counts.size || node.parents.size)
        throw Error("Retired navigation member retains live ownership");
    } else if (!node.counts.size) throw Error("Live navigation member lost all owners");
  }
  const groupEdits = new Map(),
    groupCounts = new Map(),
    groups = { ...previous.groups },
    previousLocations = new Map(),
    locations = new Map();
  const ensureGroup = ({ names, key }) => {
    if (!groups[key])
      groups[key] = {
        owners: names,
        checkpoint: {
          version: 1,
          implementation: navigationRecordImplementation(),
          catalog: null,
          packCounts: {},
          outputs: {},
        },
      };
    if (!groupCounts.has(key)) groupCounts.set(key, { ...groups[key].checkpoint.packCounts });
    if (!groupEdits.has(key)) groupEdits.set(key, []);
    return key;
  };
  const alterCount = (key, pack, amount) => {
    const counts = groupCounts.get(key),
      next = (counts[pack] ?? 0) + amount;
    if (!Number.isSafeInteger(next) || next < 0) throw Error("Navigation pack ownership count underflow");
    if (next) counts[pack] = next;
    else delete counts[pack];
  };
  const loadLocations = async (hashes) => {
    await loadNodes(hashes);
    const requests = new Map();
    for (const hash of new Set(hashes))
      if (!previousLocations.has(hash)) {
        const { names, key } = previousGroup(hash);
        if (!names.length) {
          previousLocations.set(hash, undefined);
          continue;
        }
        const group = previous.groups[key];
        if (!group) throw Error("Missing retained navigation owner group");
        const list = requests.get(key) ?? [];
        list.push(hash);
        requests.set(key, list);
      }
    for (const [key, keys] of requests) {
      const values = await catalogs.getMany(previous.groups[key].checkpoint.catalog, keys);
      check();
      work.catalogRowsRestored += keys.length;
      for (const hash of keys) {
        const value = values.get(hash);
        if (!value || validateRef(value.ref).hash !== hash)
          throw Error("Missing retained navigation record location");
        value.location = navigationRecordLocation(value.location);
        previousLocations.set(hash, value);
      }
    }
  };
  const pending = heightFrontier();
  for (const [hash, node] of nodes) {
    if (removed.has(hash)) continue;
    if (!before.get(hash) || previousGroup(hash) !== currentGroup(node)) pending.add(hash, node.rank);
  }
  await loadLocations([...removed]);
  for (const hash of removed) {
    const value = previousLocations.get(hash);
    if (!value) throw Error("Missing retired navigation physical record");
    const key = ensureGroup(previousGroup(hash));
    groupEdits.get(key).push([hash]);
    alterCount(key, value.location.pack, -1);
  }
  const writeLimit = 8 * NAVIGATION_RECORD_MAX_PACK_BYTES,
    writes = new Set();
  let pendingBytes = 0,
    failure,
    sourceFailure;
  const checkWrites = () => {
    if (failure) throw failure;
    check();
  };
  const room = async (bytes) => {
    checkWrites();
    while (writes.size >= concurrency || pendingBytes + bytes > writeLimit) {
      if (!writes.size) throw Error("Navigation record write exceeds charged window");
      await Promise.race(writes);
      checkWrites();
    }
  };
  const put = (payload) => {
    const hash = digest(payload),
      bytes = 3 * payload.length;
    pendingBytes += bytes;
    const job = Promise.resolve()
      .then(async () => {
        checkWrites();
        if ((await store.put(payload)) !== hash) throw Error("Navigation record pack CAS mismatch");
        checkWrites();
      })
      .then(
        () => {
          pendingBytes -= bytes;
          writes.delete(job);
        },
        (error) => {
          failure ??= error;
          pendingBytes -= bytes;
          writes.delete(job);
        },
      );
    writes.add(job);
    work.packsProduced++;
    return hash;
  };
  const publish = async (drafts) => {
    work.ownershipPhysicalMetadataBatches++;
    await loadLocations(drafts.map((draft) => draft.hash));
    const parentHashes = [...new Set(drafts.flatMap((draft) => [...nodes.get(draft.hash).parents]))];
    await loadNodes(parentHashes);
    for (const draft of drafts) {
      const prior = previousLocations.get(draft.hash),
        newKey = ensureGroup(currentGroup(nodes.get(draft.hash)));
      if (prior) {
        const oldKey = ensureGroup(previousGroup(draft.hash));
        alterCount(oldKey, prior.location.pack, -1);
        if (oldKey !== newKey) groupEdits.get(oldKey).push([draft.hash]);
      }
      alterCount(newKey, draft.location.pack, 1);
      groupEdits.get(newKey).push([draft.hash, { ref: rows.get(draft.hash).ref, location: draft.location }]);
      locations.set(draft.hash, draft.location);
      if (!sameLocation(prior?.location, draft.location))
        for (const parent of nodes.get(draft.hash).parents) {
          if (removed.has(parent)) continue;
          const rank = nodes.get(parent).rank;
          if (rank <= draft.rank) throw Error("Invalid retained navigation dependency height");
          pending.add(parent, rank);
        }
    }
  };
  let producerFailed = false,
    producerError;
  try {
    while (pending.size) {
      checkWrites();
      const { rank, hashes: wave } = pending.take();
      await loadNodes(wave);
      await loadRows(wave);
      const childHashes = [...new Set(wave.flatMap((hash) => rows.get(hash).edges.map((ref) => ref.hash)))];
      await loadLocations(childHashes);
      const buckets = new Map();
      for (const hash of wave) {
        const { key } = currentGroup(nodes.get(hash)),
          list = buckets.get(key) ?? [];
        list.push(hash);
        buckets.set(key, list);
      }
      for (const [, hashes] of [...buckets].sort(([a], [b]) => a.localeCompare(b))) {
        let parts = [],
          drafts = [],
          sealed = [],
          size = 0;
        // Records in one wave only point to lower ranks. Batch catalog and
        // reverse-edge reads across packs without changing pack boundaries or
        // delaying any location needed by the next wave.
        const publishSealed = async () => {
          if (!sealed.length) return;
          await publish(sealed);
          sealed = [];
        };
        const flush = async () => {
          if (!size) return;
          const wire = 16 + 4 * Math.ceil(size / 3);
          await room(Math.max(2 * size + 3 * wire, 3 * wire + NAVIGATION_RECORD_MAX_PACK_BYTES));
          const payload = wrapNavigationRecordPack(Buffer.concat(parts, size)),
            pack = put(payload),
            completed = drafts;
          meters?.records.add(completed.length);
          for (const draft of completed) {
            draft.location.pack = pack;
            sealed.push(draft);
          }
          parts = [];
          drafts = [];
          size = 0;
          if (sealed.length >= metadataBatchSize) await publishSealed();
        };
        await consumeBoundedIO(
          hashes,
          concurrency,
          async (hash) => {
            try {
              checkWrites();
              const authenticated = typeof source.getAuthenticated === "function",
                payload = await (authenticated ? source.getAuthenticated(hash) : source.get(hash));
              checkWrites();
              if (!payload || (!authenticated && digest(payload) !== hash))
                throw Error("Missing/corrupt navigation record source");
              return { gzip: unwrapNavigationRecordSource(payload), bytes: payload.length };
            } catch (error) {
              sourceFailure ??= error;
              throw error;
            }
          },
          async (value, index) => {
            checkWrites();
            const hash = hashes[index],
              row = rows.get(hash),
              links = row.edges.map((ref) => {
                const location = locations.get(ref.hash) ?? previousLocations.get(ref.hash)?.location;
                if (!location) throw Error("Missing finalized navigation child location");
                return location;
              });
            const raw = encodeNavigationRecord(value.gzip, links);
            if (size && size + Math.ceil(raw.length / 3) * 3 > NAVIGATION_RECORD_TARGET_BYTES) await flush();
            const location = { pack: null, hash: digest(raw), offset: size, bytes: raw.length };
            drafts.push({ hash, rank, location });
            parts.push(raw);
            const padding = (3 - (raw.length % 3)) % 3;
            if (padding) parts.push(Buffer.alloc(padding));
            size += raw.length + padding;
            work.sourceObjects++;
            work.sourceBytes += value.bytes;
            work.recordBytes += raw.length;
            work.ownershipPhysicalVisits++;
          },
          { signal },
        );
        await flush();
        await publishSealed();
      }
    }
    await Promise.all(writes);
    checkWrites();
  } catch (error) {
    producerFailed = true;
    producerError = error;
  } finally {
    await Promise.all(writes);
  }
  // A concurrent real IO failure must not be hidden by a recoverable metadata
  // miss that happened first in the ordered consumer.
  if (failure) throw failure;
  if (sourceFailure) throw sourceFailure;
  if (producerFailed) throw producerError;
  for (const [key, edits] of groupEdits) {
    check();
    const oldGroup = groups[key],
      counts = groupCounts.get(key);
    if (!Object.keys(counts).length) {
      delete groups[key];
      continue;
    }
    for (const edit of edits) if (edit.length === 2) edit[1] = prepareIndexValue(edit[1], catalogCodec);
    const catalog = (await catalogs.apply(oldGroup.checkpoint.catalog, edits)).root;
    const outputs = Object.fromEntries(
      Object.keys(counts)
        .sort()
        .map((pack) => [file(pack), pack]),
    );
    groups[key] = {
      owners: oldGroup.owners,
      membership: null,
      lineage: null,
      dependencies: [],
      checkpoint: { ...oldGroup.checkpoint, catalog, packCounts: counts, outputs },
    };
    work.groupsRebuilt++;
    work.groupsReconciled++;
  }
  const metaEdits = [];
  for (const [hash, node] of nodes) {
    if (removed.has(hash)) {
      metaEdits.push([hash]);
      continue;
    }
    const value = {
      counts: [...node.counts].sort(([a], [b]) => a - b),
      parents: [...node.parents].sort(),
      rank: node.rank,
    };
    if (canonical(value) !== canonical(before.get(hash))) {
      work.ownershipMetadataBytes += Buffer.byteLength(metadataCodec.canonical(value));
      metaEdits.push([hash, prepareIndexValue(value, metadataCodec)]);
    }
  }
  check();
  const tree = (await meta.apply(old.tree, metaEdits)).root;
  check();
  work.ownershipNodesWritten = metaEdits.length;
  meters?.saved.add(metaEdits.length);
  const selected = [
    ...new Map(
      Object.values(collectionRoots)
        .flat()
        .map((ref) => [ref.hash, ref]),
    ).values(),
  ];
  await loadLocations(selected.map((ref) => ref.hash));
  const roots = {};
  for (const ref of selected) {
    const location = locations.get(ref.hash) ?? previousLocations.get(ref.hash)?.location;
    if (!location) throw Error("Missing current navigation root");
    roots[ref.hash] = location;
  }
  // A v2 full-bootstrap fallback must compare actual child locations. Its
  // old whole-group semantic lineage is not a proof of this physical delta.
  for (const [key, group] of Object.entries(groups))
    if (group.lineage !== null || group.membership !== null)
      groups[key] = { ...group, membership: null, lineage: null, dependencies: [] };
  const outputs = composeOutputManifests(
    ...Object.values(groups).map((group) => Object.freeze(group.checkpoint.outputs)),
  );
  work.groups = Object.keys(groups).length;
  work.groupsReused = work.groups - work.groupsRebuilt;
  work.livePacks = Object.keys(outputs).length;
  work.ownershipFrontierMs = performance.now() - started;
  return {
    checkpoint: {
      version: 2,
      groups,
      outputs,
      ownership: {
        version: 1,
        implementation,
        inventory: token(delta.inventory),
        roots: rootsToken(collectionRoots),
        registry,
        tree,
      },
    },
    roots,
    work,
  };
}

export const hasNavigationOwnerFrontier = (checkpoint, inventory, roots) =>
  validState(checkpoint?.ownership, inventory, roots);
