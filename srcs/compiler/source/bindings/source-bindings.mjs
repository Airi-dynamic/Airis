/** Resolve an authored source against its exact frozen project binding. */
import path from "node:path";
import { relativePath } from "../../symbols/symbols-contract.mjs";

export function resolveSymbolSource(binding, source, range) {
  if (binding.kind === "example") throw Error(`example document contains a source context: ${source}`);
  relativePath(source, "context source");
  let item = binding;
  if (binding.sources) {
    item =
      binding.sources.find((candidate) => candidate.prefix && source.startsWith(candidate.prefix + "/")) ??
      binding.sources.find((candidate) => candidate.default === true);
    if (!item) {
      const error = Error(`context has no exact project binding: ${source}`);
      error.code = "UNBOUND_SOURCE_PROJECT";
      throw error;
    }
    if (item.prefix) source = source.slice(item.prefix.length + 1);
  }
  const contextProject = binding.contextProjects?.find(
    (candidate) => candidate.source === source && candidate.range === range,
  );
  source = item.aliases?.[source] ?? path.posix.join(item.sourceBase ?? ".", source);
  relativePath(source);
  return { project: contextProject?.project ?? item.project, source };
}
