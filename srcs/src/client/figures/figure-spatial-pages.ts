import { LogicalRange, type LogicalRangeRef } from "../logical/logical-range";
import { buildLogicalRange } from "../logical/logical-range-build";
import {
  LogicalStatePageWriter,
  LogicalStateSpool,
  readLogicalStatePage,
  writeLogicalStatePage,
} from "../logical/state/logical-state-store";

export type FigureBox = { x: number; y: number; width: number; height: number };
type Branch = { box: FigureBox; reference: LogicalRangeRef };
type Leaf = { box: FigureBox; value: number };
type SpatialRow = (Leaf & { leaf: true }) | (Branch & { leaf: false });
export type FigureSpatialSnapshot = {
  version: 1;
  root: Branch;
  records: LogicalRangeRef;
};
const touches = (a: FigureBox, b: FigureBox) =>
  a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;

const spread16 = (value: number): number => {
  let next = value & 0xffff;
  next = (next | (next << 8)) & 0x00ff00ff;
  next = (next | (next << 4)) & 0x0f0f0f0f;
  next = (next | (next << 2)) & 0x33333333;
  return ((next | (next << 1)) & 0x55555555) >>> 0;
};
// Quantization selects packing order only. Every stored box and intersection
// remains the original geometry, including degenerate or cross-region routes.
const spatialOrder = (box: FigureBox, bounds: FigureBox): number => {
  const axis = (position: number, start: number, length: number) =>
    Math.round(Math.max(0, Math.min(1, length > 0 ? (position - start) / length : 0.5)) * 0x3ffffff);
  const x = axis(box.x + box.width / 2, bounds.x, bounds.width),
    y = axis(box.y + box.height / 2, bounds.y, bounds.height);
  return (
    (spread16(x >>> 16) + 2 * spread16(y >>> 16)) * 0x100000000 +
    spread16(x & 0xffff) +
    2 * spread16(y & 0xffff)
  );
};

/** Both new sorted leaves and a merge of existing Morton runs enter the same
 * bounded directory builder. Native boxes are never quantized for queries. */
async function packSpatialRows(
  input: AsyncIterable<Leaf>,
  signal: AbortSignal,
  write: typeof writeLogicalStatePage,
): Promise<Branch> {
  const levels: SpatialRow[][] = [];
  const page = async (rows: SpatialRow[]): Promise<Branch> => {
    signal.throwIfAborted();
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    for (const { box } of rows) {
      left = Math.min(left, box.x);
      top = Math.min(top, box.y);
      right = Math.max(right, box.x + box.width);
      bottom = Math.max(bottom, box.y + box.height);
    }
    const reference = await write(
      {
        version: 1,
        kind: "logical-range",
        count: rows.length,
        extent: rows.length,
        rows: rows.map((row) => ({ value: row, extent: 1 })),
      },
      signal,
    );
    return {
      box: rows.length
        ? { x: left, y: top, width: right - left, height: bottom - top }
        : { x: 0, y: 0, width: 0, height: 0 },
      reference,
    };
  };
  const flush = async (level: number): Promise<void> => {
    const rows = levels[level];
    levels[level] = [];
    await push(level + 1, { ...(await page(rows)), leaf: false });
  };
  const push = async (level: number, row: SpatialRow): Promise<void> => {
    const rows = (levels[level] ??= []);
    rows.push(row);
    if (rows.length === 16) await flush(level);
  };
  for await (const row of input) await push(0, { ...row, leaf: true });
  for (let level = 0; level < levels.length; level++) {
    const rows = levels[level];
    if (!rows.length) continue;
    const higher = levels.slice(level + 1).some((rows) => rows.length);
    if (!higher) return level && rows.length === 1 ? (rows[0] as Branch) : page(rows);
    await flush(level);
  }
  return page([]);
}

/** Domain rows and spatial summaries use the same immutable logical pages.
 * Multiple segments refer to one geometry record. A temporary ordered spool
 * and fixed page frontiers replace the full resident construction tree. Only
 * query paths, the budgeted caches and actual camera output remain resident. */
