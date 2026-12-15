/** A provider consumes its declared commands, environment, source inputs and
 * their symlink targets. Historical inventories also packed unrelated tools;
 * those are not prerequisites for rebuilding this provider on another host. */
import { SNAPSHOT_GO_VERSIONS } from "../../symbols/go/go-source-build-identity.mjs";
import path from "node:path";

export function declaredRuntimeRoots(manifest, configuration) {
  // These formal providers declare the launcher/SDK paths and every semantic
  // source root. Other historical services keep their complete inventory
  // until their producer contract identifies any implicit runtime inputs.
  if (
    !["v0.17.1", ...SNAPSHOT_GO_VERSIONS, "v0.17.1+docs.error-method.12", "1.31.0", "1.50.0"].includes(
      configuration.server?.version,
    )
  )
    return manifest.roots;
  const strings = [];
  const visit = (value) => {
    if (typeof value === "string") strings.push(value);
    else if (value && typeof value === "object") for (const item of Object.values(value)) visit(item);
  };
  visit(configuration);
  const selected = new Set(manifest.roots.filter((row) => strings.some((value) => value.includes(row.root))));
  const pending = [...selected];
  while (pending.length) {
    const row = pending.pop();
    for (const file of row.files) {
      if (file.link === undefined) continue;
      const target = path.resolve(row.root, path.dirname(file.path), file.link);
      const owner = manifest.roots.find(
        (entry) => target === entry.root || target.startsWith(entry.root + path.sep),
      );
      if (owner && !selected.has(owner)) {
        selected.add(owner);
        pending.push(owner);
      }
    }
  }
  return manifest.roots.filter((row) => selected.has(row));
}
