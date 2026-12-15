/** Delta assembly over the existing immutable navigation graph. Partition
 * identity contains its actual normalized answers, never the parent index or
 * the unrelated file set. Existing validation still runs before assembly. */
import path from "node:path";
import { realpath, lstat, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  OwnedNavigationProofs,
  ownedNavigationVerifier,
  invalidateOwnedNavigation,
} from "./navigation-owned-proof.mjs";
import { PackedProofStore } from "../storage/proofs/proof-storage-access.mjs";
import { semanticModuleClosure } from "../semantic/evidence/semantic-module-closure.mjs";
import { validateRef } from "./navigation-protocol.mjs";
import { acquireReader } from "../storage/proofs/proof-storage-access.mjs";
import { keyOf } from "../storage/content-identity.mjs";
import { ContentStore } from "../storage/storage-access.mjs";
import { createOwnedAsyncContext } from "../execution/owned-async-context.mjs";

const attached = new WeakMap();

/** Repair actual loose-CAS reads from the independently owned payloads. A
 * closure certificate alone does not promise those loose files still exist. */
export async function withOwnedNavigationRecovery(graph, run) {
  const cache = await realpath(graph.store.root),
    directory = path.join(cache, "navigation-owned-v1");
  const release = await acquireReader(cache, { purpose: "navigation-object-repair" });
  let store, detach;
  try {
    const exists = await lstat(path.join(directory, "proofs.sqlite")).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!exists) return await run();
    store = new PackedProofStore(directory);
    detach = installRecovery(graph, directory, store);
    return await store.withLease(run);
  } finally {
    detach?.();
    try {
      await store?.close();
    } finally {
      await release();
    }
  }
}

function installRecovery(graph, directory, active) {
  let state = attached.get(graph.store);
  if (state) {
    state.active.add(active);
    return () => state.active.delete(active);
  }
  const original = graph.store.get.bind(graph.store),
    put = graph.store.put.bind(graph.store);
  state = { active: new Set([active]), writing: createOwnedAsyncContext() };
  // put() already owns the exact bytes. Its existence check must not attempt
  // recovery from a second store for every new object. Scope this to the async
  // write chain; concurrent actual reads must still recover missing objects.
  graph.store.put = (bytes) => state.writing.run(true, () => put(bytes));
  // Normal consumers keep their existing verified CAS path. Only absent or
  // corrupt old CAS objects are recovered from independently owned bytes. No
  // symbolic-name or timestamp fallback is involved; the exact hash is required.
  graph.store.get = async (hash) => {
    const current = await original(hash);
    if (current || state.writing.getStore()) return current;
    const resident = [...state.active].find((store) => !store.closed);
    if (
      !resident &&
      !(await lstat(path.join(directory, "proofs.sqlite")).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }))
    )
      return null;
    const store = resident ?? new PackedProofStore(directory);
    try {
      return await store.withLease(async () => {
        const bytes = await store.read("objects", hash);
        if (!bytes) return null;
        // Use the original lookup to avoid recursive get() during ContentStore.put.
        const target = new ContentStore(graph.store.root);
        target.get = original;
        await target.put(bytes);
        graph.counters.partitionRecoveredObjects = (graph.counters.partitionRecoveredObjects ?? 0) + 1;
        graph.counters.partitionRecoveredBytes = (graph.counters.partitionRecoveredBytes ?? 0) + bytes.length;
        return bytes;
      });
    } catch (error) {
      if (error.code === "PROOF_INTEGRITY")
        await invalidateOwnedNavigation(directory, {
          operation: "partition-recovery",
          hash,
          error: error.message,
        });
      throw error;
    } finally {
      if (!resident) await store.close();
    }
  };
  attached.set(graph.store, state);
  return () => state.active.delete(active);
}

