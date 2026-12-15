import type { AnnotatedText } from "./text.ts";
export type ContextPhase = "external_entry" | "upstream" | "overview" | "downstream" | "external_exit";
/** Markdown body is a deferred semantic fragment. Parsing/lowering remains in
 * the existing region executor, not in the whole-document preparation pass. */
export interface ContextBody {
  readonly kind: "markdown";
  readonly source: string;
}
export interface ContextSource {
  readonly location: string;
  readonly note: AnnotatedText<"prose">;
}
export interface ContextCard {
  readonly title: AnnotatedText<"code">;
  readonly body: ContextBody;
  readonly sources: readonly ContextSource[];
}
type ContextCase = ContextCard & {
  readonly type: "success" | "retry" | "failure" | "neutral";
  readonly label: string;
};
export type ContextCollection =
  | {
      readonly type: "sequence" | "facets";
      readonly items: readonly ContextCard[];
      readonly cases?: null;
      readonly common?: ContextCard | null;
    }
  | {
      readonly type: "cases";
      readonly items: null;
      readonly cases: readonly ContextCase[];
      readonly common: ContextCard | null;
    };
/** Region transfer data retains semantic input, not a preallocated Web tree.
 * Occurrence identifiers are allocated by the document and replayed in order. */
export interface ContextPresentationPlan {
  readonly version: 2;
  readonly model: ContextIR;
  readonly identities: { readonly body: string; readonly details: readonly string[] };
}
export interface ContextIR {
  readonly dialect: "context";
  readonly version: 1;
  readonly source: string;
  readonly range: string;
  readonly schema?: "legacy/1";
  readonly phaseOrder: readonly ContextPhase[];
  /** Retained source projection for conservation and legacy source tools.
   * Rendering consumes the cards/plain phases, not these duplicated strings. */
  readonly phases: Readonly<Partial<Record<ContextPhase, string>>>;
  readonly semantics: Readonly<
    Partial<Record<Exclude<ContextPhase, "overview">, ContextCollection>> & {
      overview?: {
        readonly type: "overview";
        readonly body: ContextBody;
        readonly sources: readonly ContextSource[];
      };
    }
  > | null;
  readonly plainPhases: Readonly<
    Partial<Record<ContextPhase, { readonly body: ContextBody; readonly sources: readonly ContextSource[] }>>
  >;
  readonly references: readonly {
    readonly path: string;
    readonly side: "before" | "after";
    readonly start: number;
    readonly lines: readonly string[];
  }[];
  readonly symbol: string;
  readonly primarySymbol: string;
  readonly secondarySymbols: readonly string[];
  readonly symbols: readonly string[];
  readonly symbolWarnings: readonly string[];
}
