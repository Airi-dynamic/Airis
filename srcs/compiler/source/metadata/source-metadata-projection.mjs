/** Exact source-delivery projection; no owner/evidence expansion belongs here. */
export function contextSourceTargets(metadata) {
  return metadata === null
    ? null
    : Object.values(metadata.references)
        .filter((entry) => entry.kind === "context")
        .flatMap((entry) => entry.targets.map(({ source, lines }) => ({ source, lines })));
}
