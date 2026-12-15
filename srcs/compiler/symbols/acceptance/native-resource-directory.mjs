import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { DistinctKeySpool } from "../../storage/distinct-key-spool.mjs";
import { publishContentBatch } from "../../content/content-publication-buffer.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const unavailable = () =>
  Object.assign(Error("Native resource directory is unavailable"), {
    code: "NATIVE_LOGICAL_PROGRAM_UNAVAILABLE",
  });

/** The producer records its actual output closure once. Directory pages own
 * child directories through the existing range wire; neither a whole source
 * set nor a second decoded instruction tree becomes resident here. */
export function nativeResourceDirectory(store, signal) {
  const keys = new DistinctKeySpool(store.root, signal),
    queued = new Set(),
    data = new Map(),
    directory = new Map();
  let dataBytes = 0,
    directoryBytes = 0;
  const writer = new LogicalRangeWriter(
    (bytes, digest) => {
      directory.set(digest, bytes);
      directoryBytes += bytes.length;
      return logicalAddressFile(digest);
    },
    { inlineBytes: 4096 },
  );
  const record = (digest) => {
    if (!hash(digest)) throw unavailable();
    queued.add(digest);
  };
  const flush = async (force = false) => {
    signal?.throwIfAborted();
    for (const digest of queued) {
      queued.delete(digest);
      if (await keys.claim("object:" + digest)) writer.append(digest);
    }
    if (force || dataBytes >= 1024 ** 2) {
      await publishContentBatch(store, data, signal);
      data.clear();
      dataBytes = 0;
    }
    if (force || directoryBytes >= 1024 ** 2) {
      await publishContentBatch(store, directory, signal);
      directory.clear();
      directoryBytes = 0;
    }
  };
  return {
    record,
    flush,
    emit(bytes, digest) {
      if (!data.has(digest)) dataBytes += bytes.length;
      data.set(digest, bytes);
      record(digest);
      return logicalAddressFile(digest);
    },
    async include(reference) {
      await flush();
      if (await keys.claim("range:" + reference.digest)) writer.appendRange(reference);
    },
    async finish() {
      await flush(true);
      const reference = writer.finish();
      await flush(true);
      return reference;
    },
    async dispose() {
      queued.clear();
      data.clear();
      directory.clear();
      await keys.dispose();
    },
  };
}

/** Restoration checks resource membership without interpreting instructions.
 * GC supplies the same operation as its mark callback. Every started check
 * settles before a miss or I/O failure is reported. */
export async function visitNativeResourceDirectory(store, reference, { signal, onResource } = {}) {
  const read = async (ref) => {
    const page = await readStoredLogicalRange(store, ref, signal);
    if (!ref.inline) await onResource?.(ref.digest);
    return page;
  };
  let batch = [];
  const flush = async () => {
    signal?.throwIfAborted();
    const settled = await Promise.allSettled(
      batch.map(async (digest) => {
        if (onResource) {
          await onResource(digest);
          return true;
        }
        return store.has ? store.has(digest) : Boolean(await store.get(digest));
      }),
    );
    batch = [];
    const failed = settled.find((entry) => entry.status === "rejected");
    if (failed) throw failed.reason;
    if (settled.some((entry) => !entry.value)) throw unavailable();
  };
  for await (const { value } of logicalRangeRows(reference, read, { signal })) {
    if (!hash(value)) throw unavailable();
    batch.push(value);
    if (batch.length === 32) await flush();
  }
  if (batch.length) await flush();
  signal?.throwIfAborted();
}
