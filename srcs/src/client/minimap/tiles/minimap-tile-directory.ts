import {
  LogicalRange,
  LogicalRangeCache,
  type LogicalRangeRef,
  type LogicalRangePage,
} from "../../logical/logical-range";
import {
  checkLogicalRangePage,
  readInlineLogicalRange,
  logicalRangeRefValid,
} from "../../../shared/logical/logical-range.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { nativeMinimapRange } from "../capture/minimap-native-range";

export type MinimapTile = {
  digest: string;
  top: number;
  end?: number;
  height: number;
  imageTop?: number;
  imageSpan?: number;
  sourceTop?: number;
  sourceHeight?: number;
  [key: string]: unknown;
};
type Level = { divisor?: number; xDivisor?: number; tiles?: MinimapTile[]; tileDirectory?: LogicalRangeRef };
type Priority = "visible" | "prefetch";
type Job = {
  ref: LogicalRangeRef;
  range: LogicalRange<MinimapTile>;
  controller: AbortController;
  priority: Priority;
};

function arrayRange(tiles: MinimapTile[], from: number, to: number): MinimapTile[] {
  let low = 0,
    high = tiles.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2),
      tile = tiles[middle];
    if ((tile.end ?? tile.top + tile.height) < from) low = middle + 1;
    else high = middle;
  }
  const result = [];
  for (let at = low; at < tiles.length && tiles[at].top <= to; at++) result.push(tiles[at]);
  return result;
}

/** The compositor reads the prepared tree frontier synchronously. Disjoint
 * pieces of one atlas share pages, rather than cancelling each other's range
 * windows or retaining a second flattened locator table. */
