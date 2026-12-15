import type { LogicalRangeRef, LogicalRangePage } from "./logical-range";
import { writeLogicalStatePage } from "./state/logical-state-store";

type Row<T> = { value: T; extent: number };
type Leaf<T> = { version: 1; kind: "logical-range"; count: number; extent: number; rows: Row<T>[] };
type Options<T> = {
  write?: typeof writeLogicalStatePage;
  pageRows?: number;
  pageBytes?: number;
  writeLeaf?: (page: Leaf<T>, signal: AbortSignal) => Promise<LogicalRangeRef>;
};

/** Local projections use the published range grammar and a bounded frontier.
 * Search results may contain every row; their completed pages live in the
 * local CAS rather than an ever-growing browser array. A progress snapshot
 * never seals a partial leaf, so repeated progress cannot form a deep chain.
 * Callers await only page flushes, rather than one Promise per logical row. */
export function createLogicalRangeBuilder<T>(
  signal: AbortSignal,
  { pageRows = 32, pageBytes = Infinity, writeLeaf, write = writeLogicalStatePage }: Options<T> = {},
) {
  const levels: LogicalRangeRef[][] = [];
  let rows: Row<T>[] = [],
    bytes = 0;
  const leaf = async (entries: Row<T>[]) => {
    const page: Leaf<T> = {
      version: 1,
      kind: "logical-range",
      count: entries.length,
      extent: entries.reduce((sum, entry) => sum + entry.extent, 0),
      rows: entries,
    };
    const ref = await (writeLeaf ? writeLeaf(page, signal) : write(page, signal));
    if (ref.count !== page.count || ref.extent !== page.extent) throw Error("逻辑叶编码改变了范围计数");
    return ref;
  };
  const branch = (children: LogicalRangeRef[]) =>
    write<T>(
      {
        version: 1,
        kind: "logical-range",
        count: children.reduce((sum, child) => sum + child.count, 0),
        extent: children.reduce((sum, child) => sum + child.extent, 0),
        children,
      },
      signal,
    );
  const push = (ref: LogicalRangeRef, level = 0): Promise<void> | undefined => {
    const pending = (levels[level] ??= []);
    pending.push(ref);
    if (pending.length < 32) return;
    levels[level] = [];
    return branch(pending).then((parent) => push(parent, level + 1));
  };
  const flush = () => {
    const completed = rows;
    rows = [];
    bytes = 0;
    return leaf(completed).then((ref) => push(ref));
  };
  return {
    append(row: Row<T>): Promise<void> | undefined {
      signal.throwIfAborted();
      // UTF-8 uses at most three bytes per serialized UTF-16 code unit. This
      // bounds a normal leaf without changing legal oversized single records.
      const size = Number.isFinite(pageBytes) ? JSON.stringify(row).length * 3 : 0;
      if (rows.length && bytes + size > pageBytes) {
        const pending = flush();
        rows.push(row);
        bytes = size;
        return pending;
      }
      rows.push(row);
      bytes += size;
      if (rows.length >= pageRows || bytes >= pageBytes) return flush();
    },
    async snapshot(last?: Row<T>): Promise<LogicalRangeRef> {
      signal.throwIfAborted();
      const tail = last ? [...rows, last] : rows;
      let carry = tail.length ? await leaf(tail) : null;
      for (const level of levels) {
        const children = carry ? [...level, carry] : level;
        carry = children.length === 1 ? children[0] : children.length ? await branch(children) : null;
      }
      return carry ?? leaf([]);
    },
  };
}

export async function buildLogicalRange<T>(
  rows: AsyncIterable<Row<T>>,
  signal: AbortSignal,
  write: typeof writeLogicalStatePage = writeLogicalStatePage,
): Promise<LogicalRangeRef> {
  const builder = createLogicalRangeBuilder<T>(signal, { write });
  for await (const row of rows) {
    const pending = builder.append(row);
    if (pending) await pending;
  }
  return builder.snapshot();
}

/** Uniform pages are content-addressed and shared across equal-length runs. */
export function uniformLogicalUnitWriter(
  write: (page: LogicalRangePage<null>) => Promise<LogicalRangeRef>,
  signal: AbortSignal,
) {
  const known = new Map<string, LogicalRangeRef>();
  const uniform = async (count: number, visible: boolean): Promise<LogicalRangeRef> => {
    signal.throwIfAborted();
    const key = `${count}:${visible}`,
      existing = known.get(key);
    if (existing) return existing;
    let page: LogicalRangePage<null>;
    if (count <= 32)
      page = {
        version: 1,
        kind: "logical-range",
        count,
        extent: visible ? count : 0,
        rows: Array.from({ length: count }, () => ({ value: null, extent: Number(visible) })),
      };
    else {
      let size = 32;
      while (size * 32 < count) size *= 32;
      const children: LogicalRangeRef[] = [];
      for (let at = 0; at < count; at += size)
        children.push(await uniform(Math.min(size, count - at), visible));
      page = { version: 1, kind: "logical-range", count, extent: visible ? count : 0, children };
    }
    const result = await write(page);
    known.set(key, result);
    return result;
  };
  return uniform;
}
