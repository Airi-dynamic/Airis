import { readerRecordResource } from "../../navigation/navigation-protocol.mjs";
import { INLAY_RANGE_ABI, inlayRangeKey } from "../../../src/shared/navigation/reader-inlay-range.mjs";

export async function packReaderInlayRange(graph, items, refs) {
  if (
    items.length !== refs.length ||
    items.some((item) => !Number.isSafeInteger(item.offset) || item.offset < 0)
  )
    throw Error("Invalid inlay hint byte position");
  const entries = items
    .map((item, at) => [inlayRangeKey(item.offset, at), refs[at]])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  async function node(values) {
    const bounds = {
      abi: INLAY_RANGE_ABI,
      lower: values[0]?.[0] ?? "",
      upper: values.at(-1)?.[0] ?? "",
      count: values.length,
    };
    if (values.length <= 64)
      return {
        ref: await graph.put(
          "table",
          { entries: values, resources: "reader-records/1", inlayRange: bounds },
          values.map(([, ref]) => readerRecordResource(ref)),
        ),
        ...bounds,
      };
    const width = Math.ceil(values.length / 16),
      children = [],
      ranges = [];
    for (let at = 0; at < values.length; at += width) {
      const child = await node(values.slice(at, at + width)),
        key = String(children.length);
      children.push([key, child.ref]);
      ranges.push({ key, lower: child.lower, upper: child.upper, count: child.count });
    }
    return {
      ref: await graph.put(
        "table",
        { children: Object.fromEntries(children), inlayRange: { ...bounds, children: ranges } },
        children.map(([, ref]) => ref),
      ),
      ...bounds,
    };
  }
  return (await node(entries)).ref;
}
