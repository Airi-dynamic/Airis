import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import {
  logicalRangeExtent,
  logicalRangeRows,
  maskLogicalRangeBatch,
} from "../../../src/shared/logical/logical-range.mjs";

/** Close the existing geometry/ownership intersection once at its producer.
 * Hidden rows retain their original geometry behind the ordinary projection
 * mask, so later reader selections restore the same source heights. */
export async function sourceCoverageGeometry({
  store,
  geometry,
  coverage,
  emit,
  drain,
  signal,
  onProgress,
  selectionKey,
  grafts = [],
  read = (ref) => readStoredLogicalRange(store, ref, signal),
}) {
  if (geometry.count !== coverage.count) throw Error("Source coverage and geometry lengths differ");
  const reused = new Map();
  for (const graft of grafts) {
    const selected =
        selectionKey === undefined
          ? graft.sourceMembers
          : (graft.sourceMembers?.selections?.[selectionKey] ?? graft.sourceMembers?.selections?.none),
      mask = selectionKey === undefined ? selected?.coverageLayout : selected?.root,
      value = selected?.coverageGeometry;
    if (
      value &&
      value.base === graft.geometry?.digest &&
      value.mask === mask?.digest &&
      value.root.count === graft.geometry.count
    )
      reused.set(graft.layoutFrom + ":" + value.base, value.root);
  }
  const write = async (page) => {
    const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
    if (page.source) writer.appendRange(page.source, page.mask);
    else if (page.children) for (const child of page.children) writer.appendRange(child);
    else for (const row of page.rows) writer.append(row.value, row.extent);
    const root = writer.finish();
    await drain();
    return root;
  };
  const visit = async (ref, from) => {
    const result = await intersect(ref, from);
    onProgress?.({ completed: from + ref.count, total: geometry.count });
    return result;
  };
  const intersect = async (ref, from) => {
    signal?.throwIfAborted();
    const ready = reused.get(from + ":" + ref.digest);
    if (ready) return ready;
    const to = from + ref.count,
      visible = await logicalRangeExtent(coverage, read, from, to, signal);
    if (visible === ref.count) return ref;
    if (visible === 0) return write({ count: ref.count, extent: 0, source: ref, mask: "reading-projection" });
    const page = await read(ref);
    if (page.source) {
      const source = await visit(page.source, from);
      return source === page.source ? ref : write({ ...page, source });
    }
    if (page.children) {
      const children = [];
      for (const child of page.children) {
        children.push(await visit(child, from));
        from += child.count;
      }
      if (children.every((child, at) => child === page.children[at])) return ref;
      return write({ ...page, children, extent: children.reduce((sum, child) => sum + child.extent, 0) });
    }
    const changes = [];
    for await (const row of logicalRangeRows(coverage, read, { from, to, signal })) {
      if (row.value !== null || (row.extent !== 0 && row.extent !== 1))
        throw Error("Source coverage contains an invalid visibility row");
      const hidden = row.extent === 0,
        prior = changes.at(-1);
      if (prior?.hidden === hidden) prior.to = row.ordinal + 1 - from;
      else changes.push({ from: row.ordinal - from, to: row.ordinal + 1 - from, hidden });
    }
    return maskLogicalRangeBatch(ref, changes, "reading-projection", read, write, signal);
  };
  return { base: geometry.digest, mask: coverage.digest, root: await visit(geometry, 0) };
}
