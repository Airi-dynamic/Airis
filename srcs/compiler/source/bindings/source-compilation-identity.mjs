/** Excerpt review depends on compilation inputs, not collection work plans.
 * This deliberately conservative projection is NOT a semantic-answer cache key.
 * Service/toolchain assets, environment, settings, dependencies, unknown fields
 * and every variant remain inputs. Location rebasing needs separate evidence.
 */
import { canonical, digest } from "../../storage/content-identity.mjs";

const operational = new Set([
  "adapterSha256",
  "candidateToolSha256",
  "queryCacheDirectory",
  "requestTimeoutMs",
  "initializeTimeoutMs",
  "indexTimeoutMs",
  "diagnosticTimeoutMs",
]);
const queryScope = new Set([
  "seeds",
  "limits",
  "enforceBudget",
  "runtimeTimeoutMs",
  "cacheImportedGoSyntax",
  "cacheImportedPythonSyntax",
  "dependencyPolicy",
  "deliveryPolicy",
  "externalPolicy",
  "positionFailurePolicy",
  "dependencyExpansionRelations",
  "implementationPolicy",
]);
const record = (value) => value && typeof value === "object" && !Array.isArray(value);
function provider(value) {
  if (!record(value)) return value;
  const result = {};
  for (const [key, field] of Object.entries(value)) {
    if (operational.has(key)) continue;
    if (key === "variants" && record(field)) {
      result[key] = Object.fromEntries(Object.entries(field).map(([name, item]) => [name, provider(item)]));
    } else if (key === "scope" && record(field)) {
      const remaining = Object.fromEntries(Object.entries(field).filter(([name]) => !queryScope.has(name)));
      if (Object.keys(remaining).length) result[key] = remaining;
    } else if (key === "options" && record(field)) {
      const remaining = Object.fromEntries(
        Object.entries(field).filter(([name]) => name !== "readerFeatures"),
      );
      if (Object.keys(remaining).length) result[key] = remaining;
    } else result[key] = field;
  }
  return result;
}
function legacyCompilationConfiguration(configuration) {
  if (!record(configuration)) return configuration;
  // The recovery locator is outside compilation semantics, including legacy
  // forms that still carry delivered sourceFiles in their binding digest.
  return Object.fromEntries(
    Object.entries(configuration)
      .filter(([key]) => key !== "sourceArchive")
      .map(([key, value]) => [
        key,
        ["providers", "partialProviders"].includes(key) && Array.isArray(value) ? value.map(provider) : value,
      ]),
  );
}
export function sourceCompilationConfiguration(configuration) {
  const projected = legacyCompilationConfiguration(configuration);
  if (!record(projected)) return projected;
  const result = { ...projected };
  // This locator can only restore source objects already named by exact
  // generated-input/header hashes. Moving their recovery copy changes no
  // compilation bytes, flags or source ownership.
  delete result.sourceArchive;
  // Delivered file membership is a query plan. Actual source and dependency
  // bytes remain in the frozen source proof and compiler context respectively.
  delete result.sourceFiles;
  if (record(configuration.clangd)) {
    const value = provider(configuration.clangd);
    if (record(value.bazel)) {
      value.bazel = { ...value.bazel };
      delete value.bazel.hostSdk;
      delete value.bazel.opensslPrefix;
    }
    delete value.ranges;
    delete value.indexJobs;
    if (record(value.scope)) {
      value.scope = { ...value.scope };
      delete value.scope.candidateCountPolicy;
      if (!Object.keys(value.scope).length) delete value.scope;
    }
    result.clangd = value;
  }
  return result;
}
export function sourceCompilationDigest(configuration) {
  // Object insertion order is serialization, not a compilation input. Arrays
  // (flags, provider order, module resolution order) deliberately stay ordered.
  return digest(canonical(sourceCompilationConfiguration(configuration)));
}
export function sourceCompilationDigests(configuration) {
  const projected = sourceCompilationConfiguration(configuration);
  const legacy = legacyCompilationConfiguration(configuration);
  return new Set([
    digest(canonical(projected)),
    digest(JSON.stringify(projected)),
    digest(canonical(legacy)),
    digest(JSON.stringify(legacy)),
    digest(JSON.stringify(configuration)),
  ]);
}

/** Legacy full-config evidence is accepted only against that exact config.
 * This does not infer a prior configuration from today's collector options. */
export function matchesSourceCompilationDigest(configuration, value) {
  return sourceCompilationDigests(configuration).has(value);
}
export function legacyCompatibleSourceResolution(actual, previous, configuration) {
  if (
    !matchesSourceCompilationDigest(configuration, previous?.configurationDigest) ||
    !matchesSourceCompilationDigest(configuration, actual?.configurationDigest)
  )
    return actual;
  return { ...actual, configurationDigest: previous.configurationDigest };
}
