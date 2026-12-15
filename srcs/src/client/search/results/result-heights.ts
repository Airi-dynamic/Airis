/** Compact variable-height offsets for occurrence windows, without one DOM row
 * or object per match. Only visited rows replace the initial height estimate. */
// Search occurrence counts may exceed signed 32-bit coordinates. Keep the
// Fenwick traversal arithmetic valid without truncating its high bits.
const lowBit = (value: number): number => {
  const low = value % 4294967296;
  return low ? (low & -low) >>> 0 : 4294967296 * lowBit(value / 4294967296);
};
export class ResultHeights {
  private tree = new Map<number, number>();
  private measured = new Map<number, number>();
  constructor(
    readonly size: number,
    readonly estimate: number,
  ) {}
  height(index: number) {
    return this.measured.get(index) ?? this.estimate;
  }
  prefix(end: number) {
    let total = end * this.estimate;
    for (let i = end; i > 0; i -= lowBit(i)) total += this.tree.get(i) ?? 0;
    return total;
  }
  between(from: number, until: number) {
    return this.prefix(until) - this.prefix(from);
  }
  set(index: number, height: number) {
    if (!Number.isFinite(height) || height <= 0) return false;
    const change = height - this.height(index);
    if (Math.abs(change) < 1 / 64) return false;
    this.measured.set(index, height);
    for (let i = index + 1; i <= this.size; i += lowBit(i)) {
      const next = (this.tree.get(i) ?? 0) + change;
      if (next === 0) this.tree.delete(i);
      else this.tree.set(i, next);
    }
    return true;
  }
  indexAt(offset: number, from: number, until: number) {
    let lo = from,
      hi = until - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (this.prefix(mid) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}
