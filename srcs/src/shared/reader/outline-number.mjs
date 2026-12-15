/** Shared hierarchical Roman labels; callers supply authored positions, so
 * numbers survive folding, virtual rows and native prose eviction. */
export function outlineNumber(path) {
  const roman = (value) => {
    let result = "";
    for (const [amount, glyph] of [
      [1000, "M"],
      [900, "CM"],
      [500, "D"],
      [400, "CD"],
      [100, "C"],
      [90, "XC"],
      [50, "L"],
      [40, "XL"],
      [10, "X"],
      [9, "IX"],
      [5, "V"],
      [4, "IV"],
      [1, "I"],
    ])
      while (value >= amount) {
        result += glyph;
        value -= amount;
      }
    return result;
  };
  return path.map(roman).join(".");
}

/** One shared numeral gutter, sized by the actual labels rather than a fixed
 * heading indent. Keep nested paths intact when choosing its width. */
export function outlineNumberColumns(entries) {
  let columns = 1;
  const pending = [...entries];
  while (pending.length) {
    const entry = pending.pop();
    columns = Math.max(columns, entry.number?.length ?? 0);
    if (entry.children) pending.push(...entry.children);
  }
  return columns;
}
