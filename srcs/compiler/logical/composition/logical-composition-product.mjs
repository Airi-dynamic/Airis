import { createHash } from "node:crypto";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { logicalOutputEntries } from "../storage/logical-output-entries.mjs";
import { readStoredLogicalRange, storeLogicalRangeEntries } from "../storage/logical-range-store.mjs";
import { logicalTextChunks } from "../storage/logical-range-writer.mjs";
import { logicalRangeRows, logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";

/** Fingerprint the accepted, placed structure already spooled by composition.
 * No browser assets, callback identity, complete document array or serialized
 * admission flag enters this recipe. Every source still passes live admission. */
export function logicalCompositionRecipe(database, catalog, analysisKey, signal) {
  const hash = createHash("sha256"),
    append = (value) => hash.update(JSON.stringify(value)).update("\0");
  append(["logical-composition/4", analysisKey]);
  for (const [table, order] of [
    ["sources", "identity"],
    ["nodes", "ordinal"],
    ["units", "identity"],
    ["owners", "source,old"],
    ["reservations", "identity"],
    ["contributions", "ordinal"],
    ["source_members", "source,start,identity"],
  ]) {
    append(table);
    for (const row of database.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).iterate()) {
      signal?.throwIfAborted();
      append(row);
    }
  }
  append("dependencies");
  for (const row of catalog.entries()) append(row);
  return hash.digest("hex");
}

export async function* compositionMemberRows(store, reference, signal) {
  for await (const { value } of logicalRangeRows(
    reference,
    (ref) => readStoredLogicalRange(store, ref, signal),
    { signal },
  ))
    yield value;
}

export const logicalCompositionProductValid = (product) =>
  Boolean(
    /^[a-f0-9]{64}$/u.test(product?.manifest) &&
    logicalRangeRefValid(product.outputs) &&
    logicalRangeRefValid(product.members) &&
    logicalRangeRefValid(product.projections),
  );

/** Small consecutive contributions share the ordinary range pages. Only a
 * large contribution needs its own paged text field; one unit, never the book,
 * is reconstructed for the existing observer API. */
export function storeCompositionProjections(store, entries, signal) {
  const records = async function* () {
    for await (const entry of entries) {
      const wire = JSON.stringify(entry);
      if (Buffer.byteLength(JSON.stringify(wire)) <= 16384) yield wire;
      else yield await storeLogicalRangeEntries(store, logicalTextChunks(wire), signal);
    }
  };
  return storeLogicalRangeEntries(store, records(), signal);
}

async function* compositionProjectionRows(store, root, signal) {
  const read = (ref) => readStoredLogicalRange(store, ref, signal);
  for await (const { value } of logicalRangeRows(root, read, { signal })) {
    let wire = typeof value === "string" ? value : "";
    if (typeof value !== "string")
      for await (const { value: chunk } of logicalRangeRows(value, read, { signal })) wire += chunk;
    yield JSON.parse(wire);
  }
}

/** A product memo owns ordinary CAS references. Retired derivations cause a
 * miss; cancellation and I/O errors still belong to the caller's operation. */
export async function restoreLogicalComposition(product, { store, members, signal, onProjection }) {
  const manifest = await store.get(product.manifest);
  if (!manifest || product.members.count !== members.count) return false;
  const batch = [],
    present = async () => {
      const values = await mapBoundedIO(
        batch,
        Math.min(8, store.writeConcurrency ?? 8),
        (hash) => store.has(hash),
        { signal },
      );
      batch.length = 0;
      return values.every(Boolean);
    };
  try {
    for await (const [, hash] of logicalOutputEntries(store, product.outputs, signal)) {
      batch.push(hash);
      if (batch.length === 32 && !(await present())) return false;
    }
    if (!(await present())) return false;
    // Check before mutating this invocation's placement table. A partially
    // retired member range must not leave half a cached binding on a miss.
    for await (const row of compositionMemberRows(store, product.members, signal))
      if (!members.matches(row)) return false;
    for await (const row of compositionProjectionRows(store, product.projections, signal)) onProjection(row);
  } catch (error) {
    if (!["LOGICAL_OUTPUTS_UNAVAILABLE", "LOGICAL_RANGE_UNAVAILABLE"].includes(error.code)) throw error;
    return false;
  }
  return true;
}
