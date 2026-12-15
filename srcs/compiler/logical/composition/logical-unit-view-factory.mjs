import { fileURLToPath } from "node:url";
import { keyOf } from "../../storage/content-identity.mjs";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { prepareLogicalUnitView } from "./logical-unit-view-preparation.mjs";

/** A legacy parent without a native recipe binds the actual preparation
 * implementation once. Native parents already fingerprint this same entry. */
export async function logicalUnitViewFactory(implementation) {
  if (!implementation) {
    const closure = await semanticModuleClosure(
      ["srcs/compiler/logical/composition/logical-unit-view-preparation.mjs"],
      {
        root: fileURLToPath(new URL("../../../../", import.meta.url)),
        packageLocks: ["srcs/package-lock.json"],
      },
    );
    implementation = keyOf(
      "legacy-logical-unit-view/1",
      closure.identity,
      process.version,
      process.versions.v8,
    );
  }
  return { implementation, prepare: prepareLogicalUnitView };
}
