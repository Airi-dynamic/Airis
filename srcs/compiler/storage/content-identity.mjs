/** Content identity has no storage, scheduling or maintenance dependencies. */
import { digest } from "./cache/native-digest.mjs";
import { canonical } from "../../src/shared/canonical.mjs";
export { digest, canonical };
export const keyOf = (...values) => digest(canonical(values));
