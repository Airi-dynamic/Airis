import { canonical as encodeCanonical } from "../../src/shared/canonical.mjs";
const certified = new WeakSet(),
  deeplyFrozen = new WeakSet();

/** Certification is process-local and granted only after complete canonical
 * validation and deep freezing. It is never read from serialized fields. */
export function isCertifiedImmutable(value) {
  return value !== null && typeof value === "object" && certified.has(value);
}
export function certifyImmutable(value) {
  if (isCertifiedImmutable(value)) return value;
  const objects = [];
  validateCanonical(value, objects);
  // Validation completes before any caller-owned object is frozen. The
  // postorder contains only strict canonical data, so freezing each object
  // also establishes its complete reachable graph without another walk or
  // an unused JSON serialization.
  for (const object of objects) {
    Object.freeze(object);
    certified.add(object);
  }
  return value;
}
/** Capture provider-owned structured data once; the canonical round trip owns
 * and validates the copy. Primitive source strings use the caller's fast path. */
export function captureCanonical(value) {
  if (isCertifiedImmutable(value)) return value;
  const bytes = canonical(value);
  if (isCertifiedImmutable(value)) return value;
  const owned = JSON.parse(bytes);
  immutable(owned);
  if (owned !== null && typeof owned === "object") certified.add(owned);
  return owned;
}

/** Shared strict kernel validation; retain the repository's canonical encoder. */
function validateCanonical(value, objects) {
  const seen = new Set();
  const checked = new WeakMap();
  function check(item) {
    if (item === null || typeof item === "boolean" || typeof item === "string") return true;
    if (typeof item === "number" && Number.isFinite(item)) return true;
    if (typeof item !== "object" || item === null || seen.has(item))
      throw Error("non-canonical compiler value");
    if (certified.has(item)) return true;
    if (checked.has(item)) return checked.get(item);
    let frozen = Object.isFrozen(item);
    if (
      !Array.isArray(item) &&
      Object.getPrototypeOf(item) !== Object.prototype &&
      Object.getPrototypeOf(item) !== null
    )
      throw Error("compiler values must be plain records");
    if (Object.getOwnPropertySymbols(item).length) throw Error("symbol keys are not compiler values");
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (
      Object.entries(descriptors).some(
        ([name, d]) => (name !== "length" || !Array.isArray(item)) && (d.get || d.set || !d.enumerable),
      )
    )
      throw Error("compiler records cannot contain accessors or hidden properties");
    if (
      Array.isArray(item) &&
      (Object.keys(item).length !== item.length ||
        Array.from({ length: item.length }, (_, i) => i).some((i) => !Object.hasOwn(item, i)))
    )
      throw Error("compiler arrays must be dense without extra properties");
    seen.add(item);
    try {
      for (const child of Object.values(item)) frozen = check(child) && frozen;
    } finally {
      seen.delete(item);
    }
    checked.set(item, frozen);
    objects?.push(item);
    return frozen;
  }
  check(value);
  return checked;
}

export function canonical(value) {
  if (isCertifiedImmutable(value)) return encodeCanonical(value);
  const objects = [];
  const checked = validateCanonical(value, objects);
  const bytes = encodeCanonical(value);
  // Validation already visits every nested record. A completely frozen graph
  // can safely cross ownership boundaries without a JSON copy. Shallow freezes
  // and serialized flags do not qualify, and no caller-owned data is frozen here.
  for (const object of objects) if (checked.get(object)) certified.add(object);
  return bytes;
}

export function immutable(value) {
  const seen = new WeakSet();
  const freeze = (item) => {
    if (!item || typeof item !== "object") return typeof item !== "function";
    if (certified.has(item) || deeplyFrozen.has(item)) return true;
    // A cycle is still frozen, but cannot acquire the acyclic native proof.
    if (seen.has(item)) return false;
    seen.add(item);
    const prototype = Object.getPrototypeOf(item),
      descriptors = Object.getOwnPropertyDescriptors(item);
    let stable =
      (Array.isArray(item) || prototype === Object.prototype || prototype === null) &&
      Object.getOwnPropertySymbols(item).length === 0 &&
      Object.entries(descriptors).every(
        ([name, d]) =>
          (name === "length" && Array.isArray(item)) || (d.enumerable && Object.hasOwn(d, "value")),
      );
    // Object.isFrozen alone says nothing about children or dynamic getters.
    // Certify only owned plain data whose complete reachable graph was frozen.
    for (const child of Object.values(item)) stable = freeze(child) && stable;
    Object.freeze(item);
    if (stable) deeplyFrozen.add(item);
    return stable;
  };
  freeze(value);
  return value;
}
