/** The authored sample order is strictly increasing in time. Keep exact
 * values and boundary segments; no resampling or pixel decimation is used. */
export function figureCounterBounds(samples) {
  let low = 0,
    high = -Infinity;
  for (const sample of samples) {
    low = Math.min(low, sample.value);
    high = Math.max(high, sample.value);
  }
  return { low, high };
}

function bound(samples, time, after) {
  let from = 0,
    to = samples.length;
  while (from < to) {
    const middle = from + Math.floor((to - from) / 2),
      value = samples[middle].time;
    if (value < time || (after && value === time)) from = middle + 1;
    else to = middle;
  }
  return from;
}

export function figureCounterWindow(samples, from, to) {
  return {
    from: Math.max(0, bound(samples, from, false) - 1),
    to: Math.min(samples.length, bound(samples, to, true) + 1),
  };
}

export function nearestFigureSample(samples, time) {
  const next = bound(samples, time, false);
  if (!next) return samples[0];
  if (next === samples.length) return samples[next - 1];
  const before = samples[next - 1],
    after = samples[next];
  // The original strict comparison retained the earlier authored sample on
  // equal distance, including a click exactly halfway between two samples.
  return time - before.time <= after.time - time ? before : after;
}
