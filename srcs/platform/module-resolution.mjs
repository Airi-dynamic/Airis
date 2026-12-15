import path from "node:path";

const extensions = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".json", ".css"];

/** Include absent higher-priority candidates so adding a module invalidates
 * cached graphs that previously resolved a different extension. */
export function clientDependencyCandidates(file) {
  const ext = path.extname(file);
  if (ext)
    return [".js", ".jsx"].includes(ext)
      ? [file, file.slice(0, -ext.length) + ".ts", file.slice(0, -ext.length) + ".tsx"]
      : [file];
  return [
    file,
    ...extensions.map((ext) => file + ext),
    ...extensions.map((ext) => path.join(file, "index" + ext)),
  ];
}

/** Extensionless module imports resolve to a suffixed file or directory index. */
export function moduleDependencyCandidates(file) {
  const candidates = clientDependencyCandidates(file);
  return path.extname(file) ? candidates : candidates.slice(1);
}
