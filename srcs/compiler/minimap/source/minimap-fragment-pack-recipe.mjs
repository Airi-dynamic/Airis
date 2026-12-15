import path from "node:path";
import { fileURLToPath } from "node:url";
import { InputSnapshot } from "../../storage/dependencies/inputs.mjs";
import { snapshotClosure, closureKey } from "../../storage/dependencies/algorithm-keys.mjs";
let recipe;
/** One executable snapshot per command/isolate, shared by all page requests. */
export function minimapFragmentPackingRecipe() {
  return (recipe ??= (async () => {
    const root = path.resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
    const snapshot = new InputSnapshot();
    const closure = await snapshotClosure(snapshot, [
      path.join(root, "srcs/compiler/minimap/source/minimap-fragment-pack.mjs"),
    ]);
    return closureKey(root, closure, "minimap-fragment-packing/1", process.version);
  })());
}
