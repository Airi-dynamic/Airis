import type { AnnotatedText, DslLabel, DslOrigin } from "./text.ts";

export interface OwnershipNode {
  readonly kind:
    | "note"
    | "object"
    | "owned"
    | "manual"
    | "borrow"
    | "unique"
    | "shared"
    | "raw"
    | "weak"
    | "ref"
    | "value";
  readonly item: DslLabel;
  readonly children: readonly OwnershipNode[];
  readonly origin: DslOrigin;
}
export interface OwnershipIR {
  readonly dialect: "ownership";
  readonly version: 1;
  readonly title: string;
  readonly heading: DslLabel;
  readonly trees: readonly {
    readonly title: DslLabel;
    readonly entries: readonly OwnershipNode[];
    readonly origin: DslOrigin;
  }[];
  readonly links: readonly {
    readonly from: string;
    readonly to: string;
    readonly kind: "s" | "r" | "d" | "b";
    readonly label: AnnotatedText<"prose">;
    readonly result: AnnotatedText<"prose">;
    readonly comment: AnnotatedText<"comment">;
    readonly hot: boolean;
    readonly sources: readonly string[];
    readonly files: readonly string[];
    readonly locs: readonly string[];
    readonly origin: DslOrigin;
  }[];
  readonly proses: readonly string[];
  readonly proseOrigins: readonly DslOrigin[];
  readonly origin: DslOrigin;
}
