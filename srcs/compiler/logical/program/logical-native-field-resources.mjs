import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../storage/logical-range-store.mjs";
import { readNativeWebField, nativeWebFieldUnavailable } from "./logical-native-field-reader.mjs";

export async function visitNativeWebField(store, reference, { signal, onResource = () => {} } = {}) {
  const value = await readNativeWebField(store, reference, signal);
  await onResource(reference.body);
  if (!(await store.get(value.body))) throw nativeWebFieldUnavailable();
  await onResource(value.body);
  const read = async (ref) => {
    const page = await readStoredLogicalRange(store, ref, signal);
    if (!ref.inline) await onResource(ref.digest);
    return page;
  };
  for (const root of [value.fields, value.tags].filter(Boolean))
    for await (const _ of logicalRangeRows(root, read, { signal })) {
      /* The typed source owns its compiled lexical field directory. */
    }
}
