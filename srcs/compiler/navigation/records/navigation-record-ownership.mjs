/** Exact collection membership of direct record packs. The queue, adjacency and
 * arbitrary-width owner masks are compact typed work, not one object map per
 * collection. Only groups with changed members or child locations are rebuilt. */
import { setImmediate as yieldIO } from "node:timers/promises";
import { nativeIndexCodec } from "../../index/index-codec.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import {
  advanceNavigationRecords,
  navigationRecordLocations,
  navigationRecordCatalogTree,
} from "./navigation-record-plan.mjs";
import { composeOutputManifests } from "../../output/output-manifest.mjs";

const popcount = (value) => {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
};

// inspect() authenticates each node and checks its descriptor summary. Tiny
// inline values can then be parsed without one asynchronous call per member;
// noninline values retain IndexTree's exact size check and codec decoding.
async function storedCatalogValue(store, row) {
  const raw = await store.get(row.value);
  if (!raw || raw.length !== row.size) throw Error(`missing/corrupt index value: ${row.value}`);
  return JSON.parse(nativeIndexCodec.decode(raw));
}
async function restoredCatalogRows(store, root, signal) {
  const tree = navigationRecordCatalogTree(store),
    rows = new Map(),
    todo = root ? [root] : [];
  let count = 0;
  while (todo.length) {
    signal?.throwIfAborted();
    const node = await tree.inspect({ ...todo.pop(), layout: root.layout });
    if (node.kind === "branch") todo.push(...node.children.slice().reverse());
    else
      for (const row of node.rows) {
        rows.set(
          row.key,
          row.inline === undefined ? await storedCatalogValue(store, row) : JSON.parse(row.inline),
        );
        if (!(++count % 4096)) {
          await yieldIO();
          signal?.throwIfAborted();
        }
      }
  }
  return rows;
}

