import type { Dependency, QueryTrace } from "./query.ts";

export interface QueryDependencyChange {
  readonly kind: Dependency["kind"];
  readonly key: string;
  readonly before: string | null;
  readonly after: string | null;
}

/** Compare captured decisions, not a guessed history of the CAS. A missing
 * recipe/decision from an older or third-party store remains unknown. This
 * analysis is observer-side and never authorizes cache reuse. */
export function explainQueryTransition(previous: QueryTrace, current: QueryTrace) {
  const validate = (trace: QueryTrace) => {
    if (
      !trace ||
      !["computed", "reused", "failed"].includes(trace.event) ||
      typeof trace.query !== "string" ||
      !trace.query ||
      typeof trace.key !== "string" ||
      !trace.key ||
      !Number.isSafeInteger(trace.version) ||
      trace.version < 1 ||
      !(trace.resultDigest === null || typeof trace.resultDigest === "string") ||
      !Array.isArray(trace.dependencies)
    )
      throw Error("query explanation requires terminal traces with identities");
    const dependencies = new Map<string, Dependency>();
    for (const dependency of trace.dependencies) {
      if (
        !dependency ||
        !["input", "query"].includes(dependency.kind) ||
        typeof dependency.key !== "string" ||
        typeof dependency.digest !== "string"
      )
        throw Error("invalid observed query dependency");
      const identity = JSON.stringify([dependency.kind, dependency.key]);
      const old = dependencies.get(identity);
      if (old && old.digest !== dependency.digest) throw Error("conflicting observed query dependency");
      dependencies.set(identity, dependency);
    }
    return dependencies;
  };
  const before = validate(previous),
    after = validate(current);
  if (previous.query !== current.query) throw Error("cannot compare different compiler queries");
  const changes: QueryDependencyChange[] = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(key),
      next = after.get(key);
    if (old?.digest !== next?.digest) {
      const dependency = next ?? old!;
      changes.push(
        Object.freeze({
          kind: dependency.kind,
          key: dependency.key,
          before: old?.digest ?? null,
          after: next?.digest ?? null,
        }),
      );
    }
  }
  const beforeRecipe = previous.cache?.implementation,
    afterRecipe = current.cache?.implementation;
  return Object.freeze({
    format: "docs/query-transition/1" as const,
    query: current.query,
    requestChanged: previous.key !== current.key,
    versionChanged: previous.version !== current.version,
    implementationChanged: beforeRecipe && afterRecipe ? beforeRecipe !== afterRecipe : null,
    dependencies: Object.freeze(changes),
    result:
      previous.resultDigest === null || current.resultDigest === null
        ? "unavailable"
        : previous.resultDigest === current.resultDigest
          ? "unchanged"
          : "changed",
    decision: current.cache ? Object.freeze({ ...current.cache }) : null,
  });
}
