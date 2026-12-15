import { readerRecordResource } from "../../navigation/navigation-protocol.mjs";
import { readerSymbolName, READER_NAME_ABI } from "../../../src/shared/navigation/reader-symbol-search.mjs";

export async function packReaderNameIndex(graph, items, refs, complete) {
  if (items.length !== refs.length || typeof complete !== "boolean")
    throw Error("Invalid reader symbol catalog");
  if (items.some((item) => typeof item.name !== "string" || !item.name))
    throw Error("Reader catalog omitted actual symbol name");
  const entries = items
    .map((item, at) => [
      readerSymbolName(item.name).slice(0, 256) + "\0" + String(at).padStart(10, "0"),
      refs[at],
    ])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const node = async (values) => {
    const bounds = {
      abi: READER_NAME_ABI,
      lower: values[0]?.[0] ?? "",
      upper: values.at(-1)?.[0] ?? "",
      count: values.length,
      complete,
    };
    if (values.length <= 64)
      return {
        ref: await graph.put(
          "table",
          { entries: values, resources: "reader-records/1", search: bounds },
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
        { children: Object.fromEntries(children), search: { ...bounds, children: ranges } },
        children.map(([, ref]) => ref),
      ),
      ...bounds,
    };
  };
  return (await node(entries)).ref;
}
