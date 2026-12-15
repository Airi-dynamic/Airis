/** Pure record ownership and author-relative coordinate helpers. The private
 * set proves deep freezing only; each dialect still validates its semantics. */
const frozen = new WeakSet();
function visit(value, freeze, active) {
  if (value === null || typeof value !== "object") return true;
  if (active.has(value)) throw Object.assign(Error("cyclic domain record"), { code: "INVALID_DOMAIN_GRAPH" });
  if (frozen.has(value)) return true;
  if (!freeze && !Object.isFrozen(value)) return false;
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    throw Object.assign(Error("domain records must be plain values"), { code: "INVALID_DOMAIN_VALUE" });
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.values(descriptors).some((field) => field.get || field.set))
    throw Object.assign(Error("domain records cannot contain accessors"), { code: "INVALID_DOMAIN_VALUE" });
  active.add(value);
  const complete = Object.values(value).every((child) => visit(child, freeze, active));
  active.delete(value);
  if (!complete) return false;
  if (freeze) Object.freeze(value);
  frozen.add(value);
  return true;
}
export function freezeDomainRecord(value) {
  visit(value, true, new WeakSet());
  return value;
}
export function isDeeplyFrozenRecord(value) {
  return visit(value, false, new WeakSet());
}
export const copyRelativeRange = (value) => (value == null ? null : structuredClone(value));
export function assertRelativeRange(value) {
  if (value === null) return;
  const point = (p) =>
    p &&
    Number.isSafeInteger(p.line) &&
    p.line > 0 &&
    Number.isSafeInteger(p.column) &&
    p.column > 0 &&
    Number.isSafeInteger(p.offset) &&
    p.offset >= 0;
  if (
    !point(value?.start) ||
    !point(value?.end) ||
    value.start.offset > value.end.offset ||
    value.start.line > value.end.line ||
    (value.start.line === value.end.line && value.start.column > value.end.column)
  )
    throw Object.assign(Error("invalid DSL-relative range"), { code: "INVALID_DSL_COORDINATES" });
}
export function assertRelativeOrigin(value) {
  if (value?.coordinateSpace !== "dsl-body")
    throw Object.assign(Error("invalid DSL coordinate space"), { code: "INVALID_DSL_COORDINATES" });
  assertRelativeRange(value.range);
}
