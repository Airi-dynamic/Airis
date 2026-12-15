/** Completed collection/merge boundary. Display invalidation never needs to
 * reconstruct provider facts just to rediscover this immutable input root.
 * This is whole-context reuse, not a claim of sparse native invalidation. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, realpath, lstat } from "node:fs/promises";
import { keyOf, canonical } from "../../storage/content-identity.mjs";
import { ContentStore, atomicWrite } from "../../storage/store.mjs";
import { PackedProofStore } from "../../storage/proofs/packed-proof-store.mjs";
import { ProofMemo, ProofIntegrityError } from "../../storage/proofs/proof-memo.mjs";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { acquireReader } from "../../storage/cache/storage-lifecycle.mjs";
import { acquireCommandInputLock } from "../../command/inputs/command-acquisition-lock.mjs";
import {
  scopeImplementationFiles,
  semanticScopeBackend,
} from "../../symbols/symbols-scope-implementation.mjs";
import { selectedWorkspaceSymbolPlanFiles } from "../../symbols/workspace/workspace-symbol-plan-files.mjs";
import { expandProviderContexts } from "../../symbols/providers/symbols-provider-contexts.mjs";
import { withNavigationInput } from "../../navigation/inputs/navigation-input-capture.mjs";
import { retainSourceCollection } from "./source-collection-writer.mjs";
import { bindCollectionEvidence } from "./source-collection-evidence-binding.mjs";
import { verifyOwnedSemanticEvidence } from "../../semantic/evidence/semantic-evidence-proof.mjs";
import {
  SOURCE_COLLECTION_KIND,
  validSourceCollection,
  sourceCollectionIndex,
  loadCollectionReaders,
} from "./source-collection-proof.mjs";

export async function sourceCollectionRecipe({
  id,
  request,
  project,
  snapshot,
  tolerateFailures = false,
  sourceOnlyFallback = false,
  mode = "source-windows",
  variantRun,
}) {
  if (!["source-windows", "source-semantic-core", "native-providers", "native-unit"].includes(mode))
    throw Error("invalid source collection mode");
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const nativeMode = ["native-providers", "native-unit"].includes(mode);
  const providers = expandProviderContexts(project.configuration)
    .filter(({ key }) => key === (nativeMode ? "providers" : "partialProviders"))
    .map(({ provider }) => provider);
  const backends =
    !nativeMode && project.configuration.clangd ? [{ backend: "clangd" }, ...providers] : providers;
  const assets = [
    ...new Set(
      backends
        .flatMap((config) => scopeImplementationFiles(semanticScopeBackend(config)))
        .filter((name) => name.endsWith(".py"))
        .map((name) => "srcs/compiler/" + name),
    ),
  ].sort();
  const entry =
    mode === "native-unit"
      ? "symbols/acceptance/symbols-native-unit-collection.mjs"
      : mode === "native-providers"
        ? "symbols/acceptance/symbols-native-collection.mjs"
        : mode === "source-semantic-core"
          ? "symbols/acceptance/symbols-source-collection.mjs"
          : "source/verification/source-delivery-collection.mjs";
  const closure = await semanticModuleClosure(
    ["srcs/compiler/" + entry, "srcs/compiler/source/verification/source-collection-writer.mjs"],
    {
      root,
      assets,
      packageLocks: ["srcs/package-lock.json"],
      workspaceSymbolPlans: selectedWorkspaceSymbolPlanFiles(
        providers.filter((provider) => provider.options?.readerFeatures),
      ),
    },
  );
  // The full-native collector consumes providers/data classification, not the
  // document selection list or consumer name/request. Keep exact source and
  // compilation inputs; rebind completed evidence at consumption below.
  const { sourceFiles: _deliverySelection, ...nativeConfiguration } = project.configuration;
  const native = mode === "native-providers";
  const identity = keyOf(native ? "MergedNativeCollection/1" : "MergedSourceCollection/2", {
    ...(native ? {} : { id, request }),
    mode,
    variantRun: variantRun ?? null,
    snapshot: snapshot.digest,
    inventory: snapshot.files,
    configuration: native ? nativeConfiguration : project.configuration,
    replacements: snapshot.replacements ?? null,
    tolerateFailures,
    sourceOnlyFallback,
  });
  return {
    identity,
    verifier: keyOf("MergedSourceCollectionProducer/1", process.versions.node, closure.identity),
    compiler: { identity: closure.identity, modules: closure.files.length, cache: closure.cache },
  };
}

/** Retain the lease through downstream consumption; no reader pages or facts
 * can be retired between proof attachment and use. */
