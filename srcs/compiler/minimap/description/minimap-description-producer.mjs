import { fileURLToPath } from "node:url";
import { snapshotClosure, closureKey } from "../../storage/dependencies/algorithm-keys.mjs";
import { phasePackageKey } from "../../storage/dependencies/phase-package-key.mjs";
/** This host projection consumes description resources. Its actual local and
 * package dependencies belong to the descriptor recipe, unlike orchestration,
 * native font measurement, pixels or atlas execution. */
export async function minimapDescriptionHostRecipe(snapshot) {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const closure = await snapshotClosure(
    snapshot,
    ["./minimap-description.mjs", "../source/minimap-placement.mjs"].map((name) =>
      fileURLToPath(new URL(name, import.meta.url)),
    ),
  );
  const lock = await snapshot.hash(fileURLToPath(new URL("../../../package-lock.json", import.meta.url)));
  return closureKey(
    root,
    closure,
    "minimap-description-host-projection/1",
    process.version,
    await phasePackageKey(root, snapshot, closure, lock),
  );
}
