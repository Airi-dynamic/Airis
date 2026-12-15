import { placeDocumentHtml, documentWebId } from "../../document/input/document-identity-placement.mjs";
import { readSemanticBlock, persistSemanticBlock } from "../../semantic/blocks/semantic-block-ir.mjs";
import { mapLiteralSourceOccurrences } from "../../document/syntax/literal-source-occurrences.mjs";
import { keyOf } from "../../storage/content-identity.mjs";

/** Placement changes Web names/links, never domain inputs or source ranges.
 * Each derived block re-enters the ordinary authenticated delivery producer. */
export function sourceContributionPlacement(store, namespace, location) {
  const place = async (part, signal) => {
    signal?.throwIfAborted();
    if (part.kind === "literal") {
      const placed = mapLiteralSourceOccurrences(part, (html) =>
        placeDocumentHtml(html, namespace, location),
      );
      if (placed.text === part.text) return part;
      // Analysis spans refer to the original spelling. The native article
      // producer derives new spans from these relocated literal bytes.
      const { preparedWeb: _prepared, ...literal } = placed;
      return literal;
    }
    const html = await readSemanticBlock(store, part);
    const placed = placeDocumentHtml(html, namespace, location);
    if (placed === html) return part;
    const reference = await persistSemanticBlock(
      store,
      placed,
      ["source-contribution-placement/1", part.input, part.body, namespace, location],
      part.sourcePosition,
    );
    signal?.throwIfAborted();
    return {
      ...part,
      ...reference,
      ...(part.sourceBindings
        ? {
            sourceBindings: part.sourceBindings.map((binding) => ({
              ...binding,
              target: documentWebId(binding.target, namespace),
            })),
          }
        : {}),
    };
  };
  place.identity = keyOf("source-contribution-placement/1", namespace, location);
  place.nativePlacement = { namespace, location, identity: place.identity };
  place.input = (part) =>
    keyOf("source-contribution-placement/1", part.input, part.body, namespace, location);
  return place;
}
