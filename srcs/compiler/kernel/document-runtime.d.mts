import type { DocumentPlan, DocumentUnit } from "./document.ts";
export function isDocumentPlan(value: unknown): value is DocumentPlan;
export function captureDocumentPlan(value: unknown): DocumentPlan;
export function spliceDocumentPlanUnits(
  plan: DocumentPlan,
  from: number,
  remove: number,
  patch: DocumentPlan,
  followingStart?: number,
  onMaterialize?: (count: number) => void,
): DocumentPlan;
export function documentPlanUnitAt(plan: DocumentPlan, index: number): DocumentUnit;
export function relocateDocumentPlanUnit(
  plan: DocumentPlan,
  index: number,
  start: number,
  end: number,
  onMaterialize?: (count: number) => void,
): DocumentPlan;
