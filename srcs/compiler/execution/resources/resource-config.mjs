/** Pure configuration contract. Rendering may validate configuration, but must
 * not depend on host detection or the implementation of the task scheduler. */
export const PROFILE_NAMES = ["memory", "balanced", "speed"];
export function validateResources(config) {
  if (config === undefined) return [];
  const errors = [];
  if (!config || typeof config !== "object" || Array.isArray(config))
    return ["build.resources must be an object"];
  if (config.version !== 1) errors.push("build.resources.version must be 1");
  if (!["auto", "manual"].includes(config.policy))
    errors.push("build.resources.policy must be auto or manual");
  if (!PROFILE_NAMES.includes(config.defaultProfile))
    errors.push("build.resources.defaultProfile is invalid");
  if (
    config.profiles !== undefined &&
    (!config.profiles || typeof config.profiles !== "object" || Array.isArray(config.profiles))
  )
    return [...errors, "build.resources.profiles must be an object"];
  for (const [name, p] of Object.entries(config.profiles ?? {})) {
    if (!PROFILE_NAMES.includes(name) || !p || typeof p !== "object" || Array.isArray(p)) {
      errors.push(`invalid resource profile ${name}`);
      continue;
    }
    for (const k of Object.keys(p))
      if (!["memoryShare", "memoryGiB", "cpuShare"].includes(k))
        errors.push(`unknown resource setting ${name}.${k}`);
    for (const k of ["memoryShare", "cpuShare"])
      if (p[k] !== undefined && !(Number.isFinite(p[k]) && p[k] > 0 && p[k] <= 1))
        errors.push(`invalid ${name}.${k}`);
    if (p.memoryGiB !== undefined && !(Number.isFinite(p.memoryGiB) && p.memoryGiB > 0))
      errors.push(`invalid ${name}.memoryGiB`);
  }
  return errors;
}
