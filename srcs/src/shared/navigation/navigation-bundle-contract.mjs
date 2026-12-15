/** Physical bundles preserve the native Merkle graph and carry their cut
 * addresses alongside their records. Physical names are actual byte hashes. */
export const NAVIGATION_BUNDLE_MAX_BYTES = 256 * 1024;
export const navigationPhysicalRef = (value) => {
  if (
    !value ||
    typeof value.hash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.hash) ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 1 ||
    value.bytes > NAVIGATION_BUNDLE_MAX_BYTES
  )
    throw Error("Invalid navigation bundle address");
  return value;
};
