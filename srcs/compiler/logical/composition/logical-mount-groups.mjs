import { logicalRangeRefValid, logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../storage/logical-range-store.mjs";
import { logicalOutputEntries } from "../storage/logical-output-entries.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/** Private transport hints for a complete local reading owner. `key` is the
 * actual layout row key; `root` retains the standalone contribution descriptor.
 * The resource directory excludes shared ancestor paths and page-wide products. */
export async function* logicalMountGroupRows(store, reference, signal) {
  if (!reference) return;
  for await (const { value } of logicalRangeRows(
    reference,
    (ref) => readStoredLogicalRange(store, ref, signal),
    { signal },
  )) {
    if (
      !hash(value?.key) ||
      !hash(value.root) ||
      (value.document !== undefined && !hash(value.document)) ||
      !logicalRangeRefValid(value.outputs)
    )
      throw Object.assign(Error("Logical mount group is unavailable"), {
        code: "LOGICAL_RANGE_UNAVAILABLE",
      });
    yield value;
  }
}

/** Restore and ownership read only the directories here. Public payloads
 * already belong to the logical product's ordinary output closure. */
export async function visitLogicalMountGroupResources(store, reference, { signal, onOutput } = {}) {
  for await (const group of logicalMountGroupRows(store, reference, signal))
    for await (const [file, body] of logicalOutputEntries(store, group.outputs, signal))
      await onOutput?.(file, body);
}
