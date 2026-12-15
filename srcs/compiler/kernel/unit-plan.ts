import type { DocumentPlan } from "./document.ts";
export interface UnitCompileScope {
  readonly plan: DocumentPlan;
  readonly counts: readonly (readonly [string, number])[];
}
/** Complete document plan metadata reuses the same durable occurrence root. */
export interface DocumentPlanReference {
  readonly version: 3 | 4 | 5;
  readonly root: string;
  readonly header: string;
}
export interface UnitPlanReference {
  readonly root: string;
  readonly generation: string;
  readonly dependencies: string;
}
export { createUnitCompileScope, readUnitCompileScope, isUnitPlanReference } from "./unit-plan-runtime.mjs";
