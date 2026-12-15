/** Preserve global names while depending only on colors this block uses.
 * Older references without a palette summary keep their conservative identity. */
export function blockPaletteEntries(block, entries) {
  if (!Array.isArray(block.palette)) return entries;
  const available = new Map(entries);
  return [...new Set(block.palette)].map((rule) => {
    if (typeof rule !== "string" || !available.has(rule))
      throw Error("semantic block has an unplanned palette entry");
    return [rule, available.get(rule)];
  });
}
