/** A body result becomes native input only after its real NAV locations close.
 * Dependency waiters retain CAS references, never a suspended document worker. */
import { stat } from "node:fs/promises";
import path from "node:path";
import { keyOf } from "../../storage/content-identity.mjs";
import { attachPageNavigationRecords } from "../../navigation/records/navigation-record-page.mjs";
import { navigationRecordRoots } from "../../navigation/records/navigation-record-markup.mjs";

export function createNativeBodyClosure({
  collections,
  store,
  graph,
  pipeline,
  signal,
  onCounters = () => {},
  prepareRoots = async (_job, _result, roots) => ({ roots }),
}) {
  const navigation = new Map(
      collections.map((collection) => {
        const gate = Promise.withResolvers();
        gate.promise.catch(() => {});
        return [collection.id, gate];
      }),
    ),
    results = new WeakMap(),
    pending = new Set();
  let failure,
    closed = false;
  const check = () => {
    signal?.throwIfAborted();
    if (failure) throw failure;
    if (graph.failure) throw graph.failure;
  };
  const fail = (error) => {
    if (failure) return;
    failure = error;
    for (const gate of navigation.values()) gate.reject(error);
    graph.stop(error);
    pipeline.cancel(error);
  };
  const abort = () => fail(signal.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const join = async () => {
    while (pending.size) await Promise.allSettled([...pending]);
  };
  return {
    navigationReady(collection, outputs) {
      navigation.get(collection.id)?.resolve({ collection, outputs });
    },
    fail,
    enqueue(job, result) {
      if (results.has(result)) return;
      if (closed) throw Error("Native document closure is closed");
      let work;
      work = Promise.resolve()
        .then(async () => {
          check();
          if (!job.collection) {
            await pipeline.offer(
              job.relative,
              result.outputs[path.posix.basename(job.relative)],
              result.outputs,
            );
            return result;
          }
          const gate = navigation.get(job.collection);
          if (!gate) throw Error("Missing native navigation owner: " + job.collection);
          const relative = path.posix.basename(job.relative),
            hash = result.outputs[relative],
            info = await stat(store.file(hash));
          check();
          // Closed HTML bounds all UTF-16 replacement/canonical/hash scratch strings.
          // Manifest names/refs also bound descriptor JSON and rebuilt ownership maps.
          // No HTML or descriptor is opened before this ordinary graph reservation.
          let manifestBytes = 0;
          for (const [name, digest] of Object.entries(result.outputs))
            manifestBytes += Buffer.byteLength(name) + Buffer.byteLength(digest) + 128;
          // A root producer may also assemble logical excerpt payloads. Keep its
          // original document envelope until that producer and HTML stamping drain.
          const memoryBytes = Math.max(job.memoryBytes, 1024 ** 2 + 24 * info.size + 12 * manifestBytes);
          return graph.run(
            {
              id: "page-navigation:" + job.diagnosticOrder,
              cpu: 1,
              memoryBytes,
              dependencies: [gate.promise],
              memoryAdmissionClass: "document",
              priority: job.memoryBytes / (320 * 2 ** 20) + 1,
              order: job.diagnosticOrder,
            },
            async (context) => {
              check();
              const { collection, outputs: navigationOutputs } = await gate.promise;
              const roots = Object.values(job.symbols?.projects ?? {}).map((project) => ({
                index: project.ref,
                location: collection.symbolDelivery?.roots[project.ref.hash],
              }));
              if (roots.some((root) => !root.location))
                throw Error("Missing native navigation record root: " + job.relative);
              const prepared = await prepareRoots(job, result, roots);
              check();
              const contextKey = keyOf("navigation-record-page/1", navigationRecordRoots(prepared.roots));
              const final = await attachPageNavigationRecords({
                store,
                relative,
                outputs: result.outputs,
                search: result.search,
                roots: prepared.roots,
              });
              check();
              // Preserve result identity: UI deduplication and ordered consumers already
              // own this exact object, while its output manifest changes atomically.
              Object.assign(result, {
                outputs: final.outputs,
                search: final.search,
                navigationPackContextsKey: contextKey,
                ...(prepared.navigationExtras ? { navigationExtras: prepared.navigationExtras } : {}),
              });
              onCounters(final);
              const pageHash = result.outputs[relative];
              context.event("page-finalized", { page: job.relative, sourceHash: hash, pageHash });
              // offer only queues an immutable reference; it never awaits native lanes.
              await pipeline.offer(job.relative, pageHash, result.outputs, [
                navigationOutputs,
                prepared.navigationExtras?.outputs ?? {},
              ]);
              check();
              return result;
            },
          );
        })
        .catch((error) => {
          fail(error);
          throw error;
        })
        .finally(() => pending.delete(work));
      results.set(result, work);
      pending.add(work);
      work.catch(() => {});
    },
    result: (result) => results.get(result) ?? Promise.resolve(result),
    async finish() {
      await join();
      check();
    },
    async close(error) {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", abort);
      if (error) fail(error);
      await join();
      if (!error && failure) throw failure;
    },
  };
}
