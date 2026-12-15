import type { AnnotatedText, AnnotationText, RelativeTextRange } from "./text.ts";
interface ChainLabel {
  readonly id: string;
  readonly label: AnnotatedText<"code">;
  readonly annotations: AnnotationText<"prose", "prose">;
}
export interface ChainIR {
  readonly dialect: "flow";
  readonly version: 1;
  readonly coordinateSpace: "dsl-body";
  readonly title: string;
  readonly heading: AnnotatedText<"code">;
  readonly paths: readonly (ChainLabel & {
    readonly steps: readonly (ChainLabel & { readonly hot: boolean; readonly order: number })[];
    readonly links: readonly (ChainLabel & {
      readonly hot: boolean;
      readonly order: number;
      readonly source: string;
      readonly target: string;
      readonly arrow: "->" | "=>" | "-->";
      readonly kind: "normal" | "emphasis" | "weak";
    })[];
    readonly spans: readonly (ChainLabel & {
      readonly hot: boolean;
      readonly start: string;
      readonly end: string;
      readonly startIndex: number;
      readonly endIndex: number;
    })[];
    readonly breakAfter: readonly string[];
  })[];
  readonly connections?: readonly (ChainLabel & {
    readonly source: string;
    readonly target: string;
    readonly arrow: "->" | "=>" | "-->";
    readonly kind: "normal" | "emphasis" | "weak";
    readonly hot: boolean;
  })[];
  readonly prose: readonly string[];
  readonly span: RelativeTextRange;
  readonly locations: {
    readonly connections?: readonly RelativeTextRange[];
    readonly prose: readonly RelativeTextRange[];
    readonly paths: readonly {
      readonly span: RelativeTextRange;
      readonly steps: readonly RelativeTextRange[];
      readonly links: readonly RelativeTextRange[];
      readonly spans: readonly RelativeTextRange[];
      readonly breakAfter: readonly RelativeTextRange[];
    }[];
  };
}
