/** Neighbouring visits plus both endpoints keep every history reachable
 * without retaining/rebuilding a DOM button for every previous query. */
export function sourceHistoryWindow(cursor, total) {
  if (!total) return [];
  const positions = new Set([0]),
    start = Math.max(0, cursor - 3),
    end = Math.min(total, cursor + 4);
  for (let at = start; at < end; at++) positions.add(at);
  positions.add(total - 1);
  return [...positions].sort((a, b) => a - b);
}
