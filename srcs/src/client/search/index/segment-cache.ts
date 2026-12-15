import { PUBLIC_CONFIG } from "../../../shared/public-config";
import type { SearchHit, Segment } from "../engine/types";

const sameList = <T>(a?: T[], b?: T[]) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((value, index) => value === b[index]));
const same = (a: Segment, b: Segment) =>
  a.id === b.id &&
  a.txt === b.txt &&
  a.folded === b.folded &&
  JSON.stringify(a.folds) === JSON.stringify(b.folds) &&
  a.flow?.key === b.flow?.key &&
  a.flow?.count === b.flow?.count &&
  a.flow?.from === b.flow?.from &&
  a.slug === b.slug &&
  a.d === b.d &&
  a.o === b.o &&
  a.kind === b.kind &&
  a.source === b.source &&
  a.role === b.role &&
  a.title === b.title &&
  JSON.stringify(a.sectionPath) === JSON.stringify(b.sectionPath) &&
  sameList(a.a, b.a) &&
  sameList(a.crumb, b.crumb);
const sizeOf = (segment: Segment) =>
  Object.values(segment).reduce<number>(
    (sum, value) =>
      sum +
      (typeof value === "string"
        ? value.length * 2
        : Array.isArray(value)
          ? value.reduce((sum, item) => sum + (typeof item === "string" ? item.length * 2 : 8), 0)
          : 8),
    128 +
      (segment.folds ? JSON.stringify(segment.folds).length * 2 + 128 : 0) +
      (segment.flow ? segment.flow.key.length * 2 + 32 + (segment.flow.from === undefined ? 0 : 8) : 0) +
      (segment.sectionPath ? JSON.stringify(segment.sectionPath).length * 2 : 0),
  );

/** Both sides consume the same ordered messages and touch the same small LRU.
 * Eviction makes the next delivery carry its locator again; neither side keeps
 * an all-ever-seen segment table. Even cancelled messages advance this cache
 * while they still belong to the accepted corpus version. */
export class PageSegmentCache {
  private entries = new Map<string, { value: Segment; bytes: number }>();
  private bytes = 0;
  private maximum = Math.min(4 * 1024 ** 2, PUBLIC_CONFIG.reader.search.memoryBytes / 8);
  clear() {
    this.entries.clear();
    this.bytes = 0;
  }
  private get(id: string) {
    const entry = this.entries.get(id);
    if (entry) {
      this.entries.delete(id);
      this.entries.set(id, entry);
    }
    return entry?.value;
  }
  private set(value: Segment) {
    const previous = this.entries.get(value.id);
    if (previous) this.bytes -= previous.bytes;
    this.entries.delete(value.id);
    const bytes = sizeOf(value);
    if (bytes > this.maximum) return;
    this.entries.set(value.id, { value, bytes });
    this.bytes += bytes;
    while (this.bytes > this.maximum) {
      const first = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(first)!.bytes;
      this.entries.delete(first);
    }
  }
  compact(hits: SearchHit[]): SearchHit[] {
    return hits.map((hit) => {
      if (!hit.segment) return hit;
      const previous = this.get(hit.id);
      if (previous && same(previous, hit.segment)) {
        const { segment: _segment, ...compact } = hit;
        return compact;
      }
      this.set(hit.segment);
      return hit;
    });
  }
  hydrate(hits: SearchHit[]) {
    for (const hit of hits) {
      if (hit.segment) this.set(hit.segment);
      else hit.segment = this.get(hit.id);
    }
  }
}
