import path from "node:path";
import { fileURLToPath } from "node:url";
import { moduleSpecifiers } from "../../../platform/module-specifiers.mjs";
import { clientDependencyCandidates } from "../../../platform/module-resolution.mjs";
import { diagramRuntimeInputRoots } from "../../../scripts/page/browser/diagram-runtime-bundle.mjs";
import { minimapBuildSource } from "./minimap-build-runtime.mjs";
import { minimapLogicalBuildSource } from "./minimap-logical-build-runtime.mjs";
import { minimapSidebarSource, minimapSidebarProducerInputRoots } from "./minimap-sidebar-build-runtime.mjs";
import { minimapAtlasSource } from "./minimap-native-atlas-runtime.mjs";
import { minimapFragmentProducerInputRoots } from "./minimap-fragment-producer-runtime.mjs";

/** Virtual entry imports belong to their producer source, not a second list
 * that can drift from the emitted program. Binary codec inputs are explicit. */
export function nativeMinimapBrowserInputs() {
  const site = fileURLToPath(new URL("../../../", import.meta.url));
  const roots = [minimapBuildSource, minimapLogicalBuildSource, minimapSidebarSource, minimapAtlasSource]
    .flatMap((source) => moduleSpecifiers(source).filter((name) => name.startsWith(".")))
    .flatMap((name) => clientDependencyCandidates(path.resolve(site, name)));
  return [
    ...new Set([
      ...roots,
      ...minimapSidebarProducerInputRoots(),
      ...minimapFragmentProducerInputRoots(),
      ...diagramRuntimeInputRoots(),
      ...[
        "lz4-wasm/lz4_wasm_bg.wasm",
        "@jsquash/webp/encode.js",
        "@jsquash/webp/codec/enc/webp_enc.wasm",
        "@jsquash/webp/codec/enc/webp_enc_simd.wasm",
        "wasm-feature-detect/dist/esm/index.js",
        "elkjs/lib/elk-api.js",
        "elkjs/lib/elk-worker.min.js",
      ].map((name) => path.join(site, "node_modules", name)),
    ]),
  ];
}
