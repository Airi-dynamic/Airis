import path from "node:path";
import { fileURLToPath } from "node:url";
import { InputSnapshot } from "../../storage/dependencies/inputs.mjs";
import { snapshotClosure, closureKey } from "../../storage/dependencies/algorithm-keys.mjs";

let recipe;
/** The dynamic paged source is executable raster input too. Host admission
 * and the capture CLI do not become pixel dependencies merely by calling it. */
export function logicalMinimapSourceRecipe() {
  return (recipe ??= (async () => {
    const root = fileURLToPath(new URL("../../../../", import.meta.url)),
      inputs = await snapshotClosure(new InputSnapshot(), [
        path.join(root, "srcs/compiler/minimap/logical/minimap-logical-source.mjs"),
        path.join(root, "srcs/compiler/minimap/logical/minimap-logical-capture-core.mjs"),
      ]);
    return closureKey(root, inputs, "native-logical-map-source/1", process.version, process.versions.zlib);
  })());
}
