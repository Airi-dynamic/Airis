function hasParallelSourceProofUpdates(jobs, previous, workers) {
  return jobs.some((job) => {
    if ((job.sourceExcerptAudit?.proofs?.length ?? 0) < workers) return false;
    const prior = previous.collections?.[job.collection]?.docs?.[job.id];
    if (prior?.sourceHash !== job.hash) return false;
    const pending = prior.sourceStatus?.diagnostics?.filter(
      ({ reason, markdownLine }) =>
        reason === "source-verification-pending" && Number.isSafeInteger(markdownLine),
    );
    return (pending?.length ?? 0) >= workers;
  });
}

/** Scheduling policy only; both paths must produce identical artifacts. */
export function documentExecutionMode({
  enabled,
  graphBudget,
  retained,
  previous,
  force,
  dirtyDocuments,
  jobs = [],
  runtimeChanged = false,
}) {
  if (!enabled) return { taskGraph: false, reason: "disabled" };
  if (graphBudget === null) return { taskGraph: false, reason: "graph-memory" };
  if (!retained || !previous) return { taskGraph: true, reason: "cold" };
  if (force || runtimeChanged) return { taskGraph: true, reason: force ? "forced" : "runtime-changed" };
  if (dirtyDocuments.length >= 8) return { taskGraph: true, reason: "many-bodies" };
  // The same Markdown can expose a full wave of independent regions when
  // deferred source proofs arrive. Let the existing graph admit these leaves.
  if (hasParallelSourceProofUpdates(jobs, previous, graphBudget.workers))
    return { taskGraph: true, reason: "source-proof-updates" };
  // A large body without a retained worker still inherits every unchanged
  // unit from its persisted unit directory, so it stays on the incremental
  // unit production path instead of a one-shot whole-document graph run.
  return { taskGraph: false, reason: "incremental" };
}
