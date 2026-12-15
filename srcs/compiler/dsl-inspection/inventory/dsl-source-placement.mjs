import { digest } from "../../storage/content-identity.mjs";
import { bindDocumentOrigin } from "../../document/input/document-origin.mjs";
import { documentWebId } from "../../document/input/document-identity-placement.mjs";
import { sourceContributionPlacement } from "../../source/composition/source-contribution-placement.mjs";

/** Relocate an admitted source without changing its original native content.
 * The host's document lifetime and page publication do not participate in
 * this semantic placement recipe. */
export function placeDslSource({ compiled: original, syntax, data, source, pageRelative, store }) {
  if (!original.semanticDocument || !original.documentPlan || !syntax) return null;
  const namespace = digest(source.identity);
  const compiled = {
    ...original,
    headings: original.headings.map((heading) => ({
      ...heading,
      slug: documentWebId(heading.slug, namespace),
    })),
    metadata: {
      ...original.metadata,
      sections: (original.metadata.sections ?? []).map(([id, section]) => [
        documentWebId(id, namespace),
        { ...section, id: documentWebId(section.id, namespace) },
      ]),
    },
  };
  bindDocumentOrigin(compiled, original.documentPlan, {
    namespace,
    inputDigest: source.digest,
    syntax,
    relocateBindings: true,
  });
  return {
    compiled,
    analysisKey: data.analysisKey,
    placeContribution: sourceContributionPlacement(
      store,
      namespace,
      pageRelative == null ? null : { source: data.task.relative, target: pageRelative },
    ),
  };
}
