/** Public demand boundary: bounded, duplicate-free occurrence selection.
 * Capture before any asynchronous work so caller mutation cannot widen demand. */
export function validateUnitSelection(value, total) {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 64 ||
    value.some((ordinal) => !Number.isSafeInteger(ordinal) || ordinal < 0) ||
    new Set(value).size !== value.length ||
    (total !== undefined &&
      (!Number.isSafeInteger(total) || total < 0 || value.some((ordinal) => ordinal >= total)))
  )
    throw Object.assign(Error("unit selection must contain 1–64 distinct current-generation ordinals"), {
      code: "UNIT_DEMAND_INVALID",
      statusCode: 400,
    });
  return Object.freeze(value.slice().sort((a, b) => a - b));
}
