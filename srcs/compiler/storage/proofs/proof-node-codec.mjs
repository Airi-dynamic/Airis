import { keyOf } from "../content-identity.mjs";
import { ProofIntegrityError } from "./proof-integrity.mjs";
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export function parseNode(bytes, key) {
  let record;
  try {
    record = JSON.parse(bytes);
  } catch {
    throw new ProofIntegrityError("invalid proof node");
  }
  const { seal, ...body } = record;
  if (
    !["ProofMemoNode/1", "ProofMemoNode/2"].includes(record.schema) ||
    record.key !== key ||
    !sha(seal) ||
    keyOf(body) !== seal ||
    keyOf("ProofMemo/1", record.recipe) !== key ||
    (record.schema === "ProofMemoNode/1"
      ? !sha(record.result?.hash) ||
        !Number.isSafeInteger(record.result.bytes) ||
        record.result.bytes < 0 ||
        !Array.isArray(record.result.parts) ||
        !record.result.parts.length
      : !Object.hasOwn(record, "value"))
  )
    throw new ProofIntegrityError("proof node identity changed");
  return record;
}