export class FigureSpatialPages<T> {
  private constructor(
    private root: Branch,
    private records: LogicalRange<T>,
    private order?: FigureBox,
  ) {}
  get identity(): string {
    return this.records.root.digest;
  }
  snapshot(): FigureSpatialSnapshot {
    return { version: 1, root: this.root, records: this.records.root };
  }
  static restore<T>(value: FigureSpatialSnapshot): FigureSpatialPages<T> {
    return new FigureSpatialPages(
      value.root,
      new LogicalRange<T>(value.records, undefined, undefined, null, readLogicalStatePage),
    );
  }

  static async build<T>(
    input: AsyncIterable<{ value: T; boxes: Iterable<FigureBox>; extent?: number }>,
    signal: AbortSignal,
    bounds: FigureBox,
    workspace?: string,
  ): Promise<FigureSpatialPages<T>> {
    const spool = new LogicalStateSpool<Leaf>(workspace),
      writer = new LogicalStatePageWriter();
    const rows = async function* () {
      let ordinal = 0;
      for await (const row of input) {
        signal.throwIfAborted();
        for (const box of row.boxes)
          await spool.append(spatialOrder(box, bounds), { box, value: ordinal }, signal);
        ordinal++;
        yield { value: row.value, extent: row.extent ?? 1 };
      }
    };
    try {
      const records = new LogicalRange<T>(
        await buildLogicalRange(rows(), signal, writer.write),
        undefined,
        undefined,
        null,
        readLogicalStatePage,
      );
      const root = await packSpatialRows(spool.values(signal), signal, writer.write);
      await writer.flush(signal);
      return new FigureSpatialPages(root, records, { ...bounds });
    } finally {
      await spool.release();
    }
  }

  /** Merge two completed runs without decoding/copying every domain record
   * or sorting their leaves again. The exact packing coordinate system must
   * be known; restored/foreign runs keep the ordinary authenticated builder. */
  static async merge<T>(
    left: FigureSpatialPages<T>,
    right: FigureSpatialPages<T>,
    signal: AbortSignal,
    bounds: FigureBox,
    workspace?: string,
  ): Promise<FigureSpatialPages<T>> {
    const sameOrder = (source: FigureSpatialPages<T>) =>
      source.order &&
      source.order.x === bounds.x &&
      source.order.y === bounds.y &&
      source.order.width === bounds.width &&
      source.order.height === bounds.height;
    const writer = new LogicalStatePageWriter(),
      reference = await writer.write<T>(
        {
          version: 1,
          kind: "logical-range",
          count: left.count + right.count,
          extent: left.extent + right.extent,
          children: [left.records.root, right.records.root],
        },
        signal,
      );
    const ordered = async function* () {
      if (!sameOrder(left) || !sameOrder(right)) {
        const spool = new LogicalStateSpool<Leaf>(workspace);
        try {
          for (const [source, base] of [
            [left, 0],
            [right, left.count],
          ] as const)
            for await (const row of source.leaves(signal))
              await spool.append(
                spatialOrder(row.box, bounds),
                { box: row.box, value: row.value + base },
                signal,
              );
          yield* spool.values(signal);
        } finally {
          await spool.release();
        }
        return;
      }
      const a = left.leaves(signal),
        b = right.leaves(signal);
      try {
        let first = await a.next(),
          second = await b.next();
        while (!first.done || !second.done) {
          signal.throwIfAborted();
          if (
            second.done ||
            (!first.done && spatialOrder(first.value.box, bounds) <= spatialOrder(second.value.box, bounds))
          ) {
            yield first.value!;
            first = await a.next();
          } else {
            yield { ...second.value!, value: second.value!.value + left.count };
            second = await b.next();
          }
        }
      } finally {
        await a.return(undefined);
        await b.return(undefined);
      }
    };
    const root = await packSpatialRows(ordered(), signal, writer.write);
    await writer.flush(signal);
    return new FigureSpatialPages(
      root,
      new LogicalRange<T>(reference, undefined, undefined, null, readLogicalStatePage),
      { ...bounds },
    );
  }

