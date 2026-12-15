import { LOGICAL_MAP_ROWS, type LogicalGeometry } from "../../logical/logical-geometry";
import { LogicalRange } from "../../logical/logical-range";
import { readLogicalStatePage } from "../../logical/state/logical-state-store";

/** Seek through the reader's authenticated uncertainty sums. A measured book
 * does not require a visit to every map group just to find its remaining work.
 * The caller must separately retain its native environment/content authority. */
export async function nextUnmeasuredMapGroup(
  geometry: LogicalGeometry,
  group: number,
  configuration: string,
  signal: AbortSignal,
): Promise<number | null> {
  const proof = geometry.measurement(),
    root = proof?.configuration === configuration ? proof.unknown : proof?.mask;
  if (!root) return group;
  const unknown = new LogicalRange<null>(root, document.baseURI, undefined, undefined, readLogicalStatePage),
    from = Math.min(root.count, group * LOGICAL_MAP_ROWS),
    before = await unknown.prefix(from, signal);
  if (before === root.extent) return null;
  return Math.floor((await unknown.locate(before, signal)).ordinal / LOGICAL_MAP_ROWS);
}
