/** Public-only CAS projection. Private source/semantic evidence stays intact.
 * Rebuild every changed reference, so no old source window remains reachable. */
import { NavigationCodecGraph } from "../records/navigation-codec.mjs";
import { canonicalRecord } from "../records/navigation-ordered-data.mjs";
import { navigationResourceRefs, validateRef } from "../navigation-protocol.mjs";
import { digest, canonical } from "../../storage/content-identity.mjs";
import { compilerResources, ioConcurrency, mapPool } from "../../execution/execution-access.mjs";
import { navigationInventoryVerifier } from "../recovery/navigation-resource-inventory.mjs";
import { retainedEnvelopePacks } from "../recovery/navigation-recovery.mjs";
import { CompilerSession, ContentStore } from "../../storage/store.mjs";
import { recordSemanticObject } from "../../storage/storage-observation.mjs";

const reference = (value) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.hasOwn(value, "hash") &&
  Object.hasOwn(value, "data") &&
  Object.hasOwn(value, "bytes") &&
  Object.keys(value).length === 3;
const closureLaneLimit = 8;

export async function computeNavigationSourceProjection(graph, index, policy) {
  const done = new Map(),
    hashes = new Map(),
    report = [];
  // Registration must finish before any hash link in this record is resolved.
  // Track only the paths that can change on the second pass. In particular a
  // code artifact can refer to a source hash registered by an earlier file.
  const pending = new WeakSet();
  const register = (value) => {
    if (typeof value === "string") {
      const clean = policy.sanitize(value);
      if (clean !== value) hashes.set(digest(value), digest(clean));
      return clean !== value;
    }
    if (!value || typeof value !== "object") return false;
    if (reference(value)) return true;
    let needed = typeof value.abi === "string" && value.abi.startsWith("airi-code/");
    for (const child of Array.isArray(value) ? value : Object.values(value))
      if (register(child)) needed = true;
    if (needed) pending.add(value);
    return needed;
  };
  const tableEntries = async (ref) => {
    const value = await graph.read(ref);
    if (value.kind !== "table") throw Error("unsafe source safety projection: invalid source table");
    if (value.entries) return value.entries;
    // Pure reads; the concatenation keeps the declared child order.
    return (await mapPool(Object.values(value.children), ioConcurrency(), tableEntries)).flat();
  };
  // Only references require IO. Keep scalar and already-local JSON on the
  // synchronous path, preserving the original visitation order for hash links.
  const rewrite = (value, registered = false) => {
    if (reference(value))
      return visit(validateRef(value)).then((projected) =>
        projected.hash === value.hash && projected.data === value.data && projected.bytes === value.bytes
          ? value
          : projected,
      );
    if (typeof value === "string") return policy.sanitize(value);
    if (!value || typeof value !== "object" || (registered && !pending.has(value))) return value;
    if (Array.isArray(value)) {
      const rows = value.map((row) => rewrite(row, registered));
      const finish = (resolved) => (resolved.every((row, i) => row === value[i]) ? value : resolved);
      return rows.some((row) => row instanceof Promise) ? Promise.all(rows).then(finish) : finish(rows);
    }
    const entries = Object.entries(value);
    let copy;
    const assign = (key, projected) => {
      if (projected !== value[key]) (copy ??= { ...value })[key] = projected;
    };
    const walk = (at) => {
      for (let i = at; i < entries.length; i++) {
        const [key, child] = entries[i],
          next = rewrite(child, registered);
        if (next instanceof Promise)
          return next.then((projected) => {
            assign(key, projected);
            return walk(i + 1);
          });
        assign(key, next);
      }
      const abi = (copy ?? value).abi;
      if (typeof abi === "string" && abi.startsWith("airi-code/")) {
        for (const field of ["hash", "sourceHash"]) {
          const replacement = hashes.get((copy ?? value)[field]);
          if (replacement !== undefined) (copy ??= { ...value })[field] = replacement;
        }
        if (Array.isArray(value.links)) {
          const links = value.links.filter((row) => policy.sanitize(row.url) === row.url);
          if (links.length !== value.links.length || (copy && copy.links !== value.links))
            (copy ??= { ...value }).links = links;
        }
      }
      return copy ?? value;
    };
    return walk(0);
  };
  const visit = (ref) => {
    if (done.has(ref.hash)) return done.get(ref.hash);
    const work = (async () => {
      const value = await graph.read(ref);
      navigationResourceRefs(value);
      register(value);
      if (value.kind === "file") {
        // Bounded concurrent reads; the start-offset sort below fixes the order.
        const pieces = await mapPool(
          await tableEntries(value.windows),
          ioConcurrency(),
          async ([bucket, child]) => [bucket, await graph.read(child)],
        );
        pieces.sort((a, b) => a[1].start - b[1].start);
        const original = pieces.map(([, piece]) => piece.text).join("");
        if (digest(original) !== value.hash || Buffer.byteLength(original) !== value.bytes)
          throw Error("unsafe source safety projection: invalid frozen file witness");
        const clean = policy.sanitize(original),
          bytes = Buffer.from(clean);
        if (bytes.length !== value.bytes)
          throw Error("unsafe source safety projection: byte geometry changed");
        if (clean !== original) {
          const publicHash = digest(clean);
          hashes.set(value.hash, publicHash);
          const windows = [];
          for (const [bucket, piece] of pieces) {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(
              bytes.subarray(piece.start, piece.end),
            );
            const projected = { ...(await rewrite(piece)), text };
            if (projected.code)
              projected.code = { ...projected.code, hash: digest(text), sourceHash: publicHash };
            policy.assertSafe(canonical(projected), "source window");
            windows.push([bucket, await graph.put("window", projected, [])]);
          }
          const windowsRef = await graph.table(windows, { resources: true });
          const { windows: _windows, refs: _refs, ...fileFields } = value;
          const projected = await rewrite({
            ...fileFields,
            hash: publicHash,
            originalHash: value.hash,
            dataSafety: {
              policy: policy.key,
              status: "redacted-display",
              rules: policy
                .report({
                  project: index.value.project,
                  revision: policy.rules.find((row) => row.project === index.value.project)?.revision,
                  file: value.path,
                })
                .map((row) => row.id),
            },
          });
          // A newly encoded public table is already safe; do not re-read it as
          // original evidence or accidentally run the file transformation twice.
          projected.windows = windowsRef;
          projected.refs = [
            windowsRef,
            projected.occurrences,
            ...(projected.hovers ? [projected.hovers] : []),
          ];
          report.push({ file: value.path, originalHash: value.hash, displayHash: publicHash });
          policy.assertSafe(canonical(projected), "source descriptor");
          return graph.put("file", projected, navigationResourceRefs(projected));
        }
      }
      // Source files register their complete-text hashes before symbol/hover
      // artifacts are projected, including credentials crossing CAS windows.
      if (value.kind === "index" && value.files) await visit(value.files);
      const projected = await rewrite(value, true);
      const projectedText = canonicalRecord(projected);
      policy.assertSafe(projectedText, "navigation object");
      if (projected === value || projectedText === canonical(value)) return ref;
      return graph.put(value.kind, projected, navigationResourceRefs(projected));
    })();
    done.set(ref.hash, work);
    return work;
  };
  const ref = await visit(index.ref);
  return { ref, report };
}

