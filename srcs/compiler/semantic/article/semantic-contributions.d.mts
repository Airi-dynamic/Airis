import type {
  SemanticDelivery,
  AuthorPlacementIndex,
  ContributionReplacement,
  DeliveryContribution,
} from "../../kernel/unit-contribution.ts";
type Observer = (work: Readonly<Record<string, number>>) => void;
export function hasNativeSemanticContributions(document: unknown): boolean;
export function semanticPayloads(
  document: SemanticDelivery,
): Generator<Omit<SemanticDelivery["parts"][number], "sourcePosition">>;
export function captureSemanticContributions(
  document: SemanticDelivery,
  index: AuthorPlacementIndex,
  onWork?: Observer,
): SemanticDelivery;
export function replaceSemanticContributions(
  document: SemanticDelivery,
  index: AuthorPlacementIndex,
  replacements: Iterable<ContributionReplacement>,
  onWork?: Observer,
): SemanticDelivery;
export function semanticContributions(
  document: SemanticDelivery,
  from?: number,
  to?: number,
): Generator<DeliveryContribution>;
