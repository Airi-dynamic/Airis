import type { DocumentPlan } from "./document.ts";
import type { UnitCompileScope, UnitPlanReference } from "./unit-plan.ts";
export function createUnitCompileScope(
  plan: DocumentPlan,
  counts: Iterable<readonly [string, number]>,
): object;
export function readUnitCompileScope(file: unknown): UnitCompileScope | null;
export function isUnitPlanReference(value: unknown): value is UnitPlanReference;
