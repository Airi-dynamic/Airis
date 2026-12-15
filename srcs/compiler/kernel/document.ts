import type { Value } from "./value.ts";

export interface DocumentUnit {
  readonly occurrence: string;
  readonly kind: string;
  readonly start: number | null;
  readonly end: number | null;
  readonly section: string | null;
}
export interface CompilationUnit {
  readonly id: string;
  readonly kind: "block" | "context-source" | "region";
  /** Author occurrences stay separate even when one semantic unit owns both. */
  readonly occurrences: readonly string[];
}
/** Small document-wide facts; no copied prose or generated HTML. */
export interface DocumentPlan {
  readonly version: 1 | 2;
  readonly document: string;
  readonly title: string | null;
  readonly sections: readonly (readonly [string, Value])[];
  readonly units: readonly DocumentUnit[];
  readonly compilationUnits?: readonly CompilationUnit[];
}
export {
  isDocumentPlan,
  captureDocumentPlan,
  documentPlanUnitAt,
  relocateDocumentPlanUnit,
} from "./document-runtime.mjs";
