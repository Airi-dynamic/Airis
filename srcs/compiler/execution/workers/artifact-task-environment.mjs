/** Workers retain code and caches, never an earlier command's input proof.
 * Transport only invocation-owned keys, not arbitrary environment/secrets. */
const keys = new Set(["AIRI_COMPILER_OUTPUT_ROOT", "AIRI_COMPILER_LOCK_PATH", "AIRI_COMPILER_REPORT"]);
const owned = (key) => key.startsWith("AIRI_COMMAND_") || keys.has(key);
export function artifactTaskEnvironment(environment = process.env) {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => owned(key)));
}
export function applyArtifactTaskEnvironment(environment, target = process.env) {
  if (!environment || typeof environment !== "object" || Array.isArray(environment))
    throw Error("invalid artifact command environment");
  // Validate all fields before clearing anything, including hostile task data.
  for (const [key, value] of Object.entries(environment))
    if (!owned(key) || typeof value !== "string" || value.includes("\0"))
      throw Error("invalid artifact command environment key/value");
  for (const key of Object.keys(target))
    if (owned(key) && !Object.hasOwn(environment, key)) delete target[key];
  Object.assign(target, environment);
}
