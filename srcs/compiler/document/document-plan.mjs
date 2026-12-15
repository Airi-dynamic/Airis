import { captureDocumentPlan } from "../kernel/document-runtime.mjs";
import { titleFromAuthorTree } from "../../plugins/markdown/document-title-model.mjs";
import { assertContextSourceNode } from "../../plugins/sections/custom-block-validation.mjs";
import { isSectionEnd } from "../../plugins/sections/section-boundary.mjs";

/** Runs after review/source binding and before any section becomes a heading.
 * Units are occurrences, even when their content is byte-for-byte identical. */
export function planStructuredDocument(tree, file, analysis) {
  const document = file.path ?? "<input>";
  const title = titleFromAuthorTree(tree, document, (message) => file.message?.(message), {
    filename: !file.data?.reviewVersion,
  });
  const stack = [];
  const identityAt = file.data?.syntaxOccurrenceAt;
  const units = tree.children.map((node, ordinal) => {
    const record = analysis.byNode.get(node);
    // Mirrors repeat the next section fence and must not open a scope of their own.
    if (isSectionEnd(node)) stack.pop();
    else if (record?.section || (node.type === "heading" && !record?.mirror)) {
      const depth = record?.section?.depth ?? node.depth;
      while (stack.length && stack.at(-1).depth >= depth) stack.pop();
      if (record?.section) stack.push(record.section);
    }
    return {
      // Author occurrence survives insertion and movement. A standalone parse
      // makes the same initial allocation; generated nodes have a separate
      // namespace and never borrow another author occurrence by ordinal.
      occurrence: `${document}#unit-${identityAt ? (identityAt(node.position) ?? `generated-${ordinal}`) : `b${ordinal.toString(36)}`}`,
      kind: node.type === "code" ? `code:${node.lang ?? ""}` : node.type,
      start: node.position?.start.offset ?? null,
      end: node.position?.end.offset ?? null,
      section: stack.at(-1)?.id ?? null,
    };
  });
  const compilationUnits = compilationGroups(units, tree.children);
  return captureDocumentPlan({
    version: 2,
    document,
    title,
    sections: analysis.sections.map(({ section: value }) => [value.id, value]),
    units,
    compilationUnits,
  });
}

export function compilationGroups(units, nodes) {
  const compilationUnits = [];
  for (let index = 0; index < units.length; index++) {
    const node = nodes[index];
    let paired = false;
    if (node.type === "code" && node.lang === "context") {
      // Leave invalid adjacency to the normal located Context diagnostic.
      try {
        assertContextSourceNode(nodes[index + 1]);
        paired = true;
      } catch {}
    }
    const firstOccurrence = units[index].occurrence;
    compilationUnits.push({
      id: `${firstOccurrence}:compile`,
      kind: paired
        ? "context-source"
        : ["code", "paragraph", "heading", "definition"].includes(node.type)
          ? "block"
          : "region",
      occurrences: paired ? [units[index].occurrence, units[++index].occurrence] : [units[index].occurrence],
    });
  }
  return compilationUnits;
}
