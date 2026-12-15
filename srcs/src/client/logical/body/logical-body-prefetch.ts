import type { LogicalDocument, LogicalDocumentPaths } from "../logical-document";
import { peekShardContent } from "../../reading/windows/shard-content";

/** Prepare only small, already-requested bodies. Four declared 256KiB UTF-8
 * bodies need at most 2MiB of decoded UTF-16 text in flight; the ordinary shared
 * content cache still owns completed bytes. Oversized/older deliveries keep
 * their normal demand read, without imposing any document or block limit. */
export function prefetchLogicalBodies(
  source: LogicalDocument,
  paths: LogicalDocumentPaths | undefined,
  signal: AbortSignal,
  retained?: { has(key: string): boolean },
) {
  const lifetime = new AbortController(),
    abort = () => lifetime.abort(signal.reason),
    jobs = new Map<string, Promise<void>>(),
    stats = { started: 0, completed: 0, reused: 0 };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const pending = (async () => {
    try {
      if (!paths) return;
      for await (const part of source.preparedPayloads(paths, lifetime.signal)) {
        if (retained?.has(part.key)) continue;
        if (part.delivery!.extent > 64 * 1024) continue;
        let raw = "";
        for await (const chunk of source.text(part.delivery!, lifetime.signal)) raw += chunk;
        const delivery = JSON.parse(raw) as { body?: string; bytes?: number };
        if (
          typeof delivery.body !== "string" ||
          !Number.isSafeInteger(delivery.bytes) ||
          delivery.bytes! < 0 ||
          delivery.bytes! > 256 * 1024
        )
          continue;
        const digest = delivery.body;
        if (jobs.has(digest) || peekShardContent(digest) !== null) {
          stats.reused++;
          continue;
        }
        while (jobs.size >= 4) await Promise.race(jobs.values());
        lifetime.signal.throwIfAborted();
        if (peekShardContent(digest) !== null) {
          stats.reused++;
          continue;
        }
        stats.started++;
        const job = source.content(`content-shards/${digest}.bin`, digest, lifetime.signal).then(() => {
          stats.completed++;
        });
        jobs.set(digest, job);
        void job.then(
          () => jobs.delete(digest),
          (error) => {
            jobs.delete(digest);
            lifetime.abort(error);
          },
        );
      }
    } catch (error) {
      // This is a speculative subscription to an already required resource.
      // Its normal consumer retains the original validation/error contract.
      lifetime.abort(error);
    } finally {
      await Promise.allSettled(jobs.values());
    }
  })();
  return {
    stats,
    async close() {
      lifetime.abort();
      signal.removeEventListener("abort", abort);
      await pending;
    },
  };
}
