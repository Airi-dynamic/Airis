/** Ordered record identities bind a leaf without repeating every row identity
 * in its success receipt. Typed scrub recomputes that identity from the bytes. */
import { keyOf } from "../../storage/content-identity.mjs";

export const INPUT_LEAF = "owned-navigation-input-leaf";
const sha = (v) => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
const validRef = (v) => sha(v?.hash) && Number.isSafeInteger(v.bytes) && v.bytes > 0;

const recordsIdentity = (rows) => keyOf("NavigationInputLeafRecords/1", rows);
const accepted = (records) => (value) =>
  value?.schema === "NavigationInputLeaf/2" && validRef(value.leaf) && value.leaf.records === records;
export function inputLeafRecipe(section, rows, verifier) {
  if (!["files", "guides", "hovers", "occurrences", "symbols"].includes(section) || !rows.every(validRef))
    throw Error("invalid input leaf recipe");
  return {
    kind: INPUT_LEAF,
    version: 2,
    verifier,
    inputs: { section, records: rows.length, recordsDigest: recordsIdentity(rows) },
    accept: accepted(rows.length),
  };
}
