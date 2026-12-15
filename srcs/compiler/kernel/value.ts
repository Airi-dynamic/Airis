/** Canonical values cross worker, cache and pass boundaries without prototypes. */
export type Value = null | boolean | number | string | Value[] | { [key: string]: Value };

// One runtime serves native TS and the prepared kit's plain-JavaScript adapters.
export {
  canonical,
  immutable,
  certifyImmutable,
  isCertifiedImmutable,
  captureCanonical,
} from "./value-runtime.mjs";
