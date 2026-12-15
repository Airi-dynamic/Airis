/** Stable-key normalized input leaves, using the existing immutable radix tree. */
import { IndexTree } from "../../index/index-tree.mjs";
export const keyedStore = (store, onRead) => ({
  get: async (hash) => {
    const bytes = await store.read("objects", hash);
    onRead?.(bytes);
    return bytes;
  },
  put: async (bytes) => (await store.put(bytes)).hash,
});
export const keyedTree = (store, onRead) => new IndexTree(keyedStore(store, onRead));
export async function readKeyedInputRows(store, node, work) {
  if (node.kind !== "keyed" || !Number.isSafeInteger(node.records) || node.records < 0)
    throw Error("invalid keyed input node");
  const values = await keyedTree(store, (bytes) => {
      if (work && bytes) {
        work.inputPagesRead++;
        work.inputBytesRead += bytes.length;
      }
    }).entries(node.root),
    rows = [];
  const ordered = ["hovers", "occurrences"].includes(node.section),
    seen = new Set();
  if (ordered && (!Array.isArray(node.order) || new Set(node.order).size !== node.order.length))
    throw Error("invalid keyed input order");
  const order = new Map(node.order?.map((id, index) => [id, index]));
  for (const [, value] of values) {
    if (!Array.isArray(value.rows) || value.rows.some((row) => typeof row !== "string"))
      throw Error("invalid keyed input record");
    if (ordered && value.origins?.length !== value.rows.length) throw Error("missing keyed input origins");
    for (const [index, text] of value.rows.entries()) {
      const origin = ordered ? value.origins[index] : null;
      if (ordered) {
        if (
          !Array.isArray(origin) ||
          origin.length !== 2 ||
          !order.has(origin[0]) ||
          !Number.isSafeInteger(origin[1]) ||
          origin[1] < 0 ||
          seen.has(JSON.stringify(origin))
        )
          throw Error("invalid/duplicate keyed input origin");
        seen.add(JSON.stringify(origin));
      }
      rows.push({ encoded: JSON.parse(text), text, origin });
    }
  }
  if (rows.length !== node.records) throw Error("keyed input record count differs");
  // Hover tie-breaking and legacy occurrence-derived relations retain native
  // response precedence, independently of stable-key storage order.
  if (ordered)
    rows.sort((a, b) => order.get(a.origin[0]) - order.get(b.origin[0]) || a.origin[1] - b.origin[1]);
  return rows;
}
