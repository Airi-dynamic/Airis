/** Phased PRE separates an explicitly source-only delivery from corruption.
 * It never changes a feature's status and never waives missing answers in an
 * already-semantic provider. Browser-visible migration notices remain required. */
import { READER_LANGUAGES } from "../symbols/acceptance/symbols-acceptance.mjs";
import { semanticProviderLanguage } from "../symbols/providers/symbols-language.mjs";
export function classifyReleaseMigration(report) {
  const deferred = [],
    failures = [];
  for (const failure of report.failures) {
    const row = report.deliveries.find(
      (row) =>
        row.page === failure.page &&
        row.artifact === failure.artifact &&
        row.project === failure.project &&
        row.file === failure.file &&
        row.snapshot === failure.snapshot &&
        row.request === failure.request &&
        row.language === failure.language &&
        row.lockMatches === true,
    );
    const contexts = failure.contexts;
    const sourceOnly =
      failure.reason === "missing-semantic-provider" &&
      row &&
      Array.isArray(contexts) &&
      contexts.length > 0 &&
      contexts.every((variant) =>
        row.contextCoverage?.some(
          (context) =>
            context.variant === variant &&
            context.sourceHash === failure.sourceHash &&
            context.coverage?.status === "source-only" &&
            context.coverage.actions?.definition === "not-applicable" &&
            context.coverage.actions?.references === "not-applicable",
        ),
      );
    if (!sourceOnly) {
      failures.push(failure);
      continue;
    }
    deferred.push({
      ...failure,
      index: row.index.hash,
      state: "not-integrated",
      reason: "source-only-root",
      requiredBrowserCheck: "migration-notice",
      boundary:
        "Source navigation and copy only; semantic integration remains pending, not unsupported or successful.",
    });
  }
  return {
    ...report,
    failures,
    status: failures.length
      ? "failed"
      : deferred.length
        ? "requires-browser-acceptance-with-migration-boundaries"
        : report.status,
    totals: { ...report.totals, failures: failures.length },
    migrationCoverage: {
      policy: "phased-pre/1",
      deferred,
      sourceOnlyBlocks: deferred.length,
      integrityFailures: failures.length,
      complete: false,
    },
    preMigrationFailures: report.failures,
  };
}

export function isDeferredReleaseSample(report, sample) {
  const contexts = sample.contextCoverage ?? [];
  const variant = sample.variant ?? "default";
  return (
    contexts.some((context) => context.variant === variant && context.coverage?.status === "source-only") &&
    report.migrationCoverage?.policy === "phased-pre/1" &&
    report.migrationCoverage.deferred.some(
      (row) =>
        row.page === sample.page &&
        row.artifact === sample.artifact &&
        row.project === sample.project &&
        row.index === sample.index?.hash &&
        row.file === sample.file &&
        row.sourceHash === sample.fileSourceHash &&
        row.contexts.includes(variant),
    )
  );
}

/** Derive the source-only boundary from the audited delivery, never from the
 * browser's disabled menu or a language-name heuristic. */
export function releaseSampleBoundary(report, sample) {
  if (isDeferredReleaseSample(report, sample))
    return { kind: "deferred", check: "migration-notice", reason: "not-integrated" };
  const matched = report.deliveries?.some(
    (item) =>
      item.page === sample.page &&
      item.artifact === sample.artifact &&
      item.project === sample.project &&
      item.file === sample.file &&
      item.index?.hash === sample.index?.hash &&
      item.lockMatches === true &&
      item.status === "out-of-scope" &&
      item.contextCoverage?.some(
        (context) =>
          context.variant === (sample.variant ?? "default") &&
          context.sourceHash === sample.fileSourceHash &&
          ((context.coverage?.status === "source-only" &&
            context.coverage.actions?.definition === "not-applicable" &&
            context.coverage.actions?.references === "not-applicable") ||
            (context.coverage === undefined &&
              context.scope?.policy === "reader-languages/1" &&
              context.scope.required === false &&
              context.scope.language === semanticProviderLanguage(item.language) &&
              !READER_LANGUAGES.includes(context.scope.language))),
      ),
  );
  return matched
    ? { kind: "source-only", check: "capability-boundary", reason: "language-out-of-scope" }
    : undefined;
}
