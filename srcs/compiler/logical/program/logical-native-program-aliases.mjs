import { readNativeLogicalProgram } from "./logical-native-program-reader.mjs";
import { readNativeWebField, nativeWebFieldRows } from "./logical-native-field-reader.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../storage/logical-range-store.mjs";
import { nativeProgramStore } from "../../storage/native/native-program-storage.mjs";

/** Inspect only a disputed unit's existing tokenized Web fields. Conservative
 * raw spellings still reserve search names, but only actual id attributes
 * participate in cross-contribution export precedence. */
export async function nativeLogicalProgramDOMIds(store, reference, signal) {
  store = nativeProgramStore(store, reference, signal);
  const program = await readNativeLogicalProgram(store, reference, signal),
    read = (ref) => readStoredLogicalRange(store, ref, signal),
    ids = new Set(),
    seen = new Set(),
    field = async (reference) => {
      if (seen.has(reference.body)) return;
      seen.add(reference.body);
      const value = await readNativeWebField(store, reference, signal);
      for (const row of await nativeWebFieldRows(store, value.fields, signal))
        if (row.key === "id") ids.add(row.value);
    };
  for await (const { value: row } of logicalRangeRows(program.nodes, read, { signal })) {
    const id = row.source.attrs?.find((attribute) => attribute.name === "id")?.value;
    if (id) ids.add(id);
    if (row.fragments)
      for await (const { value } of logicalRangeRows(row.fragments, read, { signal })) await field(value);
  }
  for await (const { value: row } of logicalRangeRows(program.parts, read, { signal }))
    await field(row.field);
  return ids;
}
