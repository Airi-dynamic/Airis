/** Identical UTC/date and relative-time labels in server output and browser updates. */
export function figureTime(value, unit) {
  if (unit !== "date") return Number(value.toFixed(4)) + " " + unit;
  const iso = new Date(value * 86400000).toISOString();
  return (
    iso.slice(0, 10) + (Math.abs(value - Math.round(value)) > 1e-8 ? " " + iso.slice(11, 16) + " UTC" : "")
  );
}
export const figureDuration = (value, unit) =>
  unit === "date" ? Number(value.toFixed(4)) + " 天" : figureTime(value, unit);
export function figureTicks(from, to, unit) {
  if (unit !== "date") {
    const rough = (to - from) / 5,
      power = 10 ** Math.floor(Math.log10(rough)),
      step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough) ?? power * 10,
      values = [from];
    for (let n = Math.ceil(from / step); n * step < to; n++) {
      const value = Number((n * step).toPrecision(12));
      if (value > from && value - from >= step * 0.25 && to - value >= step * 0.25) values.push(value);
    }
    if (to > from) values.push(to);
    return values;
  }
  const step = Math.max(1, Math.ceil((to - from) / 5)),
    values = [from];
  for (let value = Math.ceil(from / step) * step; value < to; value += step)
    if (value > from) values.push(value);
  if (to > from) values.push(to);
  return values;
}

/** The axis names its unit once; tooltips and range controls retain full units. */
export const figureTimeTick = (value, unit) =>
  unit === "date" ? figureTime(value, unit) : String(Number(value.toFixed(4)));
