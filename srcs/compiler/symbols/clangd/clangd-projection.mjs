import { keyOf } from "../../storage/content-identity.mjs";

/** Position queries share one reference list per compiler symbol identity, not one copy per token. */
export function compactClangdProjection(output) {
  if (output.projectionFormat === "position-relations/shared-references-1") return output;
  const groups = new Map();
  const symbols = output.symbols.map((symbol) => {
    if (!symbol.query || !symbol.identities?.length || !Array.isArray(symbol.references)) return symbol;
    const id = `references:${keyOf(symbol.identities)}`;
    if (!groups.has(id))
      groups.set(id, {
        id,
        name: "References",
        kind: "reference-group",
        status: "partial",
        identities: symbol.identities,
        definitions: [],
        references: symbol.references,
      });
    const { references, ...query } = symbol;
    return { ...query, referenceSymbol: id };
  });
  return {
    ...output,
    projectionFormat: "position-relations/shared-references-1",
    symbols: [...symbols, ...[...groups.values()].sort((a, b) => (a.id < b.id ? -1 : 1))],
  };
}
