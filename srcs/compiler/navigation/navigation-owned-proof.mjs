/** Composable closure certificates over privately owned immutable payloads.
 * A certificate describes this store, not the continued integrity of a mutable
 * source cache. Readers use read(); scrub is the explicit whole-store scan. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOwnedAsyncContext } from "../execution/owned-async-context.mjs";
import { readFile } from "node:fs/promises";
import { ProofMemo } from "../storage/proofs/proof-memo.mjs";
import { keyOf, canonical } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/storage-access.mjs";
import { validateRef } from "./navigation-protocol.mjs";
import {
  verifyNavigationPayload,
  acceptOwnedClosure,
  ownedClosureResult,
} from "./navigation-proof-kernel.mjs";
import { semanticModuleClosure } from "../semantic/evidence/semantic-module-closure.mjs";
import { PackedProofStore } from "../storage/proofs/proof-storage-access.mjs";

export async function ownedNavigationVerifier() {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const closure = await semanticModuleClosure(["srcs/compiler/navigation/navigation-proof-kernel.mjs"], {
    root,
    packageLocks: ["srcs/package-lock.json"],
  });
  return keyOf("OwnedNavigationClosure/1", process.versions.node, closure.identity);
}
function gate(limit) {
  let active = 0;
  const waiting = [],
    scope = createOwnedAsyncContext();
  return async (run) => {
    if (scope.getStore()) return run();
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await scope.run(true, run);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
export function invalidateOwnedNavigation(directory, failure) {
  return atomicWrite(
    path.join(directory, "integrity-state.json"),
    canonical({
      schema: "OwnedNavigationIntegrity/1",
      status: "failed",
      failure,
      recovery: "Explicit repair and a successful exclusive scrub are required.",
    }),
  );
}
export class OwnedNavigationProofs {
  #certificates = new Map();
  constructor(directory, { concurrency = 8, onEvent, packed = false, packedOptions, residency } = {}) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error("invalid proof IO budget");
    this.memo = new ProofMemo(path.resolve(directory), {
      onEvent,
      ...(packed ? { store: new PackedProofStore(directory, packedOptions) } : {}),
    });
    this.io = gate(concurrency);
    this.residency = residency;
    this.observations = new WeakMap();
    for (const method of packed ? ["read"] : ["read", "publish"]) {
      const run = this.memo.store[method].bind(this.memo.store);
      this.memo.store[method] = (...args) => this.io(() => run(...args));
    }
  }
  async read(ref) {
    validateRef(ref);
    return this.memo.store.withLease(async () => {
      try {
        const payload = await this.memo.store.read("objects", ref.hash);
        if (!payload) throw Error("missing owned navigation payload: " + ref.hash);
        return verifyNavigationPayload(payload, ref).value;
      } catch (error) {
        // A caller's unknown/wrong reference is not evidence of store damage.
        // A previously certified exact ref or stored checksum failure is.
        const known =
          error.code === "PROOF_INTEGRITY" ||
          (await this.memo.lookup({
            kind: "owned-navigation-closure",
            verifier: await ownedNavigationVerifier(),
            inputs: { ref },
            accept: (value) => acceptOwnedClosure(value, ref),
          }));
        if (known) await this.invalidate({ operation: "read", ref, error: error.message });
        throw error;
      }
    });
  }
  invalidate(failure) {
    return invalidateOwnedNavigation(this.memo.store.directory, failure);
  }
  async verify(root, { load, verifier, signal } = {}) {
    root = { ...validateRef(root) };
    if (typeof load !== "function") throw Error("navigation proof requires an explicit source reader");
    const integrity = await readFile(
      path.join(this.memo.store.directory, "integrity-state.json"),
      "utf8",
    ).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (integrity && JSON.parse(integrity).status !== "passed")
      throw Error("owned navigation store failed scrub; explicit repair and clean scrub required");
    verifier ??= await ownedNavigationVerifier();
    // The certificate owns its payload closure in this exact store. During a
    // live reader lease maintenance cannot retire it, so another partition's
    // identical typed root needs no second traversal/SQLite lookup. Source and
    // semantic attachment remain the caller's separate authenticated inputs.
    const lease = this.memo.store.leaseScope.getStore();
    if (!lease?.active) return this.verifyClosure(root, { load, verifier, signal });
    let observations = this.observations.get(lease);
    if (!observations) this.observations.set(lease, (observations = new Map()));
    const identity = verifier + ":" + root.hash + ":" + root.data + ":" + root.bytes;
    const prior = observations.get(identity);
    if (prior) {
      signal?.throwIfAborted();
      const started = performance.now(),
        result = await prior;
      signal?.throwIfAborted();
      return {
        ...result,
        root: { ...result.root },
        status: "reused",
        work: {
          sourceReads: 0,
          sourceBytes: 0,
          decodedObjects: 0,
          edges: 0,
          ownedPayloadsWritten: 0,
          proofsExecuted: 0,
          proofsReused: 1,
          proofBytesRead: 0,
          attachedNodes: 1,
        },
        elapsedMs: performance.now() - started,
      };
    }
    const result = this.verifyClosure(root, { load, verifier, signal });
    if (observations.size >= 32768) observations.delete(observations.keys().next().value);
    observations.set(identity, result);
    try {
      const value = await result;
      return { ...value, root: { ...value.root }, work: { ...value.work } };
    } catch (error) {
      if (observations.get(identity) === result) observations.delete(identity);
      throw error;
    }
  }
  async verifyClosure(root, { load, verifier, signal }) {
    const started = performance.now(),
      before = { ...this.memo.metrics },
      states = new Map(),
      queue = [],
      ready = [];
    const work = { sourceReads: 0, sourceBytes: 0, decodedObjects: 0, edges: 0, ownedPayloadsWritten: 0 };
    const batchSize = 128;
    // A partition often links dozens of tables published by earlier partitions
    // in the same assembly. Their validated private results can feed the parent
    // proof directly. Keep pending publications local to their buffered writer
    // and reader lease. A different verifier or typed edge takes the full path.
    const owner = this.memo.store.publicationScope?.getStore();
    const lease = this.memo.store.leaseScope.getStore();
    const retain = this.residency && owner?.active && lease?.active;
    const enqueue = (ref) => {
      validateRef(ref);
      const prior = states.get(ref.hash);
      if (prior && (prior.ref.data !== ref.data || prior.ref.bytes !== ref.bytes))
        throw Error("conflicting navigation proof reference");
      if (prior) return prior;
      const state = { ref: { ...ref }, parents: new Set(), status: "queued", waiting: 0 };
      states.set(ref.hash, state);
      const known = retain && ref !== root && this.#certificates.get(ref.hash);
      if (
        known &&
        known.owner === owner &&
        known.lease === lease &&
        known.verifier === verifier &&
        acceptOwnedClosure(known.proof.value, ref)
      ) {
        state.status = "done";
        state.proof = known.proof;
        work.childProofHits = (work.childProofHits ?? 0) + 1;
        return state;
      }
      queue.push(state);
      return state;
    };
    const finish = (state, proof) => {
      state.status = "done";
      state.proof = proof;
      // The traversal already interns internal nodes. Only the root is
      // handed to other partitions, so retain its result across traversals.
      if (retain && state === top && proof.status === "executed" && !this.#certificates.has(state.ref.hash)) {
        const hash = state.ref.hash;
        const reservation = this.residency.claim(2304 + 1024 * proof.value.children.length, () =>
          this.#certificates.delete(hash),
        );
        if (reservation) this.#certificates.set(hash, { verifier, lease, owner, proof, reservation });
      }
      for (const parent of state.parents) if (--parent.waiting === 0) ready.push(parent);
      state.parents.clear();
    };
    const top = enqueue(root);
    const result = await this.memo.store
      .withLease(async () => {
        let cursor = 0,
          failure;
        while (cursor < queue.length || ready.length) {
          signal?.throwIfAborted();
          const batch = queue.slice(cursor, cursor + batchSize);
          cursor += batch.length;
          const lookup = await Promise.allSettled(
            batch.map((state) =>
              this.memo.prepare({
                kind: "owned-navigation-closure",
                verifier,
                inputs: { ref: state.ref },
                accept: (value) => acceptOwnedClosure(value, state.ref),
              }),
            ),
          );
          const missing = [];
          for (const [index, row] of lookup.entries()) {
            if (row.status === "rejected") {
              failure ??= row.reason;
              continue;
            }
            batch[index].plan = row.value;
            if (row.value.status === "hit")
              finish(
                batch[index],
                await this.memo.prove({
                  prepared: row.value,
                  run: () => {
                    throw Error("unexpected planned cache miss");
                  },
                }),
              );
            else missing.push(batch[index]);
          }
          const loaded = await Promise.allSettled(
            missing.map((state) =>
              this.io(async () => {
                signal?.throwIfAborted();
                const loaded = await load(state.ref);
                work.sourceReads++;
                if (loaded == null) throw Error(`missing/corrupt navigation object ${state.ref.hash}`);
                const payload = Buffer.from(loaded);
                work.sourceBytes += payload.length;
                const { children } = verifyNavigationPayload(payload, state.ref);
                work.decodedObjects++;
                work.edges += children.length;
                return { state, payload, children };
              }),
            ),
          );
          const completed = loaded.filter((row) => row.status === "fulfilled").map((row) => row.value);
          for (const row of loaded) if (row.status === "rejected") failure ??= row.reason;
          const publications = completed.map(({ state, payload }) => ({
            kind: "objects",
            key: state.ref.hash,
            value: payload,
          }));
          if (this.memo.store.publishMany) await this.memo.store.publishMany(publications);
          else {
            const writes = await Promise.allSettled(
              publications.map((row) => this.memo.store.publish(row.kind, row.key, row.value)),
            );
            const bad = writes.find((row) => row.status === "rejected");
            if (bad) throw bad.reason;
          }
          work.ownedPayloadsWritten += completed.length;
          for (const { state, payload, children } of completed) {
            state.status = "waiting";
            state.payloadBytes = payload.length;
            state.children = children;
            for (const child of new Map(children.map((ref) => [ref.hash, ref])).values()) {
              const target = enqueue(child);
              if (target.status !== "done") {
                target.parents.add(state);
                state.waiting++;
              }
            }
            if (!state.waiting) ready.push(state);
          }
          // Publish completed nodes in topological batches. No ancestor awaits a
          // child while holding an IO slot, and a parent cannot commit before its
          // children. Failed waves still retain their independent completed nodes.
          while (ready.length) {
            const group = ready.splice(0, batchSize);
            const proofs = await Promise.allSettled(
              group.map((state) =>
                this.memo.prove({
                  prepared: state.plan,
                  run: async () =>
                    ownedClosureResult(
                      state.ref,
                      { length: state.payloadBytes },
                      state.children,
                      state.children.map((ref) => states.get(ref.hash).proof),
                      verifier,
                    ),
                }),
              ),
            );
            for (const [index, row] of proofs.entries()) {
              if (row.status === "rejected") failure ??= row.reason;
              else finish(group[index], row.value);
            }
          }
          if (failure) throw failure;
        }
        if (top.status !== "done") throw Error("unfinished or cyclic navigation closure");
        return top.proof;
      })
      .catch(async (error) => {
        if (error.code === "PROOF_INTEGRITY")
          await this.invalidate({ operation: "verify", error: error.message });
        throw error;
      });
    return {
      schema: "OwnedNavigationVerification/1",
      root: { ...root },
      proof: result.key,
      verifier,
      status: result.status,
      work: {
        ...work,
        proofsExecuted: this.memo.metrics.executed - before.executed,
        proofsReused: this.memo.metrics.reused - before.reused,
        proofBytesRead: this.memo.metrics.resultBytesRead - before.resultBytesRead,
        attachedNodes: states.size,
      },
      elapsedMs: performance.now() - started,
      boundary:
        "Structural closure in the owned immutable store; semantic answers, native inputs and current-release attachment are separate proofs.",
    };
  }
  close() {
    for (const { reservation } of this.#certificates.values()) reservation.release();
    this.#certificates.clear();
    return this.memo.store.close?.();
  }
}
