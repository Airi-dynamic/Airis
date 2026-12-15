/** Semantic inline text. Owner coordinates and frozen source identities live on
 * the containing record, so equal labels can safely share this immutable value. */
export type TextRole = "prose" | "label" | "comment" | "code";
export type InlineNode =
  | { readonly kind: "text" | "code"; readonly text: string }
  | { readonly kind: "break"; readonly hard: boolean }
  | { readonly kind: "strong" | "emphasis" | "delete"; readonly children: readonly InlineNode[] }
  | {
      readonly kind: "link";
      readonly href: string;
      readonly title: string | null;
      readonly children: readonly InlineNode[];
    };
export interface AnnotatedText<Role extends TextRole = TextRole> {
  readonly version: 1;
  readonly role: Role;
  readonly language: string;
  readonly source: string;
  readonly nodes: readonly InlineNode[];
}
export interface SourceAnnotation<Role extends "prose" | "comment" = "comment"> {
  readonly location: string;
  readonly note?: AnnotatedText<Role>;
}
export interface AnnotationText<
  Role extends "prose" | "comment" = "prose" | "comment",
  SourceRole extends "prose" | "comment" = "comment",
> {
  readonly sources: readonly SourceAnnotation<SourceRole>[];
  readonly note?: AnnotatedText<Role>;
}
export interface MatrixLabel {
  readonly raw: string;
  readonly text: AnnotatedText<"prose">;
  readonly result: AnnotatedText<"prose"> | null;
  readonly comment: AnnotatedText<"comment"> | null;
  readonly hot: boolean;
  readonly sources: readonly SourceAnnotation[];
}
export interface MatrixIR {
  readonly dialect: "table";
  readonly version: 1;
  readonly title: string;
  readonly corner: MatrixLabel;
  readonly columns: readonly MatrixLabel[];
  readonly rows: readonly {
    readonly head: MatrixLabel;
    readonly origin: {
      readonly coordinateSpace: "dsl-body";
      readonly range: RelativeTextRange | null;
      readonly bands: readonly (RelativeTextRange | null)[];
    };
    /** Null is a continuation slot, not a missing value to be shifted left. */
    readonly bands: readonly (readonly (MatrixLabel | null)[])[];
  }[];
  readonly prose: readonly string[];
  readonly origin: {
    readonly coordinateSpace: "dsl-body";
    readonly range: RelativeTextRange | null;
    readonly corner: RelativeTextRange | null;
    readonly columns: RelativeTextRange | null;
    readonly prose: readonly (RelativeTextRange | null)[];
  };
}
/** Relative to the fence body, never a frozen source-file byte range. */
export interface RelativeTextRange {
  readonly start: { readonly line: number; readonly column: number; readonly offset: number };
  readonly end: { readonly line: number; readonly column: number; readonly offset: number };
}

/** Labels retain lexical roles, citations and control markers independently of
 * their eventual DOM. Text fields contain parsed inline syntax, never HTML. */
export interface DslLabel<
  Text extends TextRole = "prose" | "code",
  SourceNote extends "prose" | "comment" = "comment",
> {
  readonly text: AnnotatedText<Text>;
  readonly ret: AnnotatedText<"prose" | "code"> | null;
  readonly note: AnnotatedText<"prose" | "comment"> | null;
  readonly type: AnnotatedText<"code"> | null;
  readonly peer: AnnotatedText<"code"> | null;
  readonly rpc: AnnotatedText<"code"> | null;
  readonly kind: "code" | "prose" | "cond" | "unwind";
  readonly hot: boolean;
  readonly bullet: boolean;
  readonly anchor: string;
  readonly file: string;
  readonly loc: string;
  readonly tags: readonly { readonly file: string; readonly loc: string }[];
  readonly annotations: AnnotationText<"prose" | "comment", SourceNote>;
}
export interface DslOrigin {
  readonly coordinateSpace: "dsl-body";
  readonly range: RelativeTextRange | null;
}
