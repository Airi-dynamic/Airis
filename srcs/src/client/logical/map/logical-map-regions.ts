import type { LogicalDocument } from "../logical-document";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";

export type LogicalMapRegion = {
  key: string;
  ordinal: number;
  count: number;
  from: number;
  to: number;
};

/** Every layout row is already an indivisible native unit, including complete
 * ordinary components. Apply the root-block producer's local-minimum rule to
 * 64..256 such rows, around the former 128-row capture size; its 8..64 complete
 * roots are not equivalent to these finer text/hidden rows. An insertion can
 * rejoin unchanged anchors without making a product for each small paragraph. */
export async function* logicalMapRegions(
  source: LogicalDocument,
  signal: AbortSignal,
): AsyncGenerator<LogicalMapRegion> {
  const layout = source.layout!,
    window: number[] = [];
  let keys: string[] = [],
    region: Omit<LogicalMapRegion, "key"> | undefined;
  const take = () => {
    const value = { ...region!, key: portableIndexCodec.digest(JSON.stringify(keys)) };
    keys = [];
    region = undefined;
    return value;
  };
  for await (const { value, ordinal } of layout.range(0, layout.root.count, signal)) {
    const score = parseInt(value.key.slice(0, 12), 16),
      anchor = window.length === 64 && score <= Math.min(...window);
    if (keys.length >= 256 || (keys.length >= 64 && anchor)) yield take();
    region ??= { ordinal, count: 0, from: value.from, to: value.to };
    region.count++;
    region.to = value.to;
    keys.push(value.key);
    window.push(score);
    if (window.length > 64) window.shift();
  }
  if (region) yield take();
}
