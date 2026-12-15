/** Time-domain scalars live on the same authenticated native members. */
export const diagramTimingAttributes = (value) =>
  Object.fromEntries(
    [
      "kind",
      "ordinal",
      "point",
      "parent",
      "start",
      "end",
      "at",
      "until",
      "from",
      "to",
      "time",
      "min",
      "max",
      "unit",
      "budget",
      "state",
      "value",
      "low",
      "high",
      "depth",
      "counterUnit",
      "count",
    ].map((key) => [
      "data-dg-timing-" + (key === "counterUnit" ? "counter-unit" : key),
      value?.[key] ?? null,
    ]),
  );
const numbers = new Set([
  "ordinal",
  "start",
  "end",
  "at",
  "until",
  "time",
  "min",
  "max",
  "budget",
  "value",
  "low",
  "high",
  "depth",
  "count",
]);
export function diagramTimingRecord(attribute) {
  if (!attribute("data-dg-timing-kind")) return;
  return Object.fromEntries(
    [
      "kind",
      "ordinal",
      "point",
      "parent",
      "start",
      "end",
      "at",
      "until",
      "from",
      "to",
      "time",
      "min",
      "max",
      "unit",
      "budget",
      "state",
      "value",
      "low",
      "high",
      "depth",
      "counterUnit",
      "count",
    ].flatMap((key) => {
      const value = attribute("data-dg-timing-" + (key === "counterUnit" ? "counter-unit" : key));
      return value == null ? [] : [[key, numbers.has(key) ? Number(value) : value]];
    }),
  );
}
