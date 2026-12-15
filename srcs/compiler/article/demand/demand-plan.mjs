import { saveDemandPlan, bindCapturedDemandPlan } from "./demand-plan-store.mjs";
import { demandContributions } from "./demand-contributions.mjs";
import { isSemanticDocument } from "../../semantic/blocks/semantic-block-ir.mjs";
export { capturedDemandPlan } from "./demand-plan-store.mjs";
const HASH = /^[a-f0-9]{64}$/u;
const invalid = (message) => Object.assign(Error(message), { code: "DEVELOPMENT_DEMAND_INVALID" });
const completions = new WeakMap(),
  progressions = new WeakMap();
export function bindDemandProgress(reference, progress) {
  progressions.set(reference, progress);
}
export function bindDemandCompletion(reference, complete) {
  completions.set(reference, complete);
}

export const demandProgress = (reference) => progressions.get(reference);
export const demandCompletion = (reference) => completions.get(reference);
export function clearDemandCompletion(reference) {
  completions.delete(reference);
}
export function clearDemandBindings(reference) {
  completions.delete(reference);
  progressions.delete(reference);
}
export function captureDemandFragment(plan) {
  if (!demandContributions.has(plan)) throw invalid("draft fragment requires native contributions");
  const reference = Object.freeze({ kind: "development-demand-fragment" });
  bindCapturedDemandPlan(reference, plan, validatePlan);
  return reference;
}
export async function rebaseDemandPlan(store, reference, value, options = {}) {
  const replacement = await publishDemandPlan(store, value, options);
  if (progressions.has(reference)) progressions.set(replacement, progressions.get(reference));
  if (completions.has(reference)) completions.set(replacement, completions.get(reference));
  return replacement;
}
export async function publishDemandPlan(store, value, options) {
  const { body, pendingInputs } = await saveDemandPlan(store, value, { onWork: options.onWork });
  const { document, sourceDigest } = value;
  const reference = Object.freeze(
    Object.defineProperty(
      {
        version: 1,
        kind: "development-demand",
        body,
        generation: body,
        document,
        sourceDigest,
        pendingCount: pendingInputs.length,
      },
      "pending",
      { get: () => pendingInputs.slice() },
    ),
  );
  bindCapturedDemandPlan(reference, value, validatePlan);
  return reference;
}
export function validatePlan(value, reference) {
  if (
    value?.version !== 1 ||
    value.kind !== "development-demand" ||
    value.document !== reference.document ||
    value.sourceDigest !== reference.sourceDigest ||
    !HASH.test(value.implementation) ||
    !HASH.test(value.analysisKey) ||
    !Array.isArray(value.parts)
  )
    throw invalid("invalid persisted draft identity");
  for (const part of value.parts) {
    if (part?.kind === "pending") {
      if (!HASH.test(part.input)) throw invalid("invalid pending producer");
    } else if (part?.kind === "ready") {
      if (
        part.result?.semanticPage?.analysisKey !== value.analysisKey ||
        !isSemanticDocument({ version: 2, parts: [part.result?.block] })
      )
        throw invalid("invalid inherited draft unit");
    } else if (part?.kind !== "literal" || !isSemanticDocument({ version: 2, parts: [part] }))
      throw invalid("invalid draft literal");
  }
  return value;
}
