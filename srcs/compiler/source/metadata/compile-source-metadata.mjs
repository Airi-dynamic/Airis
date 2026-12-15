/** Compiler input projection only. Durable provenance and maintenance readers
 * retain the complete verified history; rendering uses current bindings. */
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export function compileSourceMetadataChildPath(path, key) {
  if (!path || typeof key !== "string") return null;
  if (path.length === 0) return key === "references" ? ["references"] : null;
  if (path.length === 1 && path[0] === "references") return ["references", key];
  if (path.length === 2 && path[0] === "references") return key === "binding" ? [...path, key] : null;
  return null;
}
export function omitCompileSourceMetadataField(path, key) {
  return path?.length === 3 && path[0] === "references" && path[2] === "binding" && key === "priorProject";
}
/** Copy only changed ancestors, preserving every other value and key order.
 * The same path rule applies to an inline codec subtree and to eager inputs. */
export function projectCompileSourceMetadataAtPath(value, path = [], onOmit) {
  if (!path || !record(value)) return value;
  let changed = false;
  const entries = [];
  for (const [key, child] of Object.entries(value)) {
    if (omitCompileSourceMetadataField(path, key)) {
      changed = true;
      onOmit?.();
      continue;
    }
    const next = compileSourceMetadataChildPath(path, key);
    const projected = next ? projectCompileSourceMetadataAtPath(child, next, onOmit) : child;
    changed ||= projected !== child;
    entries.push([key, projected]);
  }
  return changed ? Object.fromEntries(entries) : value;
}
export const projectCompileSourceMetadata = (value) => projectCompileSourceMetadataAtPath(value);
