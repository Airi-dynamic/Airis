/** Relative syntax identity and generated delivery have separate owners. */
export interface AuthorPoint {
  readonly offset: number;
  readonly line: number;
  readonly column: number;
}
export interface AuthorRange {
  readonly start: AuthorPoint;
  readonly end: AuthorPoint;
}
export interface LiteralDelivery {
  readonly kind: "literal";
  readonly text: string;
  readonly sourceOccurrences?: {
    readonly version: 1;
    readonly ranges: readonly {
      readonly from: number;
      readonly to: number;
      readonly occurrence: string;
      readonly offset: number;
    }[];
  };
}
export interface BlockDelivery {
  readonly kind: "block";
  readonly version: number;
  readonly body: string;
  readonly input: string;
  readonly utf16Length: number;
  readonly utf8Bytes: number;
  readonly sourcePosition?: AuthorRange | null;
}
export type DeliveryPart = LiteralDelivery | BlockDelivery;
export interface SemanticDelivery {
  readonly version: number;
  readonly parts: readonly DeliveryPart[];
}
export interface AuthorPlacementIndex {
  at(ordinal: number): { readonly block: { readonly position: AuthorRange } } | null;
  entries(): Iterable<{ readonly block: { readonly position: AuthorRange } }>;
  containing(offset: number): { readonly ordinal: number } | null;
}
export interface ContributionReplacement {
  readonly partIndex: number;
  readonly ordinal: number;
  readonly part: DeliveryPart;
}
export interface DeliveryContribution {
  readonly ordinal: number;
  readonly part: DeliveryPart;
}
