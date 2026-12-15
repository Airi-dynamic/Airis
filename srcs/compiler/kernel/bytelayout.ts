import type { AnnotatedText, DslLabel, RelativeTextRange } from "./text.ts";
type FieldLabel = Omit<DslLabel<"code">, "kind"> & { readonly kind: DslLabel["kind"] | "band" | "wave" };
interface Field {
  readonly line: number;
  readonly raw: string;
  readonly item: FieldLabel;
  readonly span: RelativeTextRange;
}
interface ByteField extends Field {
  readonly offset: string;
  readonly sizeExpr: string;
  readonly offsetNumber: number | null;
  readonly sizeNumber: number | null;
}
interface BitField extends Field {
  readonly kind: "bits" | "reserved";
  readonly hi: number;
  readonly lo: number;
  readonly size: number;
}
interface PackedPart extends Field {
  readonly kind: "part" | "padding";
  readonly name: string;
  readonly bits: number;
}
interface LayoutBase {
  readonly dialect: "bytelayout";
  readonly version: 1;
  readonly coordinateSpace: "dsl-body";
  readonly title: string;
  readonly heading: AnnotatedText<"code">;
  readonly total: string;
  readonly totalExpr: string;
  readonly totalUnit: "byte" | "bit";
  readonly totalDetail: string;
  readonly totalItem: FieldLabel;
  readonly totalLine: number;
  readonly span: RelativeTextRange;
  readonly totalSpan: RelativeTextRange;
  readonly proses: readonly string[];
  readonly proseSpans: readonly RelativeTextRange[];
  readonly abi: AnnotatedText<"prose">;
}
export type BytelayoutIR = LayoutBase &
  (
    | {
        readonly mode: "bytes";
        readonly groups: readonly {
          readonly label: AnnotatedText<"prose">;
          readonly line: number;
          readonly span: RelativeTextRange | null;
          readonly fields: readonly ByteField[];
        }[];
      }
    | {
        readonly mode: "bits";
        readonly word: number;
        readonly direction: "msb-to-lsb" | "lsb-to-msb";
        readonly bits: readonly BitField[];
      }
    | {
        readonly mode: "packed";
        readonly units: readonly {
          readonly line: number;
          readonly span: RelativeTextRange;
          readonly offset: number;
          readonly size: number;
          readonly carrier: string;
          readonly parts: readonly PackedPart[];
        }[];
        readonly composes: readonly {
          readonly line: number;
          readonly name: string;
          readonly bits: number;
          readonly refs: readonly string[];
          readonly refText: readonly AnnotatedText<"code">[];
          readonly targetText: AnnotatedText<"code">;
          readonly detail: string;
          readonly item: FieldLabel;
          readonly span: RelativeTextRange;
        }[];
      }
  );
