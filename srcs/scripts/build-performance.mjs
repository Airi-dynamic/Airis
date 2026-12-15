/** Validated budgets for highlighting, search packing and content shards. */
const defaults = {
  shiki: { patterns: 8192, lineLength: 65536, lines: 2048, matchesPerLine: 2048, entries: 32768 },
  searchChunkChars: 32768,
  searchPackTargetBytes: 262144,
  searchPackMaxBytes: 524288,
  pageWarnBytes: 8388608,
  contentShardBudgetBytes: 131072,
  contentShardMinBytes: 4096,
};
export let buildPerformance = defaults;
export function configureBuildPerformance(value = {}) {
  const errors = [];
  const merge = (base, input, key) => {
    if (input === undefined) return structuredClone(base);
    if (base && typeof base === "object") {
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        errors.push(key + ": expected object");
        return base;
      }
      for (const k of Object.keys(input)) if (!(k in base)) errors.push(key + "." + k + ": unknown setting");
      return Object.fromEntries(Object.entries(base).map(([k, v]) => [k, merge(v, input[k], key + "." + k)]));
    }
    if (!Number.isInteger(input) || input < 1 || input > base * 8)
      errors.push(key + ": invalid positive budget");
    return input;
  };
  const result = merge(defaults, value, "build.performance");
  if (result.searchPackTargetBytes < 2048 || result.searchPackMaxBytes < 4096)
    errors.push("build.performance: search pack target >= 2048 and maximum >= 4096 bytes required");
  if (result.searchPackTargetBytes > result.searchPackMaxBytes)
    errors.push("build.performance.searchPackTargetBytes: exceeds searchPackMaxBytes");
  if (errors.length) throw Error(errors.join("\n"));
  buildPerformance = result;
  return result;
}
export function resolveAuditPerformance(value = {}) {
  const defaults = { samples: 5, maxRegressionRatio: 1.1 };
  for (const k of Object.keys(value))
    if (!(k in defaults)) throw Error("audits.performance." + k + ": unknown setting");
  const result = { ...defaults, ...value };
  if (!Number.isInteger(result.samples) || result.samples < 5 || result.samples % 2 !== 1)
    throw Error("audits.performance.samples: odd integer >= 5 required");
  if (
    !Number.isFinite(result.maxRegressionRatio) ||
    result.maxRegressionRatio < 1 ||
    result.maxRegressionRatio > 1.1
  )
    throw Error("audits.performance.maxRegressionRatio: 1..1.1 required");
  return result;
}