  private async *leaves(signal: AbortSignal): AsyncGenerator<Leaf> {
    const visit = async function* (branch: Branch): AsyncGenerator<Leaf> {
      const range = new LogicalRange<SpatialRow>(
        branch.reference,
        undefined,
        undefined,
        null,
        readLogicalStatePage,
      );
      for await (const { value: row } of range.range(0, range.root.count, signal)) {
        if (row.leaf) yield { box: row.box, value: row.value };
        else yield* visit(row);
      }
    };
    yield* visit(this.root);
  }
  get(ordinal: number, signal: AbortSignal): Promise<T> {
    return this.records.get(ordinal, signal);
  }
  get extent(): number {
    return this.records.root.extent;
  }
  get count(): number {
    return this.records.root.count;
  }
  get bounds(): FigureBox {
    return this.root.box;
  }
  locate(position: number, signal: AbortSignal) {
    return this.records.locate(position, signal);
  }
  async *all(signal: AbortSignal) {
    yield* this.records.range(0, this.records.root.count, signal);
  }
  /** A bounded candidate set shares each spatial descent. Boolean queries keep
   * only one result bit per candidate, even for coincident authored records. */
  async intersectsMany(
    boxes: (FigureBox | null)[],
    signal: AbortSignal,
    intersects: (value: T, candidate: number) => boolean,
    intersectsBounds?: (box: FigureBox, candidate: number) => boolean | undefined,
  ): Promise<boolean[]> {
    const records = this.records;
    return this.matchMany(boxes, signal, async (row, candidates) => {
      const matches: number[] = [],
        unresolved: number[] = [];
      for (const at of candidates) {
        const match = intersectsBounds?.(row.box, at);
        if (match === undefined) unresolved.push(at);
        else if (match) matches.push(at);
      }
      if (unresolved.length) {
        const value = await records.get(row.value, signal);
        for (const at of unresolved) if (intersects(value, at)) matches.push(at);
      }
      return matches;
    });
  }

  /** For native rectangular obstacles the leaf already is the exact shape,
   * rather than a broad-phase envelope for a richer domain record. */
  intersectsBoundsMany(
    boxes: (FigureBox | null)[],
    signal: AbortSignal,
    intersects: (box: FigureBox, candidate: number) => boolean,
  ): Promise<boolean[]> {
    return this.matchMany(boxes, signal, (row, candidates) =>
      candidates.filter((at) => intersects(row.box, at)),
    );
  }

  private async matchMany(
    boxes: (FigureBox | null)[],
    signal: AbortSignal,
    match: (row: Leaf, candidates: number[]) => number[] | Promise<number[]>,
  ): Promise<boolean[]> {
    const matches = boxes.map(() => false);
    const visit = async (branch: Branch): Promise<void> => {
      signal.throwIfAborted();
      if (!boxes.some((box, at) => box && !matches[at] && touches(branch.box, box))) return;
      const range = new LogicalRange<SpatialRow>(
        branch.reference,
        undefined,
        undefined,
        null,
        readLogicalStatePage,
      );
      for await (const { value: row } of range.range(0, range.root.count, signal)) {
        if (row.leaf) {
          const candidates = boxes.flatMap((box, at) =>
            box && !matches[at] && touches(row.box, box) ? [at] : [],
          );
          if (!candidates.length) continue;
          for (const at of await match(row, candidates)) matches[at] = true;
        } else await visit(row);
      }
    };
    await visit(this.root);
    return matches;
  }
  async *range(box: FigureBox, signal: AbortSignal, options?: { deduplicate?: boolean }): AsyncGenerator<T> {
    const seen = options?.deduplicate === false ? null : new Set<number>(),
      records = this.records;
    const visit = async function* (branch: Branch): AsyncGenerator<T> {
      signal.throwIfAborted();
      if (!branch.box || !touches(branch.box, box)) return;
      const range = new LogicalRange<SpatialRow>(
        branch.reference,
        undefined,
        undefined,
        null,
        readLogicalStatePage,
      );
      for await (const { value: row } of range.range(0, range.root.count, signal)) {
        if (!touches(row.box, box)) continue;
        if (row.leaf) {
          if (seen?.has(row.value)) continue;
          seen?.add(row.value);
          yield await records.get(row.value, signal);
        } else yield* visit(row);
      }
    };
    yield* visit(this.root);
  }
}
