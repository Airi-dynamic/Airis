/** Reuse native pixels by translation only. A changed or reflowed block is a
 * hole supplied by its native mirror, never a stretched copy of old pixels. */
export function placeOverview(index, prepared, invalid = new Set()) {
  const sources = new Map(prepared.rows.map((row) => [row.id, row]));
  const segments = [],
    native = [];
  for (let i = 0; i < index.rows.length; i++) {
    const row = index.rows[i];
    if (!row.height) continue;
    const source = sources.get(row.id),
      top = index.top(i);
    if (
      !source ||
      source.visible === false ||
      invalid.has(row.id) ||
      Math.abs(source.height - row.height) > 1 / 64
    ) {
      native.push(row.id);
      continue;
    }
    const sourceTop = source.sourceTop ?? source.top,
      last = segments.at(-1),
      shift = sourceTop - top;
    const variant = source.overviewVariant;
    // Merge adjacent translated ranges, including their original whitespace.
    // Never bridge an intervening changed block or a removed source interval.
    if (
      last &&
      last.after === i &&
      last.variant === variant &&
      Math.abs(last.sourceFrom - last.from - shift) < 1 / 64
    ) {
      last.to = top + row.height;
      last.after = i + 1;
    } else
      segments.push({
        from: top,
        to: top + row.height,
        sourceFrom: sourceTop,
        after: i + 1,
        ...(variant === undefined ? {} : { variant }),
      });
  }
  return { ...prepared, total: index.total, segments, native };
}

/** Clip a camera interval to immutable source intervals without resampling. */
export function overviewIntervals(profile, from, to) {
  if (!profile?.segments) return [{ from, to, sourceFrom: from, sourceTo: to }];
  const result = [],
    segments = profile.segments;
  let low = 0,
    high = segments.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (segments[mid].to < from) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < segments.length && segments[i].from <= to; i++) {
    const segment = segments[i],
      start = Math.max(from, segment.from),
      end = Math.min(to, segment.to);
    if (end > start)
      result.push({
        from: start,
        to: end,
        sourceFrom: segment.sourceFrom + start - segment.from,
        sourceTo: segment.sourceFrom + end - segment.from,
        ...(segment.variant === undefined ? {} : { variant: segment.variant }),
      });
  }
  return result;
}
