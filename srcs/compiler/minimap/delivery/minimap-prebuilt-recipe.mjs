import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { InputSnapshot } from "../../storage/dependencies/inputs.mjs";
import { snapshotClosure, closureKey } from "../../storage/dependencies/algorithm-keys.mjs";
import { phasePackageKey } from "../../storage/dependencies/phase-package-key.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { readingPageBootstrap } from "../../reader/reading-page-bootstrap.mjs";
import { buildDiagramRuntime } from "../../../scripts/page/browser/diagram-runtime-bundle.mjs";

let implementation;
/** The visual recipe includes transitive sampling/codec code and the browser
 * programs actually executed. A locator requires no installed browser. */
export function minimapCaptureImplementation() {
  return (implementation ??= (async () => {
    const root = fileURLToPath(new URL("../../../../", import.meta.url)),
      snapshot = new InputSnapshot();
    const closure = await snapshotClosure(
      snapshot,
      [
        "../../reading-render-page.mjs",
        "../raster/minimap-pixel-codec.mjs",
        "../../reading-projection-inputs.mjs",
      ].map((name) => fileURLToPath(new URL(name, import.meta.url))),
    );
    const lock = await snapshot.hash(fileURLToPath(new URL("../../../package-lock.json", import.meta.url)));
    return closureKey(
      root,
      closure,
      "minimap-capture/4",
      await phasePackageKey(root, snapshot, closure, lock),
      process.version,
      process.versions.v8,
      await readingPageBootstrap(),
      await buildDiagramRuntime(),
    );
  })());
}

export const minimapPrebuiltProtocol = Object.freeze({
  themes: Object.freeze(["dark", "light"]),
  capture: Object.freeze({
    continuousPixels: true,
    separateViewportLayers: false,
    pixelSeams: true,
    retainFlow: true,
  }),
  heightProbeDelta: 160,
});

/** The command wrapper chooses profiles and probing behavior too. Keep that
 * identity outside the page request; executor changes rebuild the sidecar. */
export async function minimapProducerRecipe(executable, previousInputs = {}) {
  const snapshot = new InputSnapshot(previousInputs);
  const browser = await snapshot.hash(executable);
  snapshot.bytes.delete(executable);
  const sidecar = await readFile(new URL("./minimap-prebuilt.mjs", import.meta.url));
  return {
    key: keyOf(
      "minimap-producer/1",
      await minimapCaptureImplementation(),
      browser,
      minimapPrebuiltProtocol,
      sidecar,
    ),
    browser,
    executable,
    inputs: snapshot.records,
  };
}