export async function prepareNavigationRecordOwners({
  meters,
  members,
  collectionRoots,
  previous,
  source,
  store,
  concurrency,
  signal,
  captureOwnership,
  recordWorkers,
}) {
  const owners = Object.keys(collectionRoots).sort(),
    words = Math.ceil(owners.length / 32),
    count = members.length;
  const ids = new Map(members.map((member, id) => [member.ref.hash, id]));
  const offsets = new Uint32Array(count + 1);
  for (let id = 0; id < count; id++) offsets[id + 1] = offsets[id] + members[id].edges.length;
  const edges = new Uint32Array(offsets[count]),
    masks = new Uint32Array(count * words);
  const queued = new Uint8Array(count),
    queue = new Uint32Array(count);
  let head = 0,
    tail = 0,
    waiting = 0;
  const enqueue = (id) => {
    if (queued[id]) return;
    queued[id] = 1;
    queue[tail] = id;
    tail = (tail + 1) % count;
    waiting++;
  };
  for (let id = 0; id < count; id++) {
    if (!(id % 512)) signal?.throwIfAborted();
    for (let at = 0; at < members[id].edges.length; at++) {
      const ref = members[id].edges[at],
        child = ids.get(ref.hash),
        known = members[child]?.ref;
      if (!known || known.data !== ref.data || known.bytes !== ref.bytes)
        throw Error("Navigation ownership DAG is not closed");
      edges[offsets[id] + at] = child;
    }
  }
  for (const [owner, name] of owners.entries())
    for (const ref of collectionRoots[name]) {
      const id = ids.get(ref.hash),
        known = members[id]?.ref;
      if (!known || known.data !== ref.data || known.bytes !== ref.bytes)
        throw Error("Missing/conflicting navigation owner root");
      masks[id * words + (owner >>> 5)] |= 1 << (owner & 31);
      enqueue(id);
    }
  let visits = 0;
  while (waiting) {
    if (!(visits++ % 512)) signal?.throwIfAborted();
    const id = queue[head];
    head = (head + 1) % count;
    waiting--;
    queued[id] = 0;
    for (let at = offsets[id]; at < offsets[id + 1]; at++) {
      const child = edges[at];
      let changed = false;
      for (let word = 0; word < words; word++) {
        const before = masks[child * words + word],
          after = (before | masks[id * words + word]) >>> 0;
        if (after !== before) {
          masks[child * words + word] = after;
          changed = true;
        }
      }
      if (changed) enqueue(child);
    }
  }
  const groups = new Map(),
    memberGroups = new Array(count);
  for (let id = 0; id < count; id++) {
    if (!(id % 512)) signal?.throwIfAborted();
    const mask = masks.subarray(id * words, (id + 1) * words),
      maskKey = mask.join(",");
    let group = groups.get(maskKey);
    if (!group) {
      const selected = owners.filter((_, owner) => mask[owner >>> 5] & (1 << (owner & 31)));
      if (!selected.length) throw Error("Unowned navigation inventory member");
      group = {
        key: keyOf("navigation-record-owners/1", selected),
        owners: selected,
        width: mask.reduce((sum, word) => sum + popcount(word), 0),
        members: [],
        dependencies: new Set(),
        externalHashes: new Set(),
      };
      groups.set(maskKey, group);
    }
    group.members.push(members[id]);
    memberGroups[id] = group;
  }
  for (let id = 0; id < count; id++) {
    if (!(id % 512)) signal?.throwIfAborted();
    const group = memberGroups[id];
    for (let at = offsets[id]; at < offsets[id + 1]; at++) {
      const child = memberGroups[edges[at]];
      if (child !== group) {
        group.dependencies.add(child.key);
        group.externalHashes.add(members[edges[at]].ref.hash);
      }
    }
  }
  // A child's owners contain every parent's owner. Distinct child groups have
  // strictly more owners, and are fully sealed before a parent group starts.
  const ordered = [...groups.values()].sort((a, b) => b.width - a.width || a.key.localeCompare(b.key));
  // Restore only existing packed catalog metadata. Never reread an unchanged
  // semantic payload merely because its owner's membership/lineage changed.
  const previousRowsByGroup = new Map(),
    previousLocations = new Map(),
    currentRows = new Map();
  if (previous?.version === 2) {
    try {
      for (const [key, group] of Object.entries(previous.groups)) {
        signal?.throwIfAborted();
        const rows = await restoredCatalogRows(store, group.checkpoint.catalog, signal);
        meters?.loaded.add(rows.size);
        previousRowsByGroup.set(key, rows);
        for (const [hash, row] of rows) {
          if (previousLocations.has(hash)) throw Error("Conflicting retained navigation group membership");
          previousLocations.set(hash, row);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (!/^missing\/corrupt index (?:tree node|value): [a-f0-9]{64}$/u.test(error.message)) throw error;
      // The old catalogs accelerate packing. Current ownership is already
      // known from the authenticated inventory and can be packed from scratch.
      previous = undefined;
      previousRowsByGroup.clear();
      previousLocations.clear();
    }
  }
  const checkpoints = {},
    roots = {},
    work = {
      catalogRowsRestored: previousLocations.size,
      groupsReconciled: 0,
      groups: ordered.length,
      groupsReused: 0,
      groupsRebuilt: 0,
      sourceObjects: 0,
      sourceBytes: 0,
      recordBytes: 0,
      packsProduced: 0,
      livePacks: 0,
      ownershipQueueVisits: visits,
      ownershipTypedBytes:
        offsets.byteLength + edges.byteLength + masks.byteLength + queued.byteLength + queue.byteLength,
    };
  for (const group of ordered) {
    signal?.throwIfAborted();
    group.members.sort((a, b) => a.ref.hash.localeCompare(b.ref.hash));
    const membership = keyOf(
      "navigation-record-owner-members/1",
      group.members.map((member) => member.ref.hash),
    );
    const dependencies = [...group.dependencies].sort().map((key) => [key, checkpoints[key].lineage]);
    const lineage = keyOf("navigation-record-owner-lineage/1", group.key, membership, dependencies);
    const before = previous?.version === 2 ? previous.groups[group.key] : undefined;
    const selectedRoots = group.owners
      .flatMap((owner) => collectionRoots[owner])
      .filter((ref) => memberGroups[ids.get(ref.hash)] === group);
    let checkpoint, locations;
    const previousRows = previousRowsByGroup.get(group.key);
    if (before?.lineage === lineage) {
      checkpoint = before.checkpoint;
      work.groupsReused++;
      for (const [hash, row] of previousRows) currentRows.set(hash, row);
    } else {
      const reconcile =
        previous?.version === 2
          ? {
              previousRows: previousRows ?? new Map(),
              previousLocations,
            }
          : undefined;
      const removed = reconcile
        ? [...reconcile.previousRows.keys()].filter((hash) => memberGroups[ids.get(hash)] !== group)
        : [];
      const packed = await advanceNavigationRecords({
        meters,
        source,
        store,
        members: group.members,
        concurrency,
        signal,
        recordWorkers,
        ...(reconcile ? { previous: before?.checkpoint, reconcile, removed } : {}),
        locationRefs: reconcile ? undefined : selectedRoots,
        external: async (hashes) => {
          const requests = new Map(),
            current = new Map();
          for (const hash of hashes) {
            if (!group.externalHashes.has(hash)) continue;
            const id = ids.get(hash),
              child = memberGroups[id];
            if (!child || child === group) continue;
            if (reconcile) {
              const row = currentRows.get(hash);
              if (!row) throw Error("Missing current navigation child location");
              current.set(hash, row);
              continue;
            }
            if (!requests.has(child.key)) requests.set(child.key, []);
            requests.get(child.key).push(members[id].ref);
          }
          const rows = current;
          for (const [key, refs] of requests) {
            const locations = await navigationRecordLocations({
              store,
              checkpoint: checkpoints[key].checkpoint,
              refs,
            });
            for (const ref of refs) rows.set(ref.hash, { ref, location: locations.get(ref.hash) });
          }
          return rows;
        },
      });
      checkpoint = packed.checkpoint;
      // These positions come from this completed producer, after every pack
      // has sealed and the catalog committed. Do not reread its own catalog.
      if (reconcile) {
        for (const member of group.members)
          currentRows.set(member.ref.hash, {
            ref: member.ref,
            location: packed.locations.get(member.ref.hash),
          });
        locations = new Map(selectedRoots.map((ref) => [ref.hash, packed.locations.get(ref.hash)]));
        work.groupsReconciled++;
      } else locations = packed.locations;
      work.groupsRebuilt++;
      for (const key of ["sourceObjects", "sourceBytes", "recordBytes", "packsProduced"])
        work[key] += packed.work[key];
    }
    checkpoints[group.key] = { owners: group.owners, membership, lineage, dependencies, checkpoint };
    // Retained groups still authenticate their requested catalog identities.
    locations ??= await navigationRecordLocations({ store, checkpoint, refs: selectedRoots });
    for (const [hash, location] of locations) roots[hash] = location;
  }
  const outputs = composeOutputManifests(
    ...Object.values(checkpoints).map((group) => Object.freeze(group.checkpoint.outputs)),
  );
  work.livePacks = Object.keys(outputs).length;
  // The remaining bootstrap never reads a source/pack location. Join idle
  // record isolates and return their allowance before writing metadata.
  if (!previous && recordWorkers) await recordWorkers.close();
  const captured = await captureOwnership?.({ members, owners, ids, offsets, edges, masks, words });
  if (captured) Object.assign(work, captured.work);
  return {
    checkpoint: {
      version: 2,
      groups: checkpoints,
      outputs,
      ...(captured ? { ownership: captured.checkpoint } : {}),
    },
    roots,
    work,
  };
}

export function navigationRecordOwnerOutputs(checkpoint, owner) {
  return composeOutputManifests(
    ...Object.values(checkpoint.groups)
      .filter((group) => group.owners.includes(owner))
      .map((group) => group.checkpoint.outputs),
  );
}
