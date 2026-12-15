/** Exact document-owned inputs consumed by renderDocument. Compiler plans,
 * proofs, source manifests and delivery references are not template content.
 * Keep renderer and slot-collision admission on this same projection so an
 * opaque persistent plan is never enumerated by incidental JSON serialization. */
export function documentPageContent(document) {
  if (
    typeof document?.html !== "string" ||
    !Array.isArray(document.headings) ||
    !document.metadata ||
    !Array.isArray(document.metadata.sections)
  )
    throw Error("invalid document page content");
  return {
    html: document.html,
    headings: document.headings,
    metadata: { title: document.metadata.title, sections: document.metadata.sections },
  };
}
