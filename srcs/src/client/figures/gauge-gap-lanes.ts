import { LogicalStateWorkspace } from "../logical/state/logical-state-store";
import { logicalDirectoryCache } from "../logical/logical-range";

type Summary = { maximum: number; left?: number; right?: number };
type WorkKey = Parameters<LogicalStateWorkspace["put"]>[0];
type Gap = {
  left: number;
  right: number;
  leftRank: number;
  rightRank: number;
  leftOccupied?: boolean;
  rightOccupied?: boolean;
  active: boolean;
};
type Placement = { lane: number; left: number; score: number; rank: number; gap: number; bounds: Gap };
type GapRow = { id: number; value: Gap };

/** A producer-owned gap directory. The summary tree finds eligible lanes
 * without scanning full ones; each visited lane streams its original gaps.
 * Mutable work pages and the shared byte budget own the data, never a growing
 * resident lane/interval array. Candidate cost and authored ties stay exact. */
export class GaugeGapLanes {
  private root?: number;
  private capacity = 1;
  private nextSummary = 0;
  private nextGap = 0;
  private ordinal = 0;
  count = 0;

  constructor(
    private store: LogicalStateWorkspace,
    private table: string,
    private width: number,
    private signal: AbortSignal,
  ) {}

  private cacheKey(key: WorkKey) {
    return JSON.stringify(["gauge-gap", this.store.namespace, this.table, ...key]);
  }
  private async read<T>(key: WorkKey): Promise<T | undefined> {
    this.signal.throwIfAborted();
    const id = this.cacheKey(key),
      known = logicalDirectoryCache.getValue<T>(id);
    if (known !== undefined) return known;
    const value = await this.store.read<T>([this.table, ...key], this.signal);
    if (value !== undefined)
      logicalDirectoryCache.putValue(id, value, (id.length + JSON.stringify(value).length) * 2);
    return value;
  }
  private async put(key: WorkKey, value: unknown): Promise<void> {
    await this.store.put([this.table, ...key], value, this.signal);
    if (key[0] === "gap") {
      const lane = key[1] as number,
        id = key[2] as number,
        cache = this.cacheKey(["lane", lane]),
        known = logicalDirectoryCache.getValue<GapRow[] | null>(cache);
      if (known) {
        const rows = known.filter((row) => row.id !== id),
          gap = value as Gap;
        if (gap.active) rows.push({ id, value: gap });
        this.remember(lane, rows);
      }
      return;
    }
    const id = this.cacheKey(key);
    logicalDirectoryCache.putValue(id, value, (id.length + JSON.stringify(value).length) * 2);
  }
  private remember(lane: number, rows: GapRow[] | null): void {
    const key = this.cacheKey(["lane", lane]),
      bytes = (key.length + JSON.stringify(rows).length) * 2;
    // The same fixed row/byte frontier as the owning work writer. Larger
    // lanes remain complete streamed directories, never truncated records.
    if (rows && (rows.length > 64 || bytes > 65536)) rows = null;
    logicalDirectoryCache.putValue(key, rows, rows ? bytes : key.length * 2 + 8);
  }
  private async summary(id?: number): Promise<Summary> {
    return id === undefined ? { maximum: -Infinity } : (await this.read<Summary>(["summary", id]))!;
  }
  private async update(lane: number, maximum: number): Promise<void> {
    if (this.root === undefined) {
      this.root = this.nextSummary++;
      await this.put(["summary", this.root], { maximum: 0 });
    }
    if (lane === this.capacity) {
      const left = this.root,
        prior = await this.summary(left);
      this.root = this.nextSummary++;
      this.capacity *= 2;
      await this.put(["summary", this.root], { maximum: prior.maximum, left });
    }
    const path: { id: number; row: Summary; right: boolean }[] = [];
    let id = this.root,
      from = 0,
      span = this.capacity;
    while (span > 1) {
      const row = await this.summary(id),
        half = span / 2,
        right = lane >= from + half;
      path.push({ id, row, right });
      const child = right ? row.right : row.left;
      id = child ?? this.nextSummary++;
      if (child === undefined) await this.put(["summary", id], { maximum: 0 });
      if (right) from += half;
      span = half;
    }
    await this.put(["summary", id], { maximum });
    while (path.length) {
      const parent = path.pop()!,
        row = { ...parent.row, [parent.right ? "right" : "left"]: id };
      row.maximum = Math.max((await this.summary(row.left)).maximum, (await this.summary(row.right)).maximum);
      id = parent.id;
      await this.put(["summary", id], row);
    }
  }
  private async nextLane(width: number, start: number): Promise<number | undefined> {
    if (this.root === undefined) return;
    const stack = [{ id: this.root, from: 0, span: this.capacity }];
    while (stack.length) {
      const current = stack.pop()!;
      if (current.from >= this.count || current.from + current.span <= start) continue;
      const row = await this.summary(current.id);
      if (row.maximum < width) continue;
      if (current.span === 1) return current.from;
      const half = current.span / 2;
      if (row.right !== undefined) stack.push({ id: row.right, from: current.from + half, span: half });
      if (row.left !== undefined) stack.push({ id: row.left, from: current.from, span: half });
    }
  }
  private async *gaps(lane: number) {
    this.signal.throwIfAborted();
    const known = logicalDirectoryCache.getValue<GapRow[] | null>(this.cacheKey(["lane", lane]));
    if (known) {
      yield* known;
      return;
    }
    let rows: GapRow[] | null = [],
      bytes = 0;
    for await (const { key, value } of this.store.entries<Gap>([this.table, "gap", lane], this.signal)) {
      if (!value.active) continue;
      const row = { id: key.at(-1) as number, value };
      if (rows) {
        bytes += JSON.stringify(row).length * 2;
        if (rows.length === 64 || bytes > 65536) rows = null;
        else rows.push(row);
      }
      yield row;
    }
    this.remember(lane, rows);
  }
  private empty(): Gap {
    return { left: 0, right: this.width, leftRank: -1, rightRank: -1, active: true };
  }
  private async occupy(placement: Placement, width: number): Promise<{ lane: number; left: number }> {
    const { lane, left, gap, bounds } = placement;
    if (lane === this.count) this.count++;
    const rank = this.ordinal++ * 2,
      before: Gap = {
        ...bounds,
        right: left,
        rightRank: rank + 1,
        rightOccupied: true,
        active: left >= bounds.left,
      },
      after: Gap = {
        ...bounds,
        left: left + width,
        leftRank: rank,
        leftOccupied: true,
        active: left + width <= bounds.right,
      };
    await this.put(["gap", lane, gap < 0 ? this.nextGap++ : gap], before);
    if (after.active) await this.put(["gap", lane, this.nextGap++], after);
    let maximum = -1;
    for await (const { value } of this.gaps(lane)) maximum = Math.max(maximum, this.available(value));
    await this.update(lane, maximum);
    return { lane, left };
  }

