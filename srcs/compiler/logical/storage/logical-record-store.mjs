import { storeLogicalRangeEntries, readStoredLogicalRange } from "./logical-range-store.mjs";
import { logicalTextChunks } from "./logical-range-writer.mjs";
import { logicalRangeRows, logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
const invalid = () =>
  Object.assign(Error("stored logical record unavailable"), { code: "LOGICAL_RECORD_UNAVAILABLE" });

/** Ordered JSON records share ordinary range pages. A large record uses the
 * same paged text field, preserving the producer's JSON property spelling. */
export function storeLogicalRecords(store, entries, signal, options) {
  const records = async function* () {
    for await (const entry of entries) {
      signal?.throwIfAborted();
      const wire = JSON.stringify(entry);
      if (wire.length <= 4096 && Buffer.byteLength(JSON.stringify(wire)) <= 16384) yield wire;
      else yield await storeLogicalRangeEntries(store, logicalTextChunks(wire), signal, options);
    }
  };
  return storeLogicalRangeEntries(store, records(), signal, options);
}

export async function* logicalRecordRows(store, root, { from, to, signal } = {}) {
  const read = (ref) => readStoredLogicalRange(store, ref, signal);
  for await (const { value } of logicalRangeRows(root, read, { from, to, signal })) {
    let wire = typeof value === "string" ? value : "";
    if (typeof value !== "string") {
      if (!logicalRangeRefValid(value)) throw invalid();
      for await (const { value: chunk } of logicalRangeRows(value, read, { signal })) {
        if (typeof chunk !== "string") throw invalid();
        wire += chunk;
      }
    }
    yield JSON.parse(wire);
  }
}
