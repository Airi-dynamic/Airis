import type { AnnotatedText, AnnotationText, DslOrigin } from "./text.ts";
export type FiletreeKind = "dir" | "file" | "region" | "symbol";
export interface FiletreeEntry {
  readonly kind: FiletreeKind;
  readonly label: AnnotatedText<"code" | "prose">;
  readonly atoms: readonly AnnotatedText<"code">[] | null;
  readonly labelRole: "" | "path-list" | "symbol-list";
  readonly role: "structural" | "comment";
  readonly type: AnnotatedText<"code"> | null;
  readonly description: AnnotatedText<"comment"> | null;
  readonly important: boolean;
  readonly annotations: AnnotationText<"comment">;
  readonly children: readonly FiletreeEntry[];
  readonly origin: DslOrigin;
}
export interface FiletreeIR {
  readonly dialect: "filetree";
  readonly version: 1;
  readonly title: string;
  readonly roots: readonly FiletreeEntry[];
  readonly prose: readonly string[];
  readonly proseOrigins: readonly DslOrigin[];
  readonly origin: DslOrigin;
}
