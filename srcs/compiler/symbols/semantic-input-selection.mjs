/** Declared collector assets, not every language's installed asset inventory.
 * Native absolute tool/dependency paths are authenticated separately by the
 * existing adapter inventories. This selection never changes their identities.
 * Generic guide cards ship with the framework under srcs/. assets/symbol-guides
 * is the site's guide supplement (authenticated by guidesSha256) and the only
 * implicit site selection; every other asset, including dependency manifests,
 * is selected by the locked project declaration. */
import { relativePath } from "./symbols-contract.mjs";

export function semanticAssetPaths(projects) {
  const paths = new Set(["assets/symbol-guides"]);
  function visit(value) {
    if (typeof value === "string" && value.startsWith("assets/")) {
      relativePath(value, "declared semantic asset");
      paths.add(value);
    } else if (Array.isArray(value)) for (const item of value) visit(item);
    else if (value && typeof value === "object") for (const item of Object.values(value)) visit(item);
  }
  for (const project of projects) visit(project.configuration);
  return [...paths].sort();
}

export function minimalInputPaths(paths) {
  const unique = [...new Set(paths)];
  return unique.filter((name) => !unique.some((other) => other !== name && name.startsWith(other + "/")));
}
