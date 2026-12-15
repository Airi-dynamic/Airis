/** Visual identity is the complete Node algorithm plus the actual browser
 * programs. Host admission, job queues and storage adapters are capabilities. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { InputSnapshot } from "../../storage/dependencies/inputs.mjs";
import { snapshotClosure, closureKey } from "../../storage/dependencies/algorithm-keys.mjs";
import { phasePackageKey } from "../../storage/dependencies/phase-package-key.mjs";
import { packageLockSlice } from "../../storage/dependencies/package-lock-slice.mjs";
import { minimapDescriptionHostRecipe } from "../description/minimap-description-producer.mjs";
import {
  buildMinimapFragmentProducerPrograms,
  minimapFragmentProducerInputRoots,
} from "./minimap-fragment-producer-runtime.mjs";
import { nativeMinimapBrowserInputs } from "./minimap-native-inputs.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { buildMinimapRuntime, minimapBuildSource } from "./minimap-build-runtime.mjs";
import { buildLogicalMinimapRuntime, minimapLogicalBuildSource } from "./minimap-logical-build-runtime.mjs";
import {
  buildMinimapSidebarRuntime,
  buildMinimapSidebarProducerPrograms,
  minimapSidebarProducerInputRoots,
  minimapSidebarSource,
} from "./minimap-sidebar-build-runtime.mjs";
import { buildMinimapLosslessRuntime } from "./minimap-lossless-runtime.mjs";
import { buildNativeAtlasRuntime, minimapAtlasSource } from "./minimap-native-atlas-runtime.mjs";
import { nativeDerivedRasterRecipe } from "../raster/minimap-native-derived-raster.mjs";
import {
  buildDiagramRuntime,
  diagramRuntimeInputRoots,
} from "../../../scripts/page/browser/diagram-runtime-bundle.mjs";

import { moduleSpecifiers } from "../../../platform/module-specifiers.mjs";
import { clientDependencyCandidates } from "../../../platform/module-resolution.mjs";
import { cachedNativeMinimapPrograms } from "./minimap-program-cache.mjs";
const site = fileURLToPath(new URL("../../../", import.meta.url));
const virtualRoots = (source) =>
  moduleSpecifiers(source)
    .filter((name) => name.startsWith("."))
    .flatMap((name) => clientDependencyCandidates(path.resolve(site, name)));
const sourceFile = (name) => fileURLToPath(new URL(name, import.meta.url));
const families = [
  {
    family: "logical",
    owner: sourceFile("./minimap-logical-build-runtime.mjs"),
    roots: virtualRoots(minimapLogicalBuildSource),
    build: buildLogicalMinimapRuntime,
  },
  {
    family: "fragment",
    owner: sourceFile("./minimap-build-runtime.mjs"),
    roots: virtualRoots(minimapBuildSource),
    build: buildMinimapRuntime,
  },
  {
    family: "sidebar",
    owner: sourceFile("./minimap-sidebar-build-runtime.mjs"),
    roots: virtualRoots(minimapSidebarSource),
    build: buildMinimapSidebarRuntime,
  },
  {
    family: "lossless",
    owner: sourceFile("./minimap-lossless-runtime.mjs"),
    packages: ["@jsquash/webp"],
    roots: [
      "@jsquash/webp/encode.js",
      "@jsquash/webp/codec/enc/webp_enc.wasm",
      "@jsquash/webp/codec/enc/webp_enc_simd.wasm",
    ].map((name) => path.join(site, "node_modules", name)),
    build: buildMinimapLosslessRuntime,
  },
  {
    family: "atlas",
    owner: sourceFile("./minimap-native-atlas-runtime.mjs"),
    roots: virtualRoots(minimapAtlasSource),
    build: buildNativeAtlasRuntime,
  },
  {
    family: "diagram",
    owner: sourceFile("../../../scripts/page/browser/diagram-runtime-bundle.mjs"),
    roots: diagramRuntimeInputRoots(),
    virtualModules: { "virtual:diagram-worker-source": [diagramRuntimeInputRoots()[1]] },
    build: buildDiagramRuntime,
  },
  {
    family: "fragmentProducers",
    owner: sourceFile("./minimap-fragment-producer-runtime.mjs"),
    roots: minimapFragmentProducerInputRoots(),
    build: buildMinimapFragmentProducerPrograms,
  },
  {
    family: "sidebarProducers",
    owner: sourceFile("./minimap-sidebar-build-runtime.mjs"),
    roots: minimapSidebarProducerInputRoots(),
    build: buildMinimapSidebarProducerPrograms,
  },
];
export function buildNativeMinimapPrograms(options = {}) {
  // The node/CAS cache below authenticates the current program recipes. A
  // module-lifetime shortcut skips that check in retained compiler hosts.
  return cachedNativeMinimapPrograms(families, options);
}

/** Each actual consumer passes its immutable executable strings. This also
 * permits a portable compiler to embed those bytes without local build tools. */
