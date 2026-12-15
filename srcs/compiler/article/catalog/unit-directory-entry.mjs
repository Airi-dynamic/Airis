import { isSemanticDocument } from "../../semantic/blocks/semantic-block-ir.mjs";
const HASH = /^[a-f0-9]{64}$/u;
const validAllocation = (value) =>
  value &&
  typeof value.namespace === "string" &&
  typeof value.prefix === "string" &&
  Number.isSafeInteger(value.sequence) &&
  value.sequence > 0;
export const validUnitDirectoryEntry = (entry) =>
  entry &&
  HASH.test(entry.key) &&
  HASH.test(entry.context) &&
  (entry.symbolContexts === undefined ||
    (Number.isSafeInteger(entry.symbolContexts) && entry.symbolContexts >= 0)) &&
  Array.isArray(entry.allocations) &&
  entry.allocations.every(validAllocation) &&
  isSemanticDocument({ version: 2, parts: [entry.block] }) &&
  entry.symbolOutputs &&
  typeof entry.symbolOutputs === "object" &&
  !Array.isArray(entry.symbolOutputs) &&
  Object.values(entry.symbolOutputs).every((value) => typeof value === "string" && HASH.test(value)) &&
  (entry.prepared === undefined ||
    (entry.prepared &&
      HASH.test(entry.prepared.key) &&
      typeof entry.prepared.engine === "string" &&
      entry.prepared.reference &&
      ["body", "analysis", "digest", "presentation"].every((key) =>
        HASH.test(entry.prepared.reference[key]),
      ) &&
      Number.isSafeInteger(entry.prepared.reference.analysisBytes) &&
      entry.prepared.reference.analysisBytes >= 0));
