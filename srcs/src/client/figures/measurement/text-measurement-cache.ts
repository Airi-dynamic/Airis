/** Recent exact measurements only. The budget includes UTF-16 key units and
 * an entry allowance; eviction changes reuse, never accepted text or layout.
 * The caller owns the font environment and clears it when that environment
 * changes. Oversized strings are measured without constructing a cache key. */
export class TextMeasurementCache {
  private values = new Map<string, number>();
  private units = 0;
  constructor(private maximumUnits = 256 * 1024) {}
  measure(text: string, font: string, read: () => number): number {
    const units = font.length + text.length + String(text.length).length + 2 + 32;
    if (units > this.maximumUnits) return read();
    const key = `${font}|${text.length}|${text}`,
      known = this.values.get(key);
    if (known !== undefined) {
      this.values.delete(key);
      this.values.set(key, known);
      return known;
    }
    const width = read();
    this.values.set(key, width);
    this.units += units;
    while (this.units > this.maximumUnits) {
      const oldest = this.values.keys().next().value!;
      this.units -= oldest.length + 32;
      this.values.delete(oldest);
    }
    return width;
  }
  clear(): void {
    this.values.clear();
    this.units = 0;
  }
}
