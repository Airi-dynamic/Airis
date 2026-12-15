import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../storage/logical-range-store.mjs";

export const nativeWebFieldUnavailable = () =>
  Object.assign(Error("Native Web field is unavailable"), {
    code: "NATIVE_LOGICAL_PROGRAM_UNAVAILABLE",
  });

export async function readNativeWebField(store, reference, signal) {
  signal?.throwIfAborted();
  const bytes = await store.get(reference.body);
  if (!bytes) throw nativeWebFieldUnavailable();
  const value = JSON.parse(bytes);
  if (value.version !== 1 || value.kind !== "native-web-field" || value.units !== reference.units)
    throw Error("Native Web field differs from its completed contribution");
  return value;
}

export async function nativeWebFieldRows(store, root, signal) {
  const rows = [];
  for await (const { value } of logicalRangeRows(root, (ref) => readStoredLogicalRange(store, ref, signal), {
    signal,
  }))
    rows.push(value);
  return rows;
}
