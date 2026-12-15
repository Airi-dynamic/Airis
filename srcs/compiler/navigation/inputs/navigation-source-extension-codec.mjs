/** Source-only delivery is additive over a completed semantic input. It does
 * not claim dependency independence for an edited source or query domain. */
import { digest } from "../../storage/content-identity.mjs";
import { relativePath } from "../../symbols/symbols-contract.mjs";

export function sourceFileInventory(files, { sourceOnly = false } = {}) {
  const rows = [];
  for (const [name, file] of Object.entries(files)) {
    relativePath(name);
    if (!file || typeof file.text !== "string" || digest(Buffer.from(file.text)) !== file.hash)
      throw Error("source changed while producing navigation: " + name);
    if (sourceOnly && Object.keys(file).some((key) => !["text", "hash"].includes(key)))
      throw Error("source extension cannot introduce semantic metadata");
    rows.push([
      name,
      { hash: file.hash, language: file.language ?? null, scoped: Boolean(file.semanticScope) },
    ]);
  }
  return Object.fromEntries(rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function sourceExtensionManifest(base, added, descriptors) {
  if (
    added.sections.symbols.records ||
    added.sections.guides.records ||
    added.sections.occurrences.records ||
    added.hoverState !== "absent" ||
    added.scoped
  )
    throw Error("source extension must contain only source files");
  return {
    schema: "NavigationInputManifest/1",
    sections: { ...base.sections },
    fileCount: base.fileCount + added.fileCount,
    scoped: base.scoped,
    hoverState: base.hoverState,
    sourceExtension: descriptors,
  };
}
