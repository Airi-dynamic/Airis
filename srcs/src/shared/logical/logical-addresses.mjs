/** Locations bind immutable references to ordinals in a versioned range tree. The hash is
 * the stable authored identity; an ordinal is only this generation's address.
 * The established index-tree codec owns radix shape, local rewrites and lookup. */
import { payloadPackReference } from "../wire/payload-pack.mjs";
import { portableIndexCodec } from "../search/index-codec.mjs";
import { logicalRangeRefValid } from "./logical-range.mjs";
export const LOGICAL_ADDRESS_LIMITS = Object.freeze({ maxEntries: 32, maxBytes: 16384, inlineBytes: 128 });
export const LOGICAL_ADDRESS_WRITE_LIMITS = Object.freeze({
  maxEntries: 256,
  maxBytes: 65536,
  inlineBytes: 128,
});
// Position values contain one bounded range reference, including its optional
// inline page. Keep that reference in its authenticated index leaf.
export const LOGICAL_ADDRESS_POSITION_LIMITS = Object.freeze({
  maxEntries: 256,
  maxBytes: 65536,
  inlineBytes: 8192,
});
const layouts = [LOGICAL_ADDRESS_LIMITS, LOGICAL_ADDRESS_WRITE_LIMITS, LOGICAL_ADDRESS_POSITION_LIMITS].map(
  (limits) => [
    portableIndexCodec.keyOf("index-tree/v2", limits.maxEntries, limits.maxBytes, limits.inlineBytes),
    limits,
  ],
);
/** The authenticated root chooses an explicitly supported layout. Existing
 * products and persisted state retain their original limits and validation. */
export function logicalAddressLimitsFor(root) {
  const match = layouts.find(([layout]) => layout === root?.layout);
  if (!match) throw Error("incompatible logical address layout");
  return match[1];
}
export const LOGICAL_ADDRESS_ENCODING = "index-tree/v2-payload/1";
export const logicalAddressFile = (hash) => "content-shards/" + hash + ".bin";
export function logicalAddressValueValid(kind, value) {
  if (kind === "range-anchor")
    return (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      /^[a-f0-9]{64}$/u.test(value[0]) &&
      Number.isSafeInteger(value[1]) &&
      value[1] >= 0
    );
  if (kind === "range-page")
    return (
      logicalRangeRefValid(value?.reference) &&
      (value.parent === null || (typeof value.parent === "string" && /^[a-f0-9]{64}$/u.test(value.parent))) &&
      Number.isSafeInteger(value.slot) &&
      value.slot >= 0 &&
      Number.isSafeInteger(value.beforeCount) &&
      value.beforeCount >= 0 &&
      Number.isFinite(value.beforeExtent) &&
      value.beforeExtent >= 0 &&
      (value.parents === undefined ||
        (Array.isArray(value.parents) &&
          value.parents.every(
            (row, index) =>
              Array.isArray(row) &&
              row.length === 4 &&
              /^[a-f0-9]{64}$/u.test(row[0]) &&
              /^[a-f0-9]{64}$/u.test(row[1]) &&
              row[0] === (index ? value.parents[index - 1][1] : value.parent) &&
              Number.isSafeInteger(row[2]) &&
              row[2] >= 0 &&
              Number.isFinite(row[3]) &&
              row[3] >= 0,
          )))
    );
  // The node's ordinary range page and local slot. Large descriptors keep a
  // standalone CAS body; all coordinates remain inside this generation.
  if (kind === "node")
    return (
      (typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)) ||
      (Array.isArray(value) &&
        value.length === 3 &&
        typeof value[0] === "string" &&
        /^[a-f0-9]{64}$/u.test(value[0]) &&
        Number.isSafeInteger(value[1]) &&
        value[1] >= 0 &&
        Number.isSafeInteger(value[2]) &&
        value[2] > value[1])
    );
  if (kind === "location")
    return (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      /^[a-f0-9]{64}$/u.test(value[0]) &&
      Number.isSafeInteger(value[1]) &&
      value[1] >= 0
    );
  if (kind === "payload") {
    if (typeof value !== "string" || !/^content-shards\/[a-f0-9]{64}\.bin#airi-payload=\d+,\d+$/u.test(value))
      return false;
    try {
      return Boolean(payloadPackReference(value));
    } catch {
      return false;
    }
  }
  return kind === "reference"
    ? typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
    : kind === "ordinal" && Number.isSafeInteger(value) && value >= 0;
}
export function logicalAddressIndexValid(value) {
  const root = value?.root;
  return (
    value?.encoding === LOGICAL_ADDRESS_ENCODING &&
    (value.kind === undefined ||
      ["ordinal", "reference", "location", "payload", "node", "range-anchor", "range-page"].includes(
        value.kind,
      )) &&
    Boolean(
      root &&
      [root.ref, root.layout, root.first, root.last].every(
        (key) => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key),
      ) &&
      Number.isSafeInteger(root.count) &&
      root.count > 0 &&
      Number.isSafeInteger(root.bytes) &&
      root.bytes > 0,
    )
  );
}
