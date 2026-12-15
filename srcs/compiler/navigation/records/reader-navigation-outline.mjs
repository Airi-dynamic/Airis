/** Pure CommonMark navigation product. Source admission may supply its current
 * tree and plan; neither those objects nor its admission result are modified. */
import { requiredDocumentTitle } from "../../document/title/document-title.mjs";
import {
  analyzeStructuredDocument,
  assertStructuredFenceClosed,
} from "../../../plugins/sections/structured-document-model.mjs";
import { collectStructuredSections } from "../../../plugins/sections/structured-section-collection.mjs";
import { createReaderNavigation } from "../../../src/shared/navigation/reader-navigation.mjs";

export function readerNavigationOutline({ source, file, tree, plan, reviewVersion }) {
  try {
    // Clone only bound Contexts and their ancestors; the parsed source remains
    // untouched for the verifier and any other current-source consumers.
    const bind = (node) => {
      const binding =
        node.type === "code" && node.lang === "context"
          ? plan?.bindings.get(node.position?.start.offset)
          : null;
      const children = node.children?.map(bind);
      const changed = children?.some((child, index) => child !== node.children[index]);
      return binding || changed
        ? {
            ...node,
            ...(binding ? { data: { ...node.data, sourceBinding: binding } } : {}),
            ...(changed ? { children } : {}),
          }
        : node;
    };
    const bound = plan?.bindings.size ? bind(tree) : tree;
    for (const node of bound.children) assertStructuredFenceClosed(node, source);
    const sections = analyzeStructuredDocument(bound, {
      path: file,
      value: source,
      data: { reviewVersion },
    }).sections.map(({ section }) => section);
    return {
      title: requiredDocumentTitle(source, file, { filename: !reviewVersion }),
      sections: createReaderNavigation(sections.map((row) => ({ ...row, slug: row.id, text: row.topic })))
        .sections,
    };
  } catch {
    // Keep the expanded-source compatibility path and its diagnostic positions.
    const markdown = plan ? plan.expandedMarkdown() : source;
    const sections = [...collectStructuredSections(markdown, { filename: file, reviewVersion }).values()];
    return {
      title: requiredDocumentTitle(markdown, file, { filename: !reviewVersion }),
      sections: createReaderNavigation(sections.map((row) => ({ ...row, slug: row.id, text: row.topic })))
        .sections,
    };
  }
}