export async function withSourceCollection(options, collect, consume) {
  return withPreparedSourceCollection(options, (unit) =>
    unit.plan.decision === "reuse" ? unit.reuse(consume) : unit.collect(collect, consume),
  );
}
export function idleCollectionSubwork(value, reason) {
  return {
    ...(value.sourceDeliveryWork
      ? {
          originalSourceDeliveryWork: value.originalSourceDeliveryWork ?? value.sourceDeliveryWork,
          sourceDeliveryWork: {
            status: "not-executed",
            reason,
            addedSourceFiles: 0,
            providerFactsRestored: false,
            semanticCore: {
              status: "not-executed",
              providerCollections: 0,
              normalizedFactMaterializations: 0,
            },
          },
        }
      : {}),
    ...(value.nativeUnitWork
      ? {
          originalNativeUnitWork: value.originalNativeUnitWork ?? value.nativeUnitWork,
          nativeUnitWork: value.nativeUnitWork.map((unit) => ({
            config: unit.config,
            status: "not-executed",
            reason,
            collectionExecutions: 0,
            providerCollections: 0,
            normalizedFactMaterializations: 0,
            mergeInput: { materializations: 0, inputPagesRead: 0, inputBytesRead: 0 },
          })),
        }
      : {}),
    ...(value.mergeWork
      ? {
          originalMergeWork: value.originalMergeWork ?? value.mergeWork,
          mergeWork: {
            status: "not-executed",
            reason,
            unitInputsLoaded: 0,
            inputPagesRead: 0,
            inputBytesRead: 0,
            changedKeys: 0,
            unchangedUnits: 0,
            treeValuesRead: 0,
            treeValuesProduced: 0,
          },
        }
      : {}),
    ...(value.indexDelta
      ? {
          originalIndexDelta: value.originalIndexDelta ?? value.indexDelta,
          indexDelta: {
            schema: "IndexDelta/1",
            baseline: value.indexGeneration,
            reason,
            addedUnits: [],
            removedUnits: [],
            reusedUnits: [],
            sections: Object.fromEntries(
              Object.keys(value.indexDelta.sections).map((name) => [
                name,
                { affectedKeys: 0, outputChanged: false },
              ]),
            ),
          },
        }
      : {}),
  };
}

/** The prepared capability owns the proof-store lease. Planning never invokes
 * a collector; execution cannot switch a cache hit into a recollection, or
 * assert a hit without the completed checkpoint actually inspected here. */
