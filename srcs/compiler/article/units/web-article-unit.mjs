import { nativeSearchUnitFacts } from "../../search/projection/search-unit-facts.mjs";
/** Structural admission shared by streamed units and persistent prepared
 * leaves. Content/coordinate authentication stays in the owning producer. */
export function orderedWebUnitLength(unit) {
  if (unit?.searchOnly) {
    if (
      !nativeSearchUnitFacts(unit.value, unit.searchOnly) ||
      !Number.isSafeInteger(unit.htmlUnits) ||
      unit.htmlUnits < 0 ||
      unit.value.htmlUnits !== unit.htmlUnits
    )
      throw Error("invalid authenticated search unit");
    return unit.htmlUnits;
  }
  if (unit?.delivery) {
    if (!Number.isSafeInteger(unit.htmlUnits) || unit.htmlUnits < 0 || typeof unit.materialize !== "function")
      throw Error("invalid referenced Web unit");
    return unit.htmlUnits;
  }
  if (
    typeof unit?.html !== "string" ||
    (Object.hasOwn(unit, "value") && (!unit.value || unit.value.htmlUnits !== unit.html.length))
  )
    throw Error("invalid ordered Web article unit");
  let prior = 0;
  for (const region of unit.regions ?? []) {
    if (
      unit.value ||
      !Number.isSafeInteger(region.from) ||
      !Number.isSafeInteger(region.to) ||
      region.from < prior ||
      region.to <= region.from ||
      region.to > unit.html.length ||
      region.value?.htmlUnits !== region.to - region.from
    )
      throw Error("invalid ordered Web article subrange");
    prior = region.to;
  }
  return unit.html.length;
}
