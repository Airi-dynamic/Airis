import { logicalRangeRefValid } from "../logical/logical-range.mjs";
import { payloadMountGroupValid } from "./payload-mount-group.mjs";
import { readingUnitValid } from "./reading-unit.mjs";
import { logicalAddressIndexValid } from "../logical/logical-addresses.mjs";

const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/** Ordinals belong to this exact document layout. The range payloads travel
 * directly, while each selected descriptor keeps its ordinary group identity.
 * Reading 4 uses source-flow extents and carries the original local layout row
 * with its native recipe; older directories remain ordinal-only. */
export const payloadMountRowsValid = (value) =>
  hash(value?.layoutRoot) &&
  logicalRangeRefValid(value.root) &&
  (value.light === undefined || (value.reading === 4 && value.light === true)) &&
  (value.reading === 4 ? Number.isSafeInteger(value.root.extent) : value.root.extent === value.root.count) &&
  (value.directPlacements === undefined || (value.reading === 2 && value.directPlacements === true)) &&
  (value.reading === undefined ||
    value.reading === 1 ||
    value.reading === 3 ||
    value.reading === 4 ||
    (value.reading === 2 && logicalAddressIndexValid(value.shared) && value.shared.kind === undefined));

/** The layout belongs to this same reading owner. Coordinates are supplied
 * by the authenticated range prefix, never copied into the stable row. */
export const payloadReadingLayoutValid = (value) =>
  hash(value?.layout?.key) &&
  value.layout.key === value.key &&
  hash(value.layout.node) &&
  value.layout.from === undefined &&
  value.layout.to === undefined &&
  value.layout.ordinal === undefined;

export const payloadMountRowValid = (value) =>
  (value === null || value?.layout === undefined || payloadReadingLayoutValid(value)) &&
  (value === null ||
    (payloadMountGroupValid(value) && (value.reading === undefined || readingUnitValid(value.reading))) ||
    (value?.kind === "payload-reading-unit" && hash(value.key) && readingUnitValid(value.reading)) ||
    (value?.kind === undefined &&
      hash(value?.key) &&
      hash(value.body) &&
      (value.ordinary === undefined || typeof value.ordinary === "boolean")));
