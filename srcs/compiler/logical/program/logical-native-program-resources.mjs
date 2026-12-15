import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../storage/logical-range-store.mjs";
import {
  readNativeLogicalProgram,
  nativeLogicalProgramUnavailable as unavailable,
} from "./logical-native-program-reader.mjs";
import { visitNativeWebField } from "./logical-native-field-resources.mjs";
import { visitNativeResourceDirectory } from "../../symbols/acceptance/native-resource-directory.mjs";

export async function visitNativeLogicalProgram(store, reference, { signal, onResource } = {}) {
  const value = await readNativeLogicalProgram(store, reference, signal);
  await onResource?.(reference.body);
  if (reference.storage)
    return visitNativeResourceDirectory(store, reference.storage.physical, { signal, onResource });
  if (value.resources) return visitNativeResourceDirectory(store, value.resources, { signal, onResource });
  const read = async (ref) => {
    const page = await readStoredLogicalRange(store, ref, signal);
    if (!ref.inline) await onResource?.(ref.digest);
    return page;
  };
  for await (const { value: row } of logicalRangeRows(value.nodes, read, { signal })) {
    for await (const _ of logicalRangeRows(row.children, read, { signal })) {
      /* program edges */
    }
    if (row.aliases)
      for await (const _ of logicalRangeRows(row.aliases, read, { signal })) {
        /* source names */
      }
    if (row.fragments)
      for await (const { value: field } of logicalRangeRows(row.fragments, read, { signal }))
        await visitNativeWebField(store, field, { signal, onResource });
    if (row.stylesheet) await visitNativeWebField(store, row.stylesheet, { signal, onResource });
  }
  for await (const { value: row } of logicalRangeRows(value.parts, read, { signal })) {
    await visitNativeWebField(store, row.field, { signal, onResource });
    if (!(await store.get(row.part.body))) throw unavailable();
    await onResource?.(row.part.body);
  }
  for await (const _ of logicalRangeRows(value.coordinates, read, { signal })) {
    /* source-local placement fields */
  }
}
