import { relativePath } from "../symbols-contract.mjs";
import { isTestSource } from "../symbols-scope.mjs";
/** Match the existing native source admission contract. Excluded test source
 * is still fully delivered; it cannot become a fictitious compiled query file. */
export function goProjectVariantExpectedFiles(files) {
  return Object.entries(files)
    .filter(
      ([name, file]) => file.role !== "dependency" && file.language === "go" && !isTestSource(name, file),
    )
    .map(([name]) => name)
    .sort();
}
/** Full source delivery is NOT proof that a file was built in both targets.
 * Only each child's native compiled set controls semantic variant choice. */
export function goVariantAvailability(children) {
  if (!children || typeof children !== "object" || Array.isArray(children) || !Object.keys(children).length)
    throw Error("Go variant availability needs explicit child receipts");
  const availability = Object.create(null);
  for (const [variant, child] of Object.entries(children).sort(([a], [b]) => a.localeCompare(b, "en"))) {
    if (!/^[a-z][a-z0-9-]*$/u.test(variant) || !Array.isArray(child?.variantCompiled))
      throw Error("Go variant has no compiler-selected file set");
    const seen = new Set();
    for (const file of child.variantCompiled) {
      relativePath(file, "Go compiled variant file");
      if (!file.endsWith(".go") || seen.has(file))
        throw Error("invalid or duplicate Go compiled variant file");
      seen.add(file);
      (availability[file] ??= []).push(variant);
    }
  }
  return availability;
}
