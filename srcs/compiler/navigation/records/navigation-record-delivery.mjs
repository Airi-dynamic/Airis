/** One direct-record registry per build, preserving render/publication overlap. */
import { canonical } from "../../storage/content-identity.mjs";
import { ioConcurrency } from "../../../scripts/config/hardware.mjs";
import { CompilerSession } from "../../storage/storage-access.mjs";
import { restoreCheckpointFiles } from "./navigation-checkpoint-verification.mjs";
import {
  advanceNavigationInventory,
  navigationInventoryTree,
  navigationInventoryVerifier,
} from "../recovery/navigation-resource-inventory.mjs";
import { navigationRecordImplementation } from "./navigation-record-plan.mjs";
import { NavigationIndexReadSession } from "./navigation-index-read-session.mjs";
import { composeOutputManifests } from "../../output/output-manifest.mjs";
import { navigationRecordOwnerOutputs } from "./navigation-record-ownership.mjs";
import {
  prepareNavigationRecordFrontier,
  hasNavigationOwnerFrontier,
} from "./navigation-record-frontier.mjs";
import { NAVIGATION_RECORD_PROTOCOL } from "../../../src/shared/navigation/navigation-record-codec.mjs";
import { NavigationRecordWorkers } from "./navigation-record-workers.mjs";
import { finishWithCleanup } from "../../execution/diagnostics.mjs";
import { withTask } from "../../../platform/task-progress.mjs";
export const navigationRootsOf = (collection) => [
  ...[
    ...Object.values(collection.symbols?.projects ?? {}),
    ...Object.values(collection.symbols?.repositories ?? {}),
    ...Object.values(collection.symbols?.documentProjects ?? {}).flatMap((projects) =>
      Object.values(projects),
    ),
  ].map((project) => project.ref),
  ...(collection.symbols?.comments ?? []).map((row) => row.comments).filter(Boolean),
];
const ordered = (refs) =>
  [...new Map(refs.map((ref) => [ref.hash, ref])).values()].sort((a, b) => a.hash.localeCompare(b.hash));
