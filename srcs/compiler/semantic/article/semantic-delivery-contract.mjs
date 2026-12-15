import { isStructuredProseLiteral } from "../../document/domain/structured-prose-group.mjs";
export const SEMANTIC_IR_VERSION = 2;
const HASH = /^[a-f0-9]{64}$/u;
/** The same record contract applies to plain wire IR and native contributions. */
export function isSemanticPart(part) {
  if (part?.kind === "literal") return isStructuredProseLiteral(part);
  return (
    part?.kind === "block" &&
    typeof part.body === "string" &&
    HASH.test(part.body) &&
    Number.isSafeInteger(part.utf16Length) &&
    part.utf16Length >= 0 &&
    Number.isSafeInteger(part.utf8Bytes) &&
    part.utf8Bytes >= 0 &&
    typeof part.input === "string" &&
    HASH.test(part.input)
  );
}
export function isPlainSemanticDocument(value) {
  if (value?.version !== SEMANTIC_IR_VERSION || !Array.isArray(value.parts)) return false;
  for (const part of value.parts) if (!isSemanticPart(part)) return false;
  return true;
}
