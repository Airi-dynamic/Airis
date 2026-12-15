import { captureDocumentPlan } from "./document-runtime.mjs";
const scopes = new WeakMap();
export function createUnitCompileScope(plan, counts) {
  const entries = Array.from(counts, ([name, value]) => {
    if (typeof name !== "string" || !name || !Number.isSafeInteger(value) || value < 0)
      throw Error("invalid unit sequence prefix");
    return Object.freeze([name, value]);
  });
  if (new Set(entries.map(([name]) => name)).size !== entries.length)
    throw Error("duplicate unit sequence prefix");
  const token = Object.freeze({});
  scopes.set(token, Object.freeze({ plan: captureDocumentPlan(plan), counts: Object.freeze(entries) }));
  return token;
}
export function readUnitCompileScope(file) {
  return scopes.get(file?.data?.unitCompileScope) ?? null;
}
export function isUnitPlanReference(value) {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    ["root", "generation", "dependencies"].every(
      (key) => typeof value[key] === "string" && /^[a-f0-9]{64}$/u.test(value[key]),
    ),
  );
}