// A single capture may have many roots whose immutable members overlap.
// Check each root's missing members with the shared IO budget. Failed reads
// never certify an address; a later repair can be observed in the same capture.
export function publicClosureCapture(cache, concurrentProjections = 1) {
  const verified = new Set(),
    scannedPacks = new Set(),
    edges = new Map(),
    budget = Math.floor(compilerResources().memoryBytes / 32);
  let edgeBytes = 0,
    tail = Promise.resolve(),
    verifier;
  // Worker pools are sized for one closure at a time, so pool-backed work is
  // exclusive. Small frontiers only use the per-projection IO share and run
  // concurrently; the shared memo tolerates duplicate verification.
  const run = (store, work, exclusive = true) => {
    if (store.root !== cache) throw Error("public navigation capture belongs to another store");
    if (!exclusive) return Promise.resolve().then(work);
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  };
  const io = () => Math.max(1, Math.floor(ioConcurrency() / concurrentProjections));
  const createPool = async (limit) => {
    const { ParallelNavigationGraph, navigationWorkerCount } =
      await import("../records/navigation-closure-pool.mjs");
    const plan = compilerResources();
    const workers = navigationWorkerCount({
      workers: Math.max(1, plan.workers - concurrentProjections + 1),
      memoryBytes: Math.max(1, Math.floor(plan.memoryBytes / concurrentProjections)),
      io: io(),
      limit,
    });
    return workers > 1 ? new ParallelNavigationGraph(cache, { workers }) : null;
  };
  return {
    verifier: () =>
      (verifier ??= navigationInventoryVerifier([
        "srcs/compiler/navigation/inputs/navigation-source-safety.mjs",
        "srcs/compiler/navigation/records/navigation-closure-pool.mjs",
        "srcs/compiler/navigation/records/navigation-closure-worker.mjs",
      ])),
    members(graph, root) {
      return run(graph.store, async () => {
        const pool = await createPool(closureLaneLimit);
        // Different roots share immutable subtrees. A complete typed identity
        // can replay its checked edges within this capture, even on a cold memo.
        const readEdges = async (batch) => {
          const missing = [],
            slots = [],
            result = new Array(batch.length);
          for (const [i, ref] of batch.entries()) {
            const row = edges.get(ref.hash);
            if (row) {
              if (row.data !== ref.data || row.bytes !== ref.bytes)
                throw Error("conflicting navigation resource identity");
              result[i] = row.children;
            } else {
              missing.push(ref);
              slots.push(i);
            }
          }
          if (missing.length) {
            const fresh =
              pool && missing.length >= pool.lanes * 4
                ? await pool.readEdgesBatch(missing, io())
                : await graph.readEdgesBatch(missing);
            for (const [j, children] of fresh.entries()) {
              const ref = missing[j];
              result[slots[j]] = children;
              verified.add(ref.hash);
              const charge = 512 * (1 + children.length);
              if (charge <= budget - edgeBytes) {
                edges.set(ref.hash, { data: ref.data, bytes: ref.bytes, children });
                edgeBytes += charge;
              }
            }
          }
          return result;
        };
        try {
          const refs = await (pool ?? graph).closure(root, { readEdges });
          return refs.map(({ hash }) => {
            // Worker reads and capture-local hits must reach the caller's retention observer.
            recordSemanticObject(cache, hash);
            return hash;
          });
        } finally {
          await pool?.close();
        }
      });
    },
    verify(store, hashes, root) {
      const missing = [];
      for (const hash of hashes) {
        if (verified.has(hash)) recordSemanticObject(cache, hash);
        else missing.push(hash);
      }
      // Small frontiers and custom stores use their ordinary reader. Amortize
      // thread startup over large inventories, with at least 32K reads per lane.
      const lanes = Math.min(closureLaneLimit, Math.floor(missing.length / 32768));
      const pooled = lanes > 1 && store instanceof ContentStore && store.file === ContentStore.prototype.file;
      return run(
        store,
        async () => {
          const pool = pooled ? await createPool(lanes) : null;
          const retry = [];
          try {
            if (pool) {
              // Large public closures have already had their typed edges and
              // decoded contents verified. The same envelope hash can be
              // witnessed from a retained direct record or a loose CAS file.
              if (root && missing.some((hash) => !verified.has(hash))) {
                const packs = retainedEnvelopePacks(cache, root).filter(
                  ({ hash }) => !scannedPacks.has(hash),
                );
                for (let at = 0; at < packs.length; at += 128) {
                  const batch = packs.slice(at, at + 128);
                  const members = await pool.authenticatePackBatch(batch);
                  for (const [i, hashes] of members.entries()) {
                    scannedPacks.add(batch[i].hash);
                    for (const hash of hashes) verified.add(hash);
                  }
                }
              }
              // Another queued root may also have just proved shared members.
              let count = 0;
              for (const hash of missing) {
                if (verified.has(hash)) recordSemanticObject(cache, hash);
                else missing[count++] = hash;
              }
              missing.length = count;
              for (let at = 0; at < missing.length; at += 4096) {
                const batch = missing.slice(at, at + 4096),
                  sizes = await pool.authenticateBatch(batch);
                for (const [i, size] of sizes.entries()) {
                  const hash = batch[i];
                  if (size === null) retry.push(hash);
                  else {
                    verified.add(hash);
                    recordSemanticObject(cache, hash);
                    store.readMetrics.reads++;
                    store.readMetrics.bytes += size;
                    store.readMetrics.digests++;
                  }
                }
              }
            }
          } finally {
            await pool?.close();
          }
          // The navigation store can recover a missing or corrupt loose blob
          // from an accepted delivery. Invoke that original reader on misses.
          const present = await mapPool(pool ? retry : missing, io(), async (hash) => {
            if (!(await store.getAuthenticated(hash))) return false;
            verified.add(hash);
            return true;
          });
          return present.every(Boolean);
        },
        pooled,
      );
    },
  };
}

