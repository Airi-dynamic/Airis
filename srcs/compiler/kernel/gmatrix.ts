import type { AnnotatedText, DslOrigin, AnnotationText } from "./text.ts";
export interface GmatrixRow {
  readonly cells: readonly AnnotatedText<"code">[];
  readonly meaning: AnnotatedText<"prose">;
  readonly hot: boolean;
  readonly annotations: AnnotationText<"prose", "prose">;
  readonly origin: DslOrigin;
}
export interface GmatrixOperand {
  readonly kind: "mat";
  readonly id: string;
  readonly name: AnnotatedText<"code">;
  readonly label: AnnotatedText<"code">;
  readonly shape: {
    readonly text: AnnotatedText<"code">;
    readonly numericRows: number | null;
    readonly numericCols: number | null;
  };
  readonly rows: readonly GmatrixRow[];
  readonly annotations: AnnotationText<"prose", "prose">;
  readonly origin: DslOrigin;
}
export interface GmatrixIR {
  readonly dialect: "mathmatrix";
  readonly version: 1;
  readonly title: string;
  readonly flow: readonly (
    | GmatrixOperand
    | {
        readonly kind: "op";
        readonly glyph: string;
        readonly origin: DslOrigin;
      }
  )[];
  readonly prose: readonly string[];
  readonly origin: DslOrigin;
}