export async function withNavigationPartitions(
  graph,
  run,
  { namespace = "reader", entry = "srcs/compiler/symbols/reader/symbols-reader-features.mjs" } = {},
) {
  if (
    !["reader", "base-navigation"].includes(namespace) ||
    entry !==
      (namespace === "reader"
        ? "srcs/compiler/symbols/reader/symbols-reader-features.mjs"
        : "srcs/compiler/symbols/symbols-graph.mjs")
  )
    throw Error("invalid navigation partition compiler");
  await mkdir(graph.store.root, { recursive: true });
  const cache = await realpath(graph.store.root),
    directory = path.join(cache, "navigation-owned-v1");
  const release = await acquireReader(cache, { purpose: "reader-partition-assembly" });
  // Both partition assemblers emit many small proofs under a single lease.
  // Batch these writes so checkpoints don't keep rewriting the same index pages.
  const owned = new OwnedNavigationProofs(directory, {
    packed: true,
    packedOptions: { batchRecords: 4096, batchBytes: 16 * 2 ** 20, walCheckpointBytes: 64 * 2 ** 20 },
    residency: graph.readResidency,
  });
  let detach, reader;
  try {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const [closure, closureVerifier] = await Promise.all([
      semanticModuleClosure([entry], { root, packageLocks: ["srcs/package-lock.json"] }),
      ownedNavigationVerifier(),
    ]);
    const verifier = keyOf(
      namespace === "reader" ? "ReaderPartitionAssembly/1" : "BaseNavigationPartitionAssembly/1",
      process.versions.node,
      process.versions.zlib,
      closure.identity,
    );
    detach = installRecovery(graph, directory, owned.memo.store);
    reader = graph.openProofReader?.();
    const load = reader?.load ?? ((child) => graph.store.get(child.hash));
    const accept = (value) => {
      try {
        return (
          value?.schema === "ReaderPartition/1" &&
          Boolean(validateRef(value.ref)) &&
          /^[a-f0-9]{64}$/u.test(value.closure ?? "")
        );
      } catch {
        return false;
      }
    };
    const partitionsFor = (verifier) => ({
      verifier,
      prepare(kind, inputs) {
        return owned.memo.prepare({ kind: namespace + "-partition:" + kind, verifier, inputs, accept });
      },
      async partition(kind, inputs, compute, prepared) {
        const result = await owned.memo.prove({
          kind: namespace + "-partition:" + kind,
          verifier,
          inputs,
          prepared,
          accept,
          run: async () => {
            const ref = await compute();
            validateRef(ref);
            const proof = await owned.verify(ref, {
              verifier: closureVerifier,
              load,
            });
            if (proof.work.childProofHits)
              graph.counters.childProofHits =
                (graph.counters.childProofHits ?? 0) + proof.work.childProofHits;
            return { schema: "ReaderPartition/1", ref, closure: proof.proof };
          },
        });
        const proof = await owned.verify(result.value.ref, {
          verifier: closureVerifier,
          load,
        });
        if (proof.proof !== result.value.closure)
          throw Error("reader partition lost its authenticated closure");
        const counter = result.status === "reused" ? "partitionHits" : "partitionMisses";
        graph.counters[counter] = (graph.counters[counter] ?? 0) + 1;
        const counts = ((graph.counters.partitionKinds ??= {})[kind] ??= { hits: 0, misses: 0 });
        counts[result.status === "reused" ? "hits" : "misses"]++;
        return result.value.ref;
      },
    });
    const partitions = partitionsFor(verifier);
    if (namespace === "base-navigation") {
      // Keep the complete verifier for the final root and keyed delta plan.
      // The two producers consume independently identified inputs. The
      // table implementation is injected through graph, so include it
      // explicitly alongside each assembler and its transitive imports.
      const producer = (module, version) => {
        let pending;
        return () =>
          (pending ??= semanticModuleClosure(
            [module, "srcs/compiler/navigation/records/navigation-table-graph.mjs"],
            { root, packageLocks: ["srcs/package-lock.json"] },
          ).then(({ identity }) =>
            partitionsFor(keyOf(version, process.versions.node, process.versions.zlib, identity)),
          ));
      };
      partitions.sourceFiles = producer(
        "srcs/compiler/navigation/navigation-source-assembly.mjs",
        "NavigationFileAssembly/1",
      );
      partitions.symbols = producer(
        "srcs/compiler/navigation/navigation-symbol-assembly.mjs",
        "NavigationSymbolAssembly/1",
      );
    }
    return await owned.memo.store.withLease(() =>
      owned.memo.store.withBufferedPublications(() => run(partitions)),
    );
  } finally {
    reader?.close();
    detach?.();
    try {
      await owned.close();
    } finally {
      await release();
    }
  }
}
