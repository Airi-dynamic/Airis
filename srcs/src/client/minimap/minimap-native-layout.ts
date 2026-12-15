import { MinimapLayoutIndex } from "./tiles/minimap-layout-index.mjs";
import type { Row } from "./minimap-runtime-contract";

/**
 * An unloaded shard occupies an estimate in the article. Its mounted mirror
 * has a real height, sometimes with quite different line breaks. Share the
 * row order and authored gaps, but let each surface own its vertical layout.
 * Remember numbers only. Leaving the camera can still release the mirror DOM.
 */
export class NativeMinimapLayout {
  readonly index = new MinimapLayoutIndex([]);
  private heights = new WeakMap<HTMLElement, number>();

  reset() {
    this.heights = new WeakMap();
  }

  reconcile(source: MinimapLayoutIndex) {
    this.index.reconcile(
      source.rows.map((row: Row) => ({
        ...row,
        height: row.height && (this.heights.get(row.root) ?? row.height),
      })),
    );
  }

  update(row: Row) {
    const height = row.height && (this.heights.get(row.root) ?? row.height);
    this.index.update(row.id, height, row.gap);
  }

  forget(row: Row) {
    if (this.heights.delete(row.root)) this.update(row);
  }

  measure(row: Row, height: number): boolean {
    const i = this.index.byId.get(row.id);
    if (i === undefined || this.index.rows[i].root !== row.root || !(height > 0)) return false;
    this.heights.set(row.root, height);
    return !!this.index.rows[i].height && this.index.update(row.id, height);
  }
}

// Preserve a position within a row, including its actual preceding margin.
// The last row can be followed by article padding outside the flow index.
export function projectMinimapPosition(
  source: MinimapLayoutIndex,
  target: MinimapLayoutIndex,
  y: number,
): number {
  if (y >= source.total) return target.total + y - source.total;
  const i = source.at(y);
  if (i < 0) return y;
  const offset = y - source.top(i);
  const height = source.rows[i].height;
  return target.top(i) + (offset <= 0 || !height ? offset : (offset * target.rows[i].height) / height);
}
