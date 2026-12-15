import { isSemanticDocument } from "../../semantic/blocks/semantic-block-ir.mjs";
export const validRenderedSemanticRegion = (value) =>
  value?.version === 1 &&
  Number.isSafeInteger(value.symbolContexts) &&
  value.symbolContexts >= 0 &&
  value.block &&
  isSemanticDocument({ version: 2, parts: [value.block] }) &&
  typeof value.symbolOutputs === "object" &&
  value.symbolOutputs !== null &&
  !Array.isArray(value.symbolOutputs) &&
  Object.values(value.symbolOutputs).every(
    (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash),
  );