export class MinimapTileDirectory {
  private cache = new LogicalRangeCache(2 * 1024 ** 2);
  private validatedInline = new WeakSet<LogicalRangeRef>();
  private queued = new Map<string, Job>();
  private pending = new Map<string, Job>();
  private failed = new Set<string>();
  private base: string;
  private view?: { profile: unknown; camera: string };
  constructor(
    private signal: AbortSignal,
    private ready: () => void,
  ) {
    const marker = document.getElementById("reading-live-layout");
    this.base = marker?.dataset.resourceBase ?? document.baseURI;
    signal.addEventListener("abort", () => this.dispose(), { once: true });
  }
  setView(
    profile: unknown,
    camera: { from: number; to: number; scale: number; width: number; height: number },
  ) {
    const key = [camera.from, camera.to, camera.scale, camera.width, camera.height, devicePixelRatio].join(
      "/",
    );
    if (this.view && this.view.profile === profile && this.view.camera === key) return;
    this.view = { profile, camera: key };
    // An installed placement can change while its immutable tile directory is
    // in flight. Keep the two started pages; only unopened camera demand is
    // superseded. Completion enters the same bounded cache for the next view.
    this.queued.clear();
    this.failed.clear();
  }
  private prepare(range: LogicalRange<MinimapTile>, ref: LogicalRangeRef, priority: Priority) {
    if (this.signal.aborted || this.failed.has(ref.digest)) return;
    const known = this.pending.get(ref.digest) ?? this.queued.get(ref.digest);
    if (known) {
      if (priority === "visible") known.priority = priority;
      return;
    }
    if (this.queued.size >= 64) {
      const disposable = [...this.queued].find(([, job]) => job.priority === "prefetch");
      if (!disposable) return;
      this.queued.delete(disposable[0]);
    }
    this.queued.set(ref.digest, { ref, range, controller: new AbortController(), priority });
    this.pump();
  }
  private pump() {
    while (!this.signal.aborted && this.pending.size < 2 && this.queued.size) {
      const [key, job] =
        [...this.queued].find(([, job]) => job.priority === "visible") ?? this.queued.entries().next().value!;
      this.queued.delete(key);
      this.pending.set(key, job);
      const signal = AbortSignal.any([this.signal, job.controller.signal]);
      void job.range
        .page(job.ref, signal)
        .then(() => {
          signal.throwIfAborted();
          this.ready();
        })
        .catch((error) => {
          if (!signal.aborted) {
            this.failed.add(key);
            console.warn("[minimap directory]", error);
          }
        })
        .finally(() => {
          if (this.pending.get(key) === job) this.pending.delete(key);
          this.pump();
        });
    }
  }
  private checkInline(ref: LogicalRangeRef) {
    if (this.validatedInline.has(ref)) return;
    readInlineLogicalRange(ref, portableIndexCodec.digest);
    this.validatedInline.add(ref);
  }
  /** Describe only the current camera's actual draw inputs. A directory root
   * binds placement and authenticated image addresses without reading pages;
   * inline roots reuse the ordinary bounded digest validation above. */
  paintIdentity(level: Level, from: number, to: number): string | null {
    if (!Number.isFinite(level.divisor) || !Number.isFinite(level.xDivisor)) return null;
    if (level.tiles) {
      const draws = [];
      for (const tile of arrayRange(level.tiles, from, to)) {
        const placement = [
          tile.top,
          tile.end ?? tile.top + tile.height,
          tile.imageTop ?? tile.top,
          tile.imageSpan ?? tile.height,
          tile.sourceTop ?? 0,
        ];
        if (
          !/^[a-f0-9]{64}$/u.test(tile.digest) ||
          placement.some((value) => !Number.isFinite(value)) ||
          (tile.sourceHeight !== undefined && !Number.isFinite(tile.sourceHeight))
        )
          return null;
        draws.push([tile.digest, ...placement, tile.sourceHeight ?? null]);
      }
      return JSON.stringify(["inline", level.divisor, level.xDivisor, draws]);
    }
    const root = level.tileDirectory;
    if (!root || !logicalRangeRefValid(root)) return null;
    if (root.inline) this.checkInline(root);
    return JSON.stringify(["directory", root.digest, root.count, root.extent, level.divisor, level.xDivisor]);
  }
  range(
    level: Level,
    from: number,
    to: number,
    prepare = false,
    priority: Priority = "visible",
  ): MinimapTile[] | null {
    if (level.tiles) return arrayRange(level.tiles, from, to);
    const root = level.tileDirectory;
    if (!root || this.signal.aborted) return null;
    from = Math.max(0, from);
    to = Math.min(root.extent, to);
    if (from >= to) return [];
    const range = nativeMinimapRange<MinimapTile>(root, { base: this.base, cache: this.cache }),
      tiles: MinimapTile[] = [],
      pending: { ref: LogicalRangeRef; start: number }[] = [{ ref: root, start: 0 }];
    let complete = true;
    while (pending.length) {
      const { ref, start } = pending.pop()!;
      if (!ref.extent || start >= to || start + ref.extent <= from) continue;
      let page: LogicalRangePage<MinimapTile> | undefined;
      if (ref.inline) {
        this.checkInline(ref);
        page = ref.inline as LogicalRangePage<MinimapTile>;
      } else page = this.cache.get<MinimapTile>(ref.digest);
      if (!page) {
        complete = false;
        if (prepare) this.prepare(range, ref, priority);
        continue;
      }
      checkLogicalRangePage(page, ref);
      let cursor = start;
      if (page.children) {
        const children = [];
        for (const child of page.children) {
          children.push({ ref: child, start: cursor });
          cursor += child.extent;
        }
        pending.push(...children.reverse());
      } else {
        for (const row of page.rows ?? []) {
          if (row.extent && cursor < to && cursor + row.extent > from) tiles.push(row.value);
          cursor += row.extent;
        }
      }
    }
    return complete ? tiles : null;
  }
  dispose() {
    this.view = undefined;
    for (const job of this.pending.values()) job.controller.abort();
    this.pending.clear();
    this.queued.clear();
    this.failed.clear();
    this.cache.clear();
  }
}
