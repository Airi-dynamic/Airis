/** Trailing fields share a start only while their prefixes stay below the
 * readable column limit. A long prefix keeps its own minimum gap. Units may
 * be display columns or measured pixels; grouping belongs to the caller. */
export function alignTrailingColumn(rows, { gap = 4, maxColumn = 100 } = {}) {
  const targets = new Map();
  for (const row of rows) {
    if (row.end + gap > maxColumn) continue;
    targets.set(row.group, Math.max(targets.get(row.group) ?? 0, row.end + gap));
  }
  return rows.map((row) => (row.end + gap <= maxColumn ? targets.get(row.group) : row.end + gap));
}

/** Apply the same decision repeatedly, using the occupied end of the previous
 * field. Missing fields consume no space. Later layers never change earlier
 * ones, and each row reports its full width for its owner's scroll canvas.
 * @param {Array<{primary:number, fields:Array<number|null>, offset?:number, group?:unknown}>} rows
 * @param {{gap?:number, maxColumn?:number, sharedTarget?:(group:unknown, layer:number)=>number|undefined}} [options]
 */
export function alignTrailingLayers(rows, options = {}) {
  const plans = rows.map((row) => ({ starts: [], end: (row.offset ?? 0) + row.primary }));
  const { gap = 4, maxColumn = 100, sharedTarget } = options;
  let layers = 0;
  for (const row of rows) layers = Math.max(layers, row.fields.length);
  for (let layer = 0; layer < layers; layer++) {
    const targets = new Map();
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      if (row.fields[layer] === null || row.fields[layer] === undefined) continue;
      const next = plans[index].end + gap;
      if (next > maxColumn) continue;
      targets.set(row.group, Math.max(targets.get(row.group) ?? 0, next));
    }
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index],
        field = row.fields[layer];
      if (field === null || field === undefined) continue;
      const plan = plans[index],
        next = plan.end + gap,
        start = next <= maxColumn ? (sharedTarget?.(row.group, layer) ?? targets.get(row.group)) : next;
      plan.starts[layer] = start;
      plan.end = start + field;
    }
  }
  return plans;
}

/** Object descriptions can continue below their identity when the final
 * shared column would put it outside that row's available reading width.
 * Explicitly stacked temporal fields retain their existing placement. */
export function trailingRowLayout(row, end) {
  const offset = row.offset ?? 0,
    stacked = Boolean(
      row.stacked ||
      (row.available !== undefined &&
        row.fields.some((field) => field !== null && field !== undefined) &&
        end - offset > row.available),
    );
  return {
    stacked,
    width: stacked ? Math.max(row.primary, ...row.fields.map((width) => width ?? 0)) : end - offset,
  };
}
