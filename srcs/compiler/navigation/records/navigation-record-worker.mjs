/** A bounded cold-record slice. Children were sealed before this rank starts;
 * neither the complete graph nor another worker's mutable pack enters here. */
import { parentPort, workerData } from "node:worker_threads";
import { ContentStore, digest } from "../../content/content-store-host.mjs";
import { createNavigationCaptureReader } from "../inputs/navigation-source-capture.mjs";
import {
  encodeNavigationRecord,
  unwrapNavigationRecordSource,
  wrapNavigationRecordPack,
} from "./navigation-record-native-codec.mjs";
import { NAVIGATION_RECORD_TARGET_BYTES } from "../../../src/shared/navigation/navigation-record-codec.mjs";
import { serializeError, deserializeError } from "../../execution/diagnostics.mjs";
import { withStorageObservation } from "../../storage/storage-observation.mjs";
// Static importers capture this complete worker recipe without starting it.
export const navigationRecordWorkerURL = new URL(import.meta.url);
if (parentPort && workerData?.kind === "navigation-record") {
  const store = new ContentStore(workerData.target),
    take = createNavigationCaptureReader(workerData.capture);
  const reads = new Map();
  let next = 0,
    cancelled;
  const check = () => {
    if (cancelled) throw cancelled;
  };
  const request = (type, fields) => {
    const id = next++,
      pending = Promise.withResolvers();
    reads.set(id, pending);
    parentPort.postMessage({ type, id, ...fields });
    return pending.promise;
  };
  const source = async (hash) => {
    const bytes = take(hash);
    if (bytes) return { bytes, captured: true };
    return { bytes: Buffer.from(await request("source", { hash })), captured: false };
  };
  async function produce(rows) {
    const locations = [],
      packs = [],
      work = { sourceObjects: 0, sourceBytes: 0, recordBytes: 0, hits: 0, hitBytes: 0 };
    let parts = [],
      drafts = [],
      size = 0;
    const flush = async () => {
      if (!size) return;
      check();
      const payload = wrapNavigationRecordPack(Buffer.concat(parts, size)),
        hash = digest(payload);
      // The caller may admit parents only after this exact CAS put has drained.
      if ((await store.put(payload)) !== hash) throw Error("Navigation record pack CAS mismatch");
      for (const location of drafts) location.pack = hash;
      packs.push([hash, drafts.length]);
      parts = [];
      drafts = [];
      size = 0;
      check();
    };
    for (const row of rows) {
      check();
      const { bytes, captured } = await source(row.hash);
      check();
      if (!bytes) throw Error("Missing navigation record source: " + row.hash);
      const gzip = unwrapNavigationRecordSource(bytes),
        raw = encodeNavigationRecord(gzip, row.children);
      if (size && size + Math.ceil(raw.length / 3) * 3 > NAVIGATION_RECORD_TARGET_BYTES) await flush();
      const location = { pack: null, hash: digest(raw), offset: size, bytes: raw.length };
      locations.push(location);
      drafts.push(location);
      parts.push(raw);
      const padding = (3 - (raw.length % 3)) % 3;
      if (padding) parts.push(Buffer.alloc(padding));
      size += raw.length + padding;
      work.sourceObjects++;
      work.sourceBytes += bytes.length;
      work.recordBytes += raw.length;
      if (captured) {
        work.hits++;
        work.hitBytes += bytes.length;
      }
    }
    await flush();
    check();
    return { locations, packs, work };
  }
  parentPort.on("message", (message) => {
    if (message.type === "source") {
      const pending = reads.get(message.id);
      if (!pending) return;
      reads.delete(message.id);
      if (message.error) pending.reject(deserializeError(message.error));
      else pending.resolve(message.bytes);
    } else if (message.type === "cancel") cancelled = deserializeError(message.error);
    else if (message.type === "batch")
      withStorageObservation(
        { object() {}, publication() {}, admit: (file, bytes) => request("admit", { file, bytes }) },
        () => produce(message.rows),
      ).then(
        (result) => parentPort.postMessage({ type: "result", result }),
        (error) => parentPort.postMessage({ type: "result", error: serializeError(error) }),
      );
  });
  parentPort.postMessage({ type: "ready" });
}