  private fits(bounds: Gap, left: number, width: number) {
    return (
      (!bounds.leftOccupied || left >= bounds.left + 12) &&
      (!bounds.rightOccupied || left + width + 12 <= bounds.right)
    );
  }

  /** Native measurements use ceil CSS-pixel widths. Find the largest such
   * footprint with the original additions and clamp boundary; subtracting
   * the margins could reject a valid floating-point boundary candidate. */
  private available(bounds: Gap): number {
    const left = bounds.leftOccupied ? bounds.left + 12 : 0,
      fits = (width: number) =>
        left <= this.width - width && (!bounds.rightOccupied || left + width + 12 <= bounds.right);
    if (!fits(0)) return -1;
    let low = 0,
      high = this.width;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(middle)) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  /** Each free gap retains the original ideal/right/left candidates and their
   * neighboring occupied edges, including floating-point boundary arithmetic. */
  async place(ideal: number, width: number, penalty: number): Promise<{ lane: number; left: number }> {
    const desired = Math.min(this.width - width, Math.max(0, ideal - width / 2));
    let best: Placement = {
      lane: this.count,
      left: desired,
      score: Math.abs(desired + width / 2 - ideal) + this.count * penalty,
      rank: -1,
      gap: -1,
      bounds: this.empty(),
    };
    for (let start = 0; ;) {
      const lane = await this.nextLane(width, start);
      if (lane === undefined || lane * penalty > best.score) break;
      for await (const { id: gap, value: bounds } of this.gaps(lane)) {
        const candidates = [[desired, -1]];
        if (bounds.leftOccupied)
          candidates.push([Math.min(this.width - width, Math.max(0, bounds.left + 12)), bounds.leftRank]);
        if (bounds.rightOccupied)
          candidates.push([
            Math.min(this.width - width, Math.max(0, bounds.right - 12 - width)),
            bounds.rightRank,
          ]);
        for (const [left, rank] of candidates) {
          if (!this.fits(bounds, left, width)) continue;
          const score = Math.abs(left + width / 2 - ideal) + lane * penalty;
          if (
            score < best.score ||
            (score === best.score && (lane < best.lane || (lane === best.lane && rank < best.rank)))
          )
            best = { lane, left, score, rank, gap, bounds };
        }
      }
      start = lane + 1;
    }
    return this.occupy(best, width);
  }

  /** Span labels keep their original fixed horizontal position and select
   * the earliest lane whose actual free gap contains that whole interval. */
  async fixed(left: number, width: number): Promise<{ lane: number; left: number }> {
    for (let start = 0; ;) {
      const lane = await this.nextLane(width, start);
      if (lane === undefined) break;
      for await (const { id: gap, value: bounds } of this.gaps(lane))
        if (this.fits(bounds, left, width))
          return this.occupy({ lane, left, score: 0, rank: -1, gap, bounds }, width);
      start = lane + 1;
    }
    return this.occupy({ lane: this.count, left, score: 0, rank: -1, gap: -1, bounds: this.empty() }, width);
  }
}