export async function withPreparedSourceCollection(options, run) {
  const recipe = await sourceCollectionRecipe(options);
  await mkdir(options.cache, { recursive: true });
  const cache = await realpath(options.cache);
  const release = await acquireReader(cache, { purpose: "merged-source-collection" }),
    directory = path.join(cache, "navigation-owned-v1");
  const store = new PackedProofStore(directory),
    memo = new ProofMemo(directory, { store }),
    legacy = new ContentStore(cache);
  const started = performance.now();
  let collected = false,
    degraded,
    materialized = false,
    providerCollections = 0;
  let collect, releaseCapture;
  const save = async () => {
    collected = true;
    const collection = await collect();
    materialized = Boolean(collection.facts);
    providerCollections =
      collection.nativeUnitWork?.reduce((sum, unit) => sum + unit.providerCollections, 0) ??
      collection.sourceDeliveryWork?.semanticCore.providerCollections ??
      1;
    const value = await retainSourceCollection({
      cache,
      store,
      identity: recipe.identity,
      id: options.id,
      request: options.request,
      snapshot: options.snapshot.digest,
      collection,
    });
    if (value.failedUnits.length) {
      degraded = value;
      throw Object.assign(Error("degraded collection is not a complete checkpoint"), {
        degradedSourceCollection: true,
      });
    }
    return value;
  };
  try {
    // Another collection or compiler process may be producing this exact proof.
    // Prepare the memo only after its owner commits, so the next reader sees the hit.
    releaseCapture = await acquireCommandInputLock(
      path.join(cache, "source-collection-locks", keyOf(recipe.identity, recipe.verifier) + ".lock"),
      { signal: options.signal },
    );
    return await store.withLease(async () => {
      const recipeOptions = {
        kind: SOURCE_COLLECTION_KIND,
        verifier: recipe.verifier,
        inputs: { identity: recipe.identity },
        accept: (value) => validSourceCollection(value, recipe.identity),
      };
      const prepared = options.refreshAdapters ? null : await memo.prepare(recipeOptions);
      const decision = prepared?.status === "hit" ? "reuse" : "compute";
      const plan = Object.freeze({
        schema: "SourceCollectionPlan/1",
        identity: recipe.identity,
        verifier: recipe.verifier,
        decision,
        reason:
          decision === "reuse"
            ? "completed-collection-checkpoint"
            : options.refreshAdapters
              ? "explicit-adapter-refresh"
              : "collection-checkpoint-missing",
        proof: prepared?.key ?? null,
      });
      let active = true,
        used = false;
      const execute = async (wanted, collector, consume) => {
        if (!active || used) throw Error("collection plan is expired or already executed");
        if (wanted !== decision) throw Error("collection execution contradicts prepared plan");
        if (typeof consume !== "function" || (wanted === "compute" && typeof collector !== "function"))
          throw Error("invalid collection executor");
        used = true;
        collect = collector;
        let proof;
        try {
          if (options.refreshAdapters) {
            degraded = await save();
          } else proof = await memo.prove({ ...recipeOptions, prepared, run: save });
        } catch (error) {
          if (!error.degradedSourceCollection) throw error;
        }
        let value = proof?.value ?? degraded;
        if (!value) throw Error("missing collected input");
        // A completed node already verified these independently owned reports under
        // this exact validator closure. Only non-retained degraded/refresh results
        // need the check here; changed validation code changes the recipe verifier.
        if (!proof)
          await verifyOwnedSemanticEvidence(cache, sourceCollectionIndex(value), {
            read: (hash) => store.read("objects", hash),
          });
        for (const item of value.evidence) {
          const present = await lstat(legacy.file(item.report)).catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          // Existence skips an unnecessary compatibility copy, not verification of
          // mutable CAS. That CAS is NOT what the completed proof certifies. Its
          // actual consumers and the publication gate still authenticate every read.
          if (!present?.isFile()) await legacy.put(await store.read("objects", item.report));
        }
        if (
          options.mode === "native-providers" &&
          (value.request !== options.request || value.project !== options.id)
        ) {
          const evidence = await bindCollectionEvidence(legacy, value, {
            snapshot: options.snapshot.digest,
            request: options.request,
          });
          value = { ...value, project: options.id, request: options.request, evidence };
        }
        return withNavigationInput(cache, value.normalizedInput, () =>
          consume({
            ...value,
            ...(!collected ? idleCollectionSubwork(value, "complete-collection-reused") : {}),
            collectionCheckpoint: proof
              ? {
                  schema: "SourceCollectionCheckpoint/1",
                  identity: recipe.identity,
                  proof: proof.key,
                  verifier: recipe.verifier,
                }
              : undefined,
            collectionWork: {
              status: proof?.status ?? "not-retained",
              decision,
              collectionExecutions: collected ? 1 : 0,
              providerCollections,
              normalizedFactMaterializations: materialized ? 1 : 0,
              elapsedMs: performance.now() - started,
              storage: { ...store.metrics },
            },
            loadReaders: async () => {
              try {
                return await loadCollectionReaders(store, value);
              } catch (error) {
                throw new ProofIntegrityError(
                  "retained source reader capture is incomplete: " + error.message,
                );
              }
            },
          }),
        );
      };
      try {
        return await run(
          Object.freeze({
            plan,
            reuse: (consume) => execute("reuse", null, consume),
            collect: (collector, consume) => execute("compute", collector, consume),
          }),
        );
      } finally {
        active = false;
      }
    });
  } catch (error) {
    if (error.code === "PROOF_INTEGRITY")
      await atomicWrite(
        path.join(directory, "integrity-state.json"),
        canonical({
          schema: "OwnedNavigationIntegrity/1",
          status: "failed",
          failure: { operation: "source-collection", message: error.message },
          recovery: "Explicit repair and a successful exclusive scrub are required.",
        }),
      );
    throw error;
  } finally {
    try {
      await store.close();
    } finally {
      try {
        await releaseCapture?.();
      } finally {
        await release();
      }
    }
  }
}