// Cold inventory rows are already authenticated. Recreate the same ordered,
// interned ownership input as the persistent-tree reader, without CAS IO.
function capturedMembers(members, signal) {
  const refs = new Map();
  const intern = (ref) => {
    const old = refs.get(ref.hash);
    if (old) {
      if (old.data !== ref.data || old.bytes !== ref.bytes) throw Error("Conflicting inventory edge");
      return old;
    }
    refs.set(ref.hash, ref);
    return ref;
  };
  members.sort((a, b) => a.ref.hash.localeCompare(b.ref.hash));
  for (let at = 0; at < members.length; at++) {
    if (!(at % 512)) signal?.throwIfAborted();
    const member = members[at];
    member.ref = intern(member.ref);
    member.edges = member.edges.map(intern);
  }
  return members;
}
// Read exact membership when semantic roots change. Intern repeated child refs;
// the owner planner uses compact typed masks rather than per-collection maps.
async function completeMembers(store, root, signal) {
  const tree = navigationInventoryTree(store),
    refs = new Map(),
    rows = [],
    todo = root ? [root] : [];
  const intern = (ref) => {
    const old = refs.get(ref.hash);
    if (old) {
      if (old.data !== ref.data || old.bytes !== ref.bytes) throw Error("Conflicting inventory edge");
      return old;
    }
    refs.set(ref.hash, ref);
    return ref;
  };
  while (todo.length) {
    signal?.throwIfAborted();
    const descriptor = todo.pop(),
      node = await tree.inspect({ ...descriptor, layout: root.layout });
    if (node.kind === "branch") todo.push(...node.children.slice().reverse());
    else
      for (const row of node.rows) {
        const value = JSON.parse(row.inline ?? (await store.get(row.value)).toString("utf8"));
        rows.push({ ref: intern(value.ref), edges: value.edges.map(intern) });
      }
  }
  return rows;
}
export function createNavigationRecordDelivery({
  collections,
  previous,
  removed = [],
  store,
  graph,
  counters,
  proofs,
  signal,
  onInventoryComplete,
  checkpointExecution,
  recordExecution,
  indexReadCacheBytes,
  sharedCheckpoint = false,
}) {
  let preparation;
  const ensure = () => (preparation ??= prepare());
  async function prepare() {
    const implementation = navigationRecordImplementation();
    const collectionRoots = Object.fromEntries(
      Object.entries(previous?.collections ?? {}).map(([id, c]) => [
        id,
        c.symbolDelivery?.indexes ?? c.symbolOutputScope?.inventory?.roots ?? [],
      ]),
    );
    for (const id of removed) delete collectionRoots[id];
    for (const collection of collections)
      collectionRoots[collection.id] = ordered(navigationRootsOf(collection));
    const roots = ordered(Object.values(collectionRoots).flat()),
      old = previous?.navigationDelivery;
    const prior =
      old?.version === 2 && old.format === NAVIGATION_RECORD_PROTOCOL && old.implementation === implementation
        ? old
        : null;
    if (prior && canonical(prior.collectionRoots) === canonical(collectionRoots)) return prior;
    const verifier = await navigationInventoryVerifier();
    const compute = () => assemble(collectionRoots, roots, old, prior, verifier, implementation);
    // Retained frontiers preserve their own pack lineage. Only a fresh output
    // may adopt a complete checkpoint for this exact set of owners and roots.
    if (old || !sharedCheckpoint || !roots.length) return compute();
    const producer = await navigationInventoryVerifier([
      "srcs/compiler/navigation/records/navigation-record-delivery.mjs",
      "srcs/compiler/navigation/records/navigation-closure-worker.mjs",
      "srcs/compiler/navigation/records/navigation-record-worker.mjs",
    ]);
    const session = new CompilerSession(store.root);
    const result = await session.node(
      "cold-navigation-record-delivery",
      1,
      { collectionRoots },
      [verifier, producer, implementation],
      // Retain producer order: root and pack maps contribute to the existing
      // output receipt's byte identity as well as its ownership semantics.
      async () => JSON.stringify(await compute()),
      {
        signal,
        verify: (encoded) => typeof encoded === "string",
        restore: async (encoded) => {
          let delivery;
          try {
            delivery = JSON.parse(encoded);
          } catch {
            return false;
          }
          if (
            delivery?.format !== NAVIGATION_RECORD_PROTOCOL ||
            delivery.implementation !== implementation ||
            delivery.inventory?.verifier !== verifier ||
            delivery.checkpoint?.version !== 2 ||
            !delivery.checkpoint.groups ||
            !delivery.checkpoint.ownership ||
            canonical(delivery.collectionRoots) !== canonical(collectionRoots)
          )
            return false;
          // A new output has no committed receipt to supply missing private
          // tree pages or public packs. Authenticate both before adoption.
          const groups = Object.values(delivery.checkpoint.groups);
          const trees = [
            delivery.inventory.tree,
            delivery.checkpoint.ownership.tree,
            ...groups.map((group) => group.checkpoint.catalog),
          ];
          const packs = [...new Set(groups.flatMap((group) => Object.values(group.checkpoint.outputs)))];
          const started = performance.now();
          const restored = await restoreCheckpointFiles(
            store,
            { trees, packs },
            {
              concurrency: ioConcurrency(),
              signal,
              execution: checkpointExecution?.(),
            },
          );
          counters.symbolRecordCheckpointVerifyMs = performance.now() - started;
          if (restored.workers) counters.symbolRecordCheckpointWorkers = restored.workers;
          if (!restored.valid) return false;
          await onInventoryComplete?.();
          counters.symbolRecordCheckpointsReused = 1;
          counters.symbolRecordPacksVerified = packs.length;
          return true;
        },
      },
    );
    return JSON.parse(result.value);
  }
  async function assemble(collectionRoots, roots, old, prior, verifier, implementation) {
    const started = performance.now(),
      inventoryStarted = started;
    const readSession =
      old?.inventory?.verifier === verifier
        ? new NavigationIndexReadSession(store, indexReadCacheBytes)
        : undefined;
    let delta;
    let inventoryCompletion;
    const completeInventory = (closedInventory) =>
      (inventoryCompletion ??= Promise.resolve().then(() =>
        onInventoryComplete?.(
          closedInventory && {
            ...closedInventory,
            ownerCount: Object.keys(collectionRoots).length,
            concurrency: ioConcurrency(),
          },
        ),
      ));
    // Reuse an accepted proto2 inventory during one-time record migration.
    // Transport incompatibility does not require semantic re-collection.
    // Keep readers open throughout a retained attempt: its original failure
    // may require a cold retry. Only a cold attempt retires them before apply.
    try {
      delta = await advanceNavigationInventory({
        graph,
        store,
        roots,
        baseline: old?.inventory,
        verifier,
        concurrency: ioConcurrency(),
        signal,
        captureMembers: true,
        captureChanges: true,
        readSession,
        onEdgesComplete: old?.inventory ? undefined : completeInventory,
      });
    } catch (error) {
      if (error.code !== "NAV_INVENTORY_INVALID" || !old?.inventory) throw error;
      delta = await advanceNavigationInventory({
        graph,
        store,
        roots,
        baseline: null,
        verifier,
        concurrency: ioConcurrency(),
        signal,
        captureMembers: true,
        captureChanges: true,
        onEdgesComplete: completeInventory,
      });
    }
    const inventoryMs = performance.now() - inventoryStarted;
    // All authenticated edge kernels, including a retained-inventory retry,
    // have settled. The remaining record producer reads graph.store directly.
    await completeInventory(delta.closedInventory);
    const membersStarted = performance.now();
    const members = delta.members
      ? capturedMembers(delta.members, signal)
      : hasNavigationOwnerFrontier(prior?.checkpoint, old?.inventory, prior?.collectionRoots) &&
          delta.work.reused
        ? undefined
        : await completeMembers(store, delta.inventory.tree, signal);
    const membersMs = performance.now() - membersStarted,
      packStarted = performance.now();
    let packed, recordWorkers, primaryFailure;
    try {
      const source = typeof graph.recordSource === "function" ? await graph.recordSource() : graph.store;
      const execution = recordExecution?.();
      if (!prior && source.capture && execution?.workers > 1)
        recordWorkers = new NavigationRecordWorkers({ source, store, signal, ...execution });
      packed = await withTask(
        "交付源码导航记录",
        (progress) =>
          prepareNavigationRecordFrontier({
            meters: {
              records: progress.meter("records", { unit: "装包记录" }),
              loaded: progress.meter("loaded", { unit: "已读归属" }),
              saved: progress.meter("saved", { unit: "已存归属" }),
            },
            delta,
            members,
            collectionRoots,
            source,
            store,
            previousInventory: old?.inventory,
            previousCollectionRoots: prior?.collectionRoots,
            restoreMembers: () => completeMembers(store, delta.inventory.tree, signal),
            previous: prior?.checkpoint,
            concurrency: ioConcurrency(),
            signal,
            recordWorkers,
            readSession,
          }),
        {
          action: "按集合归属装配导航包和目录",
          actionId: "navigation.records",
          object: collections.map((collection) => collection.id).join(","),
        },
      );
    } catch (error) {
      primaryFailure = error;
      recordWorkers?.fail(error);
      throw error;
    } finally {
      try {
        await finishWithCleanup(primaryFailure, [
          () => recordWorkers?.close(),
          () => graph.releaseRecordSource?.(),
        ]);
      } finally {
        if (recordWorkers) Object.assign(counters, recordWorkers.work);
        for (const [key, value] of Object.entries(graph.captureMetrics ?? {}))
          counters["symbolSourceCapture" + key[0].toUpperCase() + key.slice(1)] = value;
      }
    }
    counters.symbolInventoryPreparationMs = (counters.symbolInventoryPreparationMs ?? 0) + inventoryMs;
    counters.symbolInventoryMembersRestoreMs = (counters.symbolInventoryMembersRestoreMs ?? 0) + membersMs;
    // Owner-group sealing also resolves each group's public root locations.
    counters.symbolRecordPackAndCatalogMs =
      (counters.symbolRecordPackAndCatalogMs ?? 0) + performance.now() - packStarted;
    counters.symbolInventorySourceObjectsRead =
      (counters.symbolInventorySourceObjectsRead ?? 0) + delta.work.sourceObjectsRead;
    counters.symbolInventoryChangedEntries =
      (counters.symbolInventoryChangedEntries ?? 0) + delta.work.changedEntries;
    if (readSession) {
      counters.symbolIndexTreePageHits = readSession.hits;
      counters.symbolIndexTreePeakBytes = readSession.peakBytes;
      if (indexReadCacheBytes !== undefined) counters.symbolIndexTreeBudgetBytes = indexReadCacheBytes;
    }
    counters.symbolPackPreparationMs = (counters.symbolPackPreparationMs ?? 0) + performance.now() - started;
    for (const [key, value] of Object.entries(packed.work ?? {}))
      if (typeof value === "number") counters["symbolPack" + key[0].toUpperCase() + key.slice(1)] = value;
    return {
      version: 2,
      format: NAVIGATION_RECORD_PROTOCOL,
      implementation,
      collectionRoots,
      inventory: delta.inventory,
      checkpoint: packed.checkpoint,
      roots: packed.roots,
    };
  }
  return {
    state: () => preparation ?? Promise.resolve(previous?.navigationDelivery),
    async prepare(collection, runtime, monaco) {
      if (!runtime) return Object.freeze({});
      const indexes = ordered(navigationRootsOf(collection));
      // An isolated document with no semantic roots still needs the shared
      // reader runtime, but has no inventory or record packs to advance.
      const state = indexes.length || previous?.navigationDelivery ? await ensure() : null;
      const delivery = {
        version: 2,
        format: NAVIGATION_RECORD_PROTOCOL,
        implementation: state?.implementation ?? navigationRecordImplementation(),
        indexes,
        roots: state ? Object.fromEntries(indexes.map((index) => [index.hash, state.roots[index.hash]])) : {},
      };
      const before = previous?.collections?.[collection.id];
      if (
        before?.symbolRuntime === runtime &&
        before.symbolRootOutputs &&
        canonical(before.symbolDelivery) === canonical(delivery)
      ) {
        collection.symbolDelivery = before.symbolDelivery;
        counters.symbolIndexesReused++;
        return before.symbolRootOutputs;
      }
      const runtimeOutputs = {};
      for (const hash of new Set([runtime, await monaco])) {
        if (!(await store.get(hash))) {
          const bytes = await graph.store.get(hash);
          if (!bytes || (await store.put(bytes)) !== hash) throw Error("Missing navigation runtime: " + hash);
          counters.symbolResourcesMaterialized++;
        }
        runtimeOutputs[`symbol-assets/${hash}.js`] = hash;
      }
      collection.symbolDelivery = delivery;
      const outputs = composeOutputManifests(
        ...(indexes.length ? [navigationRecordOwnerOutputs(state.checkpoint, collection.id)] : []),
        Object.freeze(runtimeOutputs),
      );
      proofs.add(outputs);
      return outputs;
    },
  };
}
