/** Delivery implementation identity; never a raw language-service cache key.
 * Pure context expansion is evaluated before reuse and its exact result is
 * keyed. An unused variant dispatcher cannot invalidate a single-context root.
 * Packing/normalization dependencies remain separate mandatory fingerprints. */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { keyOf } from "../../storage/content-identity.mjs";
import { expandProviderContexts } from "../providers/symbols-provider-contexts.mjs";
import { partialContextImplementationFiles } from "../providers/symbols-partial-context-dispatch.mjs";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { selectedWorkspaceSymbolPlanFiles } from "../workspace/workspace-symbol-plan-files.mjs";

const common = Object.freeze([
  "symbols/acceptance/symbols-prebuild.mjs",
  "symbols/acceptance/symbols-prebuild-implementation.mjs",
  "symbols/symbols-graph.mjs",
  "navigation/navigation-protocol.mjs",
  "symbols/symbols-validation.mjs",
  "navigation/navigation-variant-coverage.mjs",
  "symbols/go/go-variant-availability.mjs",
  "navigation/navigation-context-contract.mjs",
  "symbols/acceptance/prebuilt-owned-closure.mjs",
  "symbols/acceptance/prebuilt-closure-report.mjs",
  "symbols/acceptance/symbols-prebuild-policy.mjs",
  "symbols/reader/symbols-reader-implementation.mjs",
  "symbols/reader/symbols-reader-highlight-positions.mjs",
  "symbols/reader/symbols-reader-features.mjs",
  "symbols/reader/symbols-reader-audit.mjs",
  "symbols/providers/symbols-provider-cache.mjs",
]);

export function prebuildDeliveryImplementationFiles(configuration) {
  return [
    ...new Set([
      ...common,
      ...partialContextImplementationFiles(configuration),
      "source/verification/source-collection-checkpoint.mjs",
      "source/verification/source-collection-proof.mjs",
      ...(!configuration.providers?.length
        ? ["source/verification/source-delivery-collection.mjs"]
        : ["symbols/acceptance/symbols-native-collection.mjs"]),
      ...(configuration.providers?.some((provider) => provider.variants !== undefined)
        ? ["symbols/providers/symbols-provider-contexts.mjs"]
        : []),
    ]),
  ].sort();
}

// These are orchestration boundaries, not lists of transitive implementation
// files. Following their dynamic dispatch would include unselected backends
// and the frozen command launcher. Their own bytes and expanded contexts are
// still mandatory inputs. Every selected conversion root below is resolved
// recursively, including literal dynamic imports and reexports.
const orchestration = new Set([
  "symbols/acceptance/symbols-prebuild.mjs",
  "symbols/acceptance/symbols-prebuild-implementation.mjs",
  "symbols/providers/symbols-partial-context-dispatch.mjs",
  "symbols/reader/symbols-reader-implementation.mjs",
  "symbols/providers/symbols-provider-cache.mjs",
]);

export async function prebuildDeliveryImplementation(
  configuration,
  { read, expand = expandProviderContexts } = {},
) {
  const contexts = expand(configuration);
  const files = prebuildDeliveryImplementationFiles(configuration);
  const captured = await Promise.all(
    files.map(async (name) => [
      name,
      await (read ?? readFile)(new URL("../../" + name, import.meta.url), "utf8"),
    ]),
  );
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const closure = await semanticModuleClosure(
    files.filter((name) => !orchestration.has(name)).map((name) => "srcs/compiler/" + name),
    {
      root,
      packageLocks: ["srcs/package-lock.json"],
      workspaceSymbolPlans: selectedWorkspaceSymbolPlanFiles(
        contexts.map(({ provider }) => provider).filter((provider) => provider.options?.readerFeatures),
      ),
      ...(read ? { read: (name) => read(new URL("../../" + name, import.meta.url), "utf8") } : {}),
    },
  );
  return keyOf("static-delivery-implementation/3", contexts, captured, closure.identity, {
    node: process.versions.node,
    zlib: process.versions.zlib,
  });
}
