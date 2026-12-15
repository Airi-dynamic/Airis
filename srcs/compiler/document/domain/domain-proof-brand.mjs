import { keyOf } from "../../storage/content-identity.mjs";
// Data read from JSON cannot self-certify. The asynchronous proof loader brands
// only authenticated memo results; subsequent mutation invalidates the brand.
const verified = new WeakMap();
export function markVerifiedDomains(proof) {
  verified.set(proof, keyOf(proof));
}
export function areVerifiedDomains(proof) {
  return verified.get(proof) === keyOf(proof);
}