export async function captureNativeMinimapVisualRecipe(snapshot = new InputSnapshot(), executablePrograms) {
  executablePrograms ??= await buildNativeMinimapPrograms({ snapshot });
  await snapshot.dependencies.closure(nativeMinimapBrowserInputs(), { client: true, inventory: true });
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const closure = await snapshotClosure(
    snapshot,
    [
      "../delivery/minimap-native-visual.mjs",
      "../delivery/minimap-native-product.mjs",
      "../execution/minimap-build-profiles.mjs",
      "./minimap-native-browser-contract.mjs",
    ].map(sourceFile),
  );
  const lockFile = path.join(root, "srcs/package-lock.json"),
    lock = await snapshot.hash(lockFile);
  const lockBytes = (await snapshot.capture(lockFile, true)).bytes;
  const programHashes = Object.freeze(
    Object.fromEntries(Object.entries(executablePrograms).map(([name, bytes]) => [name, digest(bytes)])),
  );
  // Puppeteer's default launch arguments are pixel-affecting even though its
  // scheduling adapter is outside the visual closure. Authenticate its exact
  // installed lock subtree as part of the browser capability contract.
  const browserDriver = packageLockSlice(lockBytes.toString("utf8"), ["puppeteer-core"]);
  const stage = async (name, entries, selectedPrograms) => {
    const inputs = await snapshotClosure(snapshot, entries.map(sourceFile));
    return closureKey(
      root,
      inputs,
      "minimap-native-stage/1",
      name,
      await phasePackageKey(root, snapshot, inputs, lock),
      browserDriver,
      Object.fromEntries(selectedPrograms.map((name) => [name, programHashes[name]])),
      process.version,
      process.versions.v8,
      process.versions.zlib,
    );
  };
  // Proof and fragment layout identify their actual executable closures. The
  // dispatcher, descriptor cache and host transport cannot change those pixels.
  const proofAlgorithm = await stage("proof", ["./minimap-native-browser-contract.mjs"], ["proof"]);
  // Layout can take an actual tree built by the independently bundled proof
  // producer. That dynamic window call is outside esbuild's import closure.
  const layoutAlgorithm = await stage(
    "layout",
    ["./minimap-native-browser-contract.mjs"],
    ["layout", "diagram", "proof"],
  );
  const descriptionAlgorithm = closureKey(
    root,
    new Map(),
    "minimap-native-description/1",
    programHashes.description,
    await minimapDescriptionHostRecipe(snapshot),
  );
  const sidebarProofAlgorithm = await stage(
    "sidebar-proof",
    ["./minimap-native-browser-contract.mjs"],
    ["sidebarProof"],
  );
  const sidebarLayoutAlgorithm = await stage(
    "sidebar-layout",
    ["./minimap-native-browser-contract.mjs"],
    ["sidebarLayout"],
  );
  const sidebarProductAlgorithm = await stage(
    "sidebar-product",
    ["../delivery/minimap-sidebar-delivery.mjs"],
    ["sidebar"],
  );
  // Coarse filtering has no authority over canonical native source pixels.
  const nativeRasterAlgorithm = await stage(
    "native-raster",
    ["../raster/minimap-native-atlas-source.mjs", "./minimap-native-browser-contract.mjs"],
    ["atlas"],
  );
  const logicalInputAlgorithm = await stage(
    "logical-input",
    [
      "../logical/minimap-logical-capture-core.mjs",
      "../logical/minimap-logical-source.mjs",
      "../logical/minimap-logical-product.mjs",
      "../source/minimap-native-layout-stage.mjs",
      "./minimap-native-browser-contract.mjs",
    ],
    ["logical"],
  );
  const areaSource = await snapshot.hash(sourceFile("../raster/native-area-kernel.cc"));
  const atlasStage = await stage(
    "atlas",
    [
      "../raster/minimap-native-atlas.mjs",
      "../raster/minimap-delivery-pixels.mjs",
      "./minimap-native-browser-contract.mjs",
    ],
    ["atlas", "lossless"],
  );
  const atlasAlgorithm = keyOf(
    "native-area-exact-stage/1",
    atlasStage,
    areaSource,
    await nativeDerivedRasterRecipe(),
  );
  const fragmentAlgorithm = await stage(
    "fragment",
    ["../source/minimap-native-fragments.mjs"],
    ["fragment", "proof", "layout", "description", "diagram"],
  );
  const productAlgorithm = closureKey(
    root,
    closure,
    "minimap-native-product/1",
    await phasePackageKey(root, snapshot, closure, lock),
    browserDriver,
    programHashes,
    process.version,
    process.versions.v8,
  );
  const stages = Object.freeze({
    logical: logicalInputAlgorithm,
    fragment: fragmentAlgorithm,
    nativeRaster: nativeRasterAlgorithm,
    raster: atlasAlgorithm,
    sidebar: sidebarProductAlgorithm,
    sidebarProof: sidebarProofAlgorithm,
    sidebarLayout: sidebarLayoutAlgorithm,
    product: productAlgorithm,
  });
  return Object.freeze({
    algorithm: keyOf("minimap-native-production/6", stages),
    stages,
    proofAlgorithm,
    descriptionAlgorithm,
    layoutAlgorithm,
    sidebarProofAlgorithm,
    sidebarLayoutAlgorithm,
    atlasAlgorithm,
    programHashes,
    programs: executablePrograms,
  });
}
