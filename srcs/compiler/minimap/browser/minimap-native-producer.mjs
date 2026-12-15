import { InputSnapshot } from "../../storage/dependencies/inputs.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { ensureChrome } from "../../../platform/browser.mjs";
import { buildNativeMinimapPrograms, captureNativeMinimapVisualRecipe } from "./minimap-visual-recipe.mjs";

import { nativeMinimapProgramReferences } from "./minimap-program-cache.mjs";
import { prepareNativeFontEnvironment } from "./minimap-native-font-environment.mjs";
const producers = new WeakMap();
const implementations = new WeakMap();
const visualRecipe = (observation, programs) => {
  // A retained compiler handles successive frozen commands. Only the same
  // immutable observation can reuse this recipe; a process-wide promise would
  // keep the previous command's browser programs after a client-only edit.
  if (!observation.frozenInventory || programs)
    return captureNativeMinimapVisualRecipe(observation, programs);
  let pending = implementations.get(observation);
  if (!pending) {
    pending = captureNativeMinimapVisualRecipe(observation);
    implementations.set(observation, pending);
  }
  return pending;
};

export async function nativeMinimapImplementation(observation = new InputSnapshot()) {
  const executable = await ensureChrome(),
    browser = await observation.hash(executable),
    fonts = await prepareNativeFontEnvironment();
  observation.bytes.delete(executable);
  return keyOf(
    "native-minimap-implementation/2",
    (await visualRecipe(observation)).algorithm,
    browser,
    fonts?.key ?? null,
  );
}

/** One command owns the browser observation and exact executable programs.
 * Pages receive a native handle; a JSON key cannot grant producer authority. */
export async function prepareNativeMinimapProducer({ executablePath, session, issuedPrograms } = {}) {
  executablePath ??= await ensureChrome();
  const snapshot = new InputSnapshot(),
    browser = await snapshot.hash(executablePath),
    fonts = await prepareNativeFontEnvironment(session?.root);
  snapshot.bytes.clear();
  const programs = await buildNativeMinimapPrograms({ session, issued: issuedPrograms });
  const visual = await visualRecipe(snapshot, programs),
    references = nativeMinimapProgramReferences(programs);
  const algorithm = keyOf("native-minimap-implementation/2", visual.algorithm, browser, fonts?.key ?? null);
  const stages = Object.freeze(
    Object.fromEntries(
      Object.entries(visual.stages).map(([name, key]) => [
        name,
        keyOf("native-minimap-stage-runtime/2", key, browser, fonts?.key ?? null),
      ]),
    ),
  );
  const pixelAlgorithm = stages.raster,
    programHashes = visual.programHashes,
    proofAlgorithm = keyOf(
      "minimap-native-font-proof-producer/2",
      browser,
      fonts?.key ?? null,
      visual.proofAlgorithm,
    ),
    layoutAlgorithm = keyOf("minimap-native-layout/2", browser, fonts?.key ?? null, visual.layoutAlgorithm),
    descriptionAlgorithm = visual.descriptionAlgorithm;
  const key = keyOf("minimap-native-producer/4", algorithm, stages, programHashes);
  const token = Object.freeze({ key });
  const record = Object.freeze({
    key,
    algorithm,
    browser,
    fontEnvironment: fonts?.key ?? null,
    executable: executablePath,
    programs,
    programReferences: references,
    stages,
    pixelAlgorithm,
    nativePixelAlgorithm: stages.nativeRaster,
    proofAlgorithm,
    layoutAlgorithm,
    descriptionAlgorithm,
    sidebarProofAlgorithm: stages.sidebarProof,
    sidebarLayoutAlgorithm: stages.sidebarLayout,
    identity: Object.freeze({
      version: 2,
      key,
      algorithm,
      browser,
      fontEnvironment: fonts?.key ?? null,
      node: process.version,
      v8: process.versions.v8,
      stages,
      pixelAlgorithm,
      proofAlgorithm,
      layoutAlgorithm,
      descriptionAlgorithm,
      sidebarProofAlgorithm: stages.sidebarProof,
      sidebarLayoutAlgorithm: stages.sidebarLayout,
      programs: programHashes,
      programReferences: references,
    }),
    overviewAlgorithm: stages.raster,
    async assertCurrent() {
      if ((await snapshot.hash(executablePath)) !== browser)
        throw Error("native minimap browser changed during production");
      snapshot.bytes.clear();
      await fonts?.assertCurrent();
    },
  });
  await record.assertCurrent();
  producers.set(token, record);
  return token;
}
export function nativeMinimapProducer(token) {
  const value = producers.get(token);
  if (!value) throw Error("native minimap production requires an owned producer");
  return value;
}
