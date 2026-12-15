import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../storage/logical-range-store.mjs";
import { readNativeSourceProgram } from "./logical-native-source-reader.mjs";
import { visitNativeLogicalProgram } from "../program/logical-native-program-resources.mjs";
import { visitNativeResourceDirectory } from "../../symbols/acceptance/native-resource-directory.mjs";

export async function visitNativeSourceProgram(
  store,
  reference,
  { signal, onResource, onPrepared, onProgram } = {},
) {
  const value = await readNativeSourceProgram(store, reference, signal);
  await onResource?.(reference.body);
  if (reference.locator) await onResource?.(reference.locator.result);
  const read = async (ref) => {
    const page = await readStoredLogicalRange(store, ref, signal);
    if (!ref.inline) await onResource?.(ref.digest);
    return page;
  };
  if (value.resources && value.programs && value.prepared) {
    await visitNativeResourceDirectory(store, value.resources, { signal, onResource });
    if (onProgram)
      for await (const { value: program } of logicalRangeRows(value.programs, read, { signal }))
        await onProgram(program);
    if (onPrepared)
      for await (const { value: prepared } of logicalRangeRows(value.prepared, read, { signal }))
        await onPrepared(prepared);
    return;
  }
  for await (const { value: row } of logicalRangeRows(value.nodes, read, { signal })) {
    if (row.program) {
      await visitNativeLogicalProgram(store, row.program, { signal, onResource });
      await onProgram?.(row.program);
    }
    if (row.unit) await onPrepared?.(row.unit);
  }
  for (const root of [value.groups, value.owners, value.fields, value.collisions])
    for await (const _ of logicalRangeRows(root, read, { signal })) {
      /* current source directories */
    }
}
