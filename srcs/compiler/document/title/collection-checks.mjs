/** Collection policy is captured with the publication, never inferred from a path. */
export const commentsEnabled = (config) => config?.checks?.comments !== false;
export const sourcesEnabled = (config) => config?.checks?.sources !== false;
export const sectionContextRequired = (config) => config?.checks?.sectionContext !== false;
export const minimapEnabled = (config) => config?.minimap !== false;
export function assertCollectionSourceAdmission(documents, config, audience) {
  if (audience !== "publish" || !sourcesEnabled(config)) return;
  for (const document of documents) {
    const unresolved = [
      ...(document.sourceDiagnostics ?? []),
      ...(document.sourceExcerptAudit?.sourceProofUnverified ?? []),
    ].filter((issue) => issue.reason !== "orphan-reference");
    if (unresolved.length)
      throw Error(
        `${document.sourcePath}: source verification failed before semantic collection: ${unresolved.map(failure).join("; ")}`,
      );
  }
}
/** A refusal is actionable only when it names the source that failed and why. */
function failure(issue) {
  const target = issue.source ?? issue.id ?? "unknown source",
    cause = issue.error ?? issue.code;
  return cause ? `${issue.reason} ${target}: ${cause}` : `${issue.reason} ${target}`;
}