export async function projectNavigationSourceSafety(cache, index, policy, { capture, compute } = {}) {
  if (!policy) return index;
  capture ??= publicClosureCapture(cache);
  const graph = new NavigationCodecGraph(cache),
    session = new CompilerSession(cache);
  const result = await session.node(
    "navigation-source-safety",
    1,
    {},
    [index.ref, policy.key],
    compute ?? (() => computeNavigationSourceProjection(graph, index, policy)),
    {
      verify: (value) => !!value?.ref && Array.isArray(value.report),
      restore: async (value) => {
        try {
          // Typed edges and decompressed bytes were authenticated together by
          // the traversal that issued this membership record. Equal envelope
          // hashes prove the same closure on replay, even in a fresh process.
          await session.node(
            "public-navigation-closure",
            1,
            {},
            [value.ref, await capture.verifier()],
            () => capture.members(graph, value.ref),
            {
              verify: (hashes) => Array.isArray(hashes) && hashes.includes(value.ref.hash),
              restore: (hashes) => capture.verify(graph.store, hashes, value.ref),
            },
          );
          return true;
        } catch {
          return false;
        }
      },
    },
  );
  return {
    ...index,
    ref: result.value.ref,
    value: await graph.read(result.value.ref),
    resources: undefined,
    sourceSafety: { policy: policy.key, files: result.value.report },
  };
}
