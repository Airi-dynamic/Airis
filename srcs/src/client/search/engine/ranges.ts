import type { SearchHit, SearchResult } from "./types";

const packed = new WeakMap<Array<[number, number]>, Uint32Array>();
/** Global sessions retain every occurrence while only projecting a small window. */
export function compactHitRanges(ranges: Array<[number, number]>) {
  if (ranges.length <= 12) return { ranges };
  let data = packed.get(ranges);
  if (!data) {
    data = new Uint32Array(ranges.length * 2);
    ranges.forEach(([from, to], i) => {
      data![i * 2] = from;
      data![i * 2 + 1] = to;
    });
    packed.set(ranges, data);
  }
  return { ranges: [], packedRanges: data };
}

/** Most page matches never enter the viewport. Keep their Worker offsets
 * compact, allocating ordinary DOM-compatible pairs only when actually used. */
export const hitRangeCount = (hit: Pick<SearchHit, "ranges" | "packedRanges">): number =>
  hit.packedRanges ? hit.packedRanges.length / 2 : hit.ranges.length;

export function hitRangeAt(hit: Pick<SearchHit, "ranges" | "packedRanges">, index: number): [number, number] {
  const packed = hit.packedRanges;
  return packed ? [packed[index * 2], packed[index * 2 + 1]] : hit.ranges[index];
}

export function* hitRanges(hit: SearchHit): Generator<[number, number]> {
  if (hit.packedRanges) {
    for (let at = 0; at < hit.packedRanges.length; at += 2)
      yield [hit.packedRanges[at], hit.packedRanges[at + 1]];
  } else yield* hit.ranges;
}

/** Clone one buffer across the Worker boundary instead of hundreds of thousands
 * of pair arrays or a separate typed-array object for every matching segment. */
export function hydratePageRanges(result: SearchResult): void {
  const data = result.pageRangeData;
  if (!data) return;
  for (const hit of result.hits)
    if (hit.rangeOffset !== undefined && hit.rangeLength !== undefined)
      hit.packedRanges = data.subarray(hit.rangeOffset, hit.rangeOffset + hit.rangeLength);
  result.pageRangeData = undefined;
}
