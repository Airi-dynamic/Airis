/**
 * Ordered relation rail: one column, never interleaved reading columns.
 * Inputs are already in source-node reading order. Positions stay near their
 * source where space permits; dense rails extend vertically, not horizontally.
 */
export function layoutOwnershipLabels(items, naturalHeight, gap = 8, inset = 8) {
  if (!items.length) return { centers: [], height: naturalHeight };
  const packedHeight = items.reduce((sum, item) => sum + item.height, 0) + gap * (items.length - 1);
  const height = Math.max(naturalHeight, packedHeight + inset * 2);
  const centers = [];
  let bottom = inset - gap;
  for (const item of items) {
    const center = Math.max(item.preferredY, bottom + gap + item.height / 2);
    centers.push(center);
    bottom = center + item.height / 2;
  }
  // Backward fit preserves order and gaps while avoiding unnecessary canvas
  // growth when the source rows leave enough room above a dense group.
  let nextTop = height - inset + gap;
  for (let index = items.length - 1; index >= 0; index--) {
    centers[index] = Math.min(centers[index], nextTop - gap - items[index].height / 2);
    nextTop = centers[index] - items[index].height / 2;
  }
  return { centers, height };
}
