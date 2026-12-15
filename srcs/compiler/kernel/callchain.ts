import type { AnnotatedText, DslLabel, DslOrigin } from "./text.ts";
export type CallchainKind = "code" | "cond" | "prose" | "band" | "wave" | "unwind";
export interface CallchainEntry {
  readonly item: Omit<DslLabel, "kind"> & { readonly kind: CallchainKind };
  readonly callable: AnnotatedText<"code"> | null;
  readonly role: "structural" | "annotation" | "comment";
  readonly children: readonly CallchainEntry[];
  readonly origin: DslOrigin;
}
export interface CallchainIR {
  readonly dialect: "calltree";
  readonly version: 1;
  readonly title: string;
  readonly roots: readonly CallchainEntry[];
  readonly prose: readonly string[];
  readonly proseOrigins: readonly DslOrigin[];
  readonly origin: DslOrigin;
}
