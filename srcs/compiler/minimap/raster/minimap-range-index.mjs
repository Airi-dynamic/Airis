/** Immutable native positions may overlap because author margins can be
 * negative. Index their maximum ends instead of assuming disjoint boxes.
 * Return paint order even when top order differs from source order. */
export function nativeMinimapRangeIndex(placed) {
  const rows = placed
    .flatMap((row, order) => (row.visible ? [{ row, order, top: row.top, end: row.top + row.height }] : []))
    .sort((a, b) => a.top - b.top || a.order - b.order);
  const maxima = new Float64Array(Math.max(1, rows.length * 4));
  maxima.fill(-Infinity);
  function build(node, low, high) {
    if (high - low === 1) return (maxima[node] = rows[low].end);
    const mid = (low + high) >>> 1;
    return (maxima[node] = Math.max(build(node * 2, low, mid), build(node * 2 + 1, mid, high)));
  }
  if (rows.length) build(1, 0, rows.length);
  return (from, to) => {
    const found = [];
    function visit(node, low, high) {
      if (maxima[node] <= from || rows[low].top >= to) return;
      if (high - low === 1) {
        found.push(rows[low]);
        return;
      }
      const mid = (low + high) >>> 1;
      visit(node * 2, low, mid);
      visit(node * 2 + 1, mid, high);
    }
    if (rows.length && to > from) visit(1, 0, rows.length);
    return found.sort((a, b) => a.order - b.order).map((entry) => entry.row);
  };
}
