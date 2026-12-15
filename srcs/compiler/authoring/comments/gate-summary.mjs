/** Small user-facing accounting; evidence stays in collection receipts. */
export function summarizeGates(gates, { outputGcPending = 0 } = {}) {
  const automaticRepairs = [],
    degraded = [],
    sources = [],
    maintenance = [];
  let ready = 0,
    reused = 0;
  for (const [collection, entry] of Object.entries(gates ?? {})) {
    for (const unit of entry?.semantics ?? []) {
      if (unit.state === "ready") ready++;
      if (unit.reused) reused++;
      if (unit.repaired) automaticRepairs.push({ collection, project: unit.project, root: unit.root });
      if (unit.state === "degraded")
        degraded.push({
          collection,
          project: unit.project,
          document: unit.document,
          reason: unit.reason,
          code: unit.code,
          failedUnits: unit.failedUnits,
          sourceOmissions: unit.sourceOmissions,
          root: unit.root,
          retryAt: unit.retryAt,
          cooledDown: Boolean(unit.cooledDown),
        });
      if (unit.state?.startsWith("retired-")) maintenance.push({ collection, ...unit });
    }
    for (const item of entry?.sources ?? []) {
      const pending = item.diagnostics?.filter((d) => d.reason !== "orphan-reference") ?? [];
      if (pending.length) sources.push({ collection, document: item.document, diagnostics: pending });
      for (const orphan of item.diagnostics?.filter((d) => d.reason === "orphan-reference") ?? [])
        maintenance.push({ collection, document: item.document, ...orphan });
    }
  }
  return {
    ready,
    reused,
    automaticRepairs,
    degraded,
    sources,
    maintenance,
    outputCleanupPending: outputGcPending,
  };
}
