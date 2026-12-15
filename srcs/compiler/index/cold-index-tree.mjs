import { IndexTreeOperation } from "../../src/shared/search/index-tree.mjs";

/** Build the ordinary tree from a complete, unique insertion set. An array
 * belongs to this operation and is consumed in place. */
export async function buildColdIndexTree(tree, insertions, valueCodec) {
  const operation = new IndexTreeOperation(tree.store, tree.limits, tree.codec, tree.options);
  operation.begin(null);
  const rows = Array.isArray(insertions) ? insertions : [...insertions];
  rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (let at = 0; at < rows.length; at++) {
    const [key, value] = rows[at],
      raw = valueCodec.canonical(value),
      size = tree.codec.byteLength(raw);
    // Inline rows already own their final bytes in the containing tree page.
    // Hand them to the tree in persisted form so the builder does not intern
    // each value and allocate a second row merely to discard that first copy.
    rows[at] =
      size <= tree.limits.inlineBytes
        ? { key, size, value: "~" + raw, inline: raw }
        : { key, size, value: tree.codec.digest(raw), raw };
    operation.stats.valuesPreencoded++;
  }
  const root = await operation.build(rows);
  return { root: root ? { layout: operation.layout, ...root } : null };
}
