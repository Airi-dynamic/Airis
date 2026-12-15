#!/usr/bin/env node
import { measureSemanticExecution } from "../../semantic/evidence/semantic-execution-metrics.mjs";
import { ensureProgress, task, withTask } from "../../../platform/task-progress.mjs";
await ensureProgress(import.meta.url, "静态语义索引");
/** Explicit native prebuild. Success receipts are written only after complete graph verification. */
import path from "node:path";
import {
  reportCompilerFailure,
  finishWithCleanup,
  withDiagnosticContext,
} from "../../execution/diagnostics.mjs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { captureGitSnapshot, materializeSnapshot } from "../symbols-snapshot.mjs";
import { readSymbolLock } from "../symbols-projects.mjs";
import { NavigationGraph, packNavigationCapture } from "../symbols-graph.mjs";
import { attachReaderFeatures, attachCapturedReaderFeatures } from "../reader/symbols-reader-features.mjs";
import { readerImplementationFingerprint } from "../reader/symbols-reader-implementation.mjs";
import { prebuildDeliveryImplementation } from "./symbols-prebuild-implementation.mjs";
import { verifyOwnedReaderAudit } from "../../reader/proofs/reader-audit-proof.mjs";
import {
  createIndexChangePlan,
  executeIndexChangePlan,
  finishIndexChangePlan,
  failIndexChangePlan,
  INDEX_REUSE_MISS,
} from "../../index/index-change-plan.mjs";
import { verifyOwnedPrebuiltClosure } from "./prebuilt-owned-closure.mjs";
import { prebuiltClosureReport } from "./prebuilt-closure-report.mjs";
import { validateNavigationIndex } from "../reader/symbols-consumer.mjs";
import { expandProviderContexts, resolveProviderVariant } from "../providers/symbols-provider-contexts.mjs";
import { goVariantAvailability, goProjectVariantExpectedFiles } from "../go/go-variant-availability.mjs";
import { navigationVariantCoverage } from "../../navigation/navigation-variant-coverage.mjs";
import { prepareNativeClangdToolchain } from "../clangd/clangd-native-toolchain.mjs";
import { semanticValidation } from "../symbols-validation.mjs";
import { projectRequestKey, relativePath } from "../symbols-contract.mjs";
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import {
  projectSettings as projectConfig,
  projectRootPath,
} from "../../../scripts/config/project-settings.mjs";
import { bandwidthWorkers, mapPool, compilerResources } from "../../../scripts/config/hardware.mjs";
import { isTestSource } from "../symbols-scope.mjs";
import { scopeImplementationFingerprint, semanticScopeBackend } from "../symbols-scope-implementation.mjs";
import { resourcePlan } from "../../execution/resources/resources.mjs";
import { buildResourceBudget } from "../../execution/resources/build-resource-budget.mjs";
import {
  collectorHeapFlags,
  projectResourceBudget,
} from "../../execution/resources/project-resource-budget.mjs";
import { runCapture } from "../../execution/workers/capture-task-scheduler.mjs";
import { withSemanticLease, admitSemanticWork } from "../../storage/cache/disk-lifecycle.mjs";

// Delivery transformations are not raw language-server queries. Repack old
// receipts after a merger change without discarding proven query checkpoints.
import {
  scopedCoverageFiles,
  mergeDeliveredFile,
  admitPartialCapability,
  mergePartialAnswers,
  sourceDeliveryOmissions,
  MONOLITHIC_PROJECTION_RECORD_LIMIT,
  shouldPersistMonolithicProjection,
  normalizeCapabilities,
  mergeCapabilityDetails,
  auditGoRoleTargets,
  semanticCoverageStatus,
  hasCompleteSemanticCoverage,
} from "./symbols-prebuild-policy.mjs";
export {
  scopedCoverageFiles,
  mergeDeliveredFile,
  admitPartialCapability,
  mergePartialAnswers,
  sourceDeliveryOmissions,
  MONOLITHIC_PROJECTION_RECORD_LIMIT,
  shouldPersistMonolithicProjection,
  normalizeCapabilities,
  mergeCapabilityDetails,
  auditGoRoleTargets,
  semanticCoverageStatus,
  hasCompleteSemanticCoverage,
};
import {
  collectSourceDelivery,
  withPreparedSourceDelivery,
} from "../../source/verification/source-delivery-collection.mjs";
import { collectNativeProject } from "./symbols-native-collection.mjs";
import { SourceProviderCacheMiss } from "./symbols-source-collection.mjs";
import {
  withSourceCollection,
  withPreparedSourceCollection,
  idleCollectionSubwork,
} from "../../source/verification/source-collection-checkpoint.mjs";
import { verifyOwnedSemanticEvidence } from "../../semantic/evidence/semantic-evidence-proof.mjs";

export const PREBUILD_PROJECTION_ABI = "static-semantic-delivery/6";

class IndexReuseMiss extends Error {}

/** The semantic merger shares its lease with the native toolchain. Give V8
 * half of the actual grant, leaving the rest for child processes and buffers.
 * NODE_OPTIONS supplied by the caller remains authoritative. */
export function symbolIndexHeapMiB(resources) {
  const bytes = Number(resources?.memoryBytes);
  if (!Number.isFinite(bytes) || bytes <= 0) return 4096;
  return Math.max(1, Math.floor(bytes / 2 / 2 ** 20));
}

/** Producers already certify their immutable output closure. Reuse complete
 * child proofs and validate/import only new objects, including variant roots.
 * Mutable source CAS presence is not inferred from this proof. Explicit scrub
 * and the actual publication inventory retain their separate responsibilities. */
export async function verifyPrebuiltNavigationClosure(graph, ref) {
  return verifyOwnedPrebuiltClosure(graph, ref, { concurrency: compilerResources().io });
}

/** Frozen project index: compiler-proven relations plus exact source windows, never guessed edges. */
export async function projectionImplementation(configuration) {
  const clangd = configuration.clangd
    ? keyOf(
        await scopeImplementationFingerprint("clangd"),
        await Promise.all(
          [
            "symbols/clangd/symbols-clangd-reader.mjs",
            "symbols/lsp/reader/symbols-lsp-reader.mjs",
            "symbols/lsp/reader/symbols-lsp-reader-cache.mjs",
            "symbols/lsp/reader/symbols-lsp-reader-native.mjs",
            "symbols/lsp/symbols-lsp-sources.mjs",
            "symbols/providers/symbols-input-seal.mjs",
          ].map(async (name) => [name, await readFile(new URL("../../" + name, import.meta.url), "utf8")]),
        ),
      )
    : undefined;
  // Full native providers need the same conversion identity as source-window
  // adapters. Otherwise a changed normalizer can reuse a stale completed graph
  // before reaching the provider cache that would correctly invalidate it.
  const providers = expandProviderContexts(configuration).map((context) => context.provider);
  const scoped = providers.some(
    (provider) =>
      ["typescript", "rust", "java", "basedpyright", "vue-language-server"].includes(provider.backend) ||
      (provider.backend === "go" && provider.protocol === "lsp"),
  );
  const native = scoped
    ? Object.fromEntries(
        await Promise.all(
          [
            ...new Set(
              providers
                .filter(
                  (item) =>
                    ["typescript", "rust", "java", "basedpyright", "vue-language-server"].includes(
                      item.backend,
                    ) ||
                    (item.backend === "go" && item.protocol === "lsp"),
                )
                .map(semanticScopeBackend),
            ),
          ]
            .sort()
            .map(async (backend) => [backend, await scopeImplementationFingerprint(backend)]),
        ),
      )
    : undefined;
  const reader = await readerImplementationFingerprint(configuration);
  return reader
    ? keyOf({ clangd, native, reader })
    : clangd || native
      ? keyOf({ clangd, native })
      : undefined;
}

/** A completed immutable graph can be reused without any analysis workspace.
 * Conversion fingerprints are separate from raw request cache identities. */
export async function prebuildImplementation(configuration) {
  return keyOf(
    await projectionImplementation(configuration),
    await prebuildDeliveryImplementation(configuration),
  );
}

async function verifyReceiptReaderAudits(graph, audits) {
  const proofs = [];
  for (const audit of audits ?? []) {
    const sidecar = await graph.read(audit.delivery),
      index = await graph.lookup(audit.delivery, "index");
    if (sidecar.kind !== "table" || !index) throw Error("reader audit sidecar is unavailable");
    proofs.push(
      await verifyOwnedReaderAudit(graph.store, audit, {
        index,
        delivery: audit.delivery,
        context: audit.context,
      }),
    );
  }
  return proofs;
}
function reusedCollectionWork(prior) {
  if (!prior.collectionWork) return {};
  return {
    ...idleCollectionSubwork(prior, "complete-index-reused"),
    originalCollectionWork: prior.originalCollectionWork ?? prior.collectionWork,
    collectionWork: {
      status: "reused",
      reason: "complete-index-reused",
      providerCollections: 0,
      normalizedFactMaterializations: 0,
      elapsedMs: 0,
    },
  };
}
export async function reusePrebuiltReceipt({ cache, id, project, snapshot, implementation, started }) {
  // A completed graph skips runScopedClangd. Its native runtime/resource
  // attestation must therefore precede cache lookup too. A changed external
  // input is not cache corruption and must not be swallowed into a rebuild.
  await prepareNativeClangdToolchain(project.configuration?.clangd);
  const request = projectRequestKey(id, project);
  try {
    const prior = JSON.parse(await readFile(path.join(cache, "receipts", request + ".json"), "utf8"));
    if (
      prior.version !== 1 ||
      prior.project !== id ||
      prior.request !== request ||
      prior.projectionAbi !== PREBUILD_PROJECTION_ABI ||
      prior.implementation !== implementation ||
      prior.snapshot !== snapshot.digest
    )
      return { hit: false, reason: "receipt-identity-changed" };
    const graph = new NavigationGraph(cache);
    const { ref, value } = await graph.root(prior.index);
    validateNavigationIndex(value, { id, request });
    const semanticEvidenceProofs = [];
    if (value.variants) {
      for (const child of Object.values(value.variants))
        semanticEvidenceProofs.push(await verifyOwnedSemanticEvidence(cache, await graph.read(child)));
    } else semanticEvidenceProofs.push(await verifyOwnedSemanticEvidence(cache, value));
    const closureProof = await verifyOwnedPrebuiltClosure(graph, ref, {
      concurrency: compilerResources().io,
    });
    const readerAuditProofs = await verifyReceiptReaderAudits(graph, prior.readerAudits);
    return {
      hit: true,
      receipt: {
        ...prior,
        ...reusedCollectionWork(prior),
        reused: true,
        cache: { layer: "complete-index", status: "hit", languageServerStarts: 0, semanticRpcRequests: 0 },
        originalCounters: prior.counters,
        closureProof,
        readerAuditProofs,
        semanticEvidenceProofs,
        counters: {
          ...graph.counters,
          verifiedObjects: closureProof.work.decodedObjects,
          readerAuditPagesVerified: readerAuditProofs.reduce(
            (total, proof) => total + proof.work.decodedPages,
            0,
          ),
          snapshotMaterializations: 0,
          languageServerStarts: 0,
          semanticRpcRequests: 0,
        },
        timings: { reuseMs: performance.now() - started, originalTotalMs: prior.timings?.totalMs },
      },
    };
  } catch (error) {
    if (error.code === "PROOF_INTEGRITY") throw error;
    return {
      hit: false,
      reason: error.code === "ENOENT" ? "receipt-missing" : "receipt-invalid",
      detail: error.message,
    };
  }
}

export async function prebuildSourceWindows(options) {
  return withTask(`采集源码语义 ${options.id}`, () => prebuildSourceWindowsCore(options));
}
async function prebuildSourceWindowsCore({
  cache,
  id,
  project,
  snapshot,
  started,
  sharedWorkspace,
  sharedGraph,
  requestOverride,
  variantRun,
  omitReceipt = false,
  tolerateFailures = false,
  sourceOnlyFallback = false,
  refreshAdapters = false,
  reuseOnly = false,
  executeCollection,
  executeSourceDelivery = collectSourceDelivery,
  completeReceiptInspected = false,
}) {
  const collectionTask = task(`源码语义 ${id}`, { unit: "文件" });
  const selected = project.configuration.sourceFiles;
  if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length)
    throw Error(`${id}: source-only indexing needs nonempty, unique frozen sourceFiles`);
  const partialProviders = project.configuration.partialProviders ?? [];
  if (!Array.isArray(partialProviders)) throw Error(`${id}: partialProviders must be an array`);
  const request = requestOverride ?? projectRequestKey(id, project);
  const scopeImplementation = await projectionImplementation(project.configuration);
  const implementation = await prebuildImplementation(project.configuration);
  if (!omitReceipt && !completeReceiptInspected)
    try {
      const prior = JSON.parse(await readFile(path.join(cache, "receipts", request + ".json"), "utf8"));
      if (
        prior.version === 1 &&
        prior.project === id &&
        prior.request === request &&
        prior.projectionAbi === PREBUILD_PROJECTION_ABI &&
        prior.implementation === implementation &&
        prior.scopeImplementation === scopeImplementation &&
        prior.snapshot === snapshot.digest
      ) {
        const graph = new NavigationGraph(cache);
        const { ref, value } = await graph.root(prior.index);
        validateNavigationIndex(value, { id, request });
        const semanticEvidenceProof = await verifyOwnedSemanticEvidence(cache, value);
        if (project.configuration.clangd && !["airi-navigation/8", "airi-navigation/9"].includes(value.abi))
          throw Error("Position hover projection is stale");
        const closureProof = await verifyOwnedPrebuiltClosure(graph, ref, {
          concurrency: compilerResources().io,
        });
        const readerAuditProofs = await verifyReceiptReaderAudits(graph, prior.readerAudits);
        collectionTask.end("cached");
        return {
          ...prior,
          ...reusedCollectionWork(prior),
          reused: true,
          closureProof,
          readerAuditProofs,
          semanticEvidenceProof,
          cache: { layer: "complete-index", status: "hit", languageServerStarts: 0, semanticRpcRequests: 0 },
          originalCounters: prior.counters,
          counters: {
            ...graph.counters,
            verifiedObjects: closureProof.work.decodedObjects,
            readerAuditPagesVerified: readerAuditProofs.reduce(
              (total, proof) => total + proof.work.decodedPages,
              0,
            ),
            snapshotMaterializations: 0,
            languageServerStarts: 0,
            semanticRpcRequests: 0,
          },
          timings: { ...prior.timings, reuseMs: performance.now() - started },
        };
      }
    } catch (error) {
      if (error.code === "PROOF_INTEGRITY") throw error;
      /* Missing, damaged or incompatible cache: calculate a new receipt. */
    }
  const execute =
    executeCollection ??
    ((collect, consume) =>
      withSourceCollection(
        { cache, id, project, snapshot, request, tolerateFailures, sourceOnlyFallback, refreshAdapters },
        collect,
        consume,
      ));
  return execute(
    () =>
      executeSourceDelivery({
        cache,
        id,
        project,
        snapshot,
        request,
        scopeImplementation,
        collectionTask,
        sharedWorkspace,
        tolerateFailures,
        sourceOnlyFallback,
        refreshAdapters,
        reuseOnly,
        onCollect: () => prepareNativeClangdToolchain(project.configuration.clangd),
      }),
    async (collection) => {
      const {
        normalizedInput,
        evidence,
        coverage,
        providers,
        scopedReports,
        failedUnits,
        unreadableSources,
      } = collection;
      const graph = sharedGraph ?? new NavigationGraph(cache);
      let ref = await packNavigationCapture(graph, {
        capture: normalizedInput,
        project: id,
        request,
        validation: semanticValidation(snapshot.digest, request, evidence),
        snapshot: snapshot.digest,
        inventory: keyOf(snapshot.files),
        coverage,
        onProgress: (progress) =>
          collectionTask.update({
            detail: progress.stage === "symbols" ? `装配符号导航 ${id}` : `打包源码导航 ${id}`,
            object: progress.file,
            completed: progress.completed,
            total: progress.files,
            unit: progress.unit ?? "文件",
          }),
        providers,
        replacements: snapshot.replacements,
      });
      collectionTask.end();
      const readerAudits = [];
      const auditOptions = { onAudit: (audit) => readerAudits.push(audit) };
      ref = await withTask(`装配 IDE 阅读附件 ${id}`, () =>
        collection.collectionCheckpoint
          ? attachCapturedReaderFeatures(graph, ref, collection.collectionCheckpoint, auditOptions)
          : collection
              .loadReaders()
              .then((readers) => attachReaderFeatures(graph, ref, readers, auditOptions)),
      );
      const resources = omitReceipt
        ? null
        : await withTask(`提交 IDE 导航闭包 ${id}`, () => verifyPrebuiltNavigationClosure(graph, ref));
      const closureReport = prebuiltClosureReport(resources);
      validateNavigationIndex(await graph.read(ref), { id, request });
      if (
        scopeImplementation &&
        scopeImplementation !== (await projectionImplementation(project.configuration))
      )
        throw Error(
          "semantic scope implementation changed during prebuild; retry against one frozen implementation",
        );
      const receipt = {
        version: 1,
        projectionAbi: PREBUILD_PROJECTION_ABI,
        project: id,
        implementation,
        scopeImplementation,
        ...(failedUnits.length ? { failedUnits } : {}),
        semanticScopes: scopedReports,
        normalizedInput,
        collectionCheckpoint: collection.collectionCheckpoint,
        collectionWork: collection.collectionWork,
        ...(collection.sourceDeliveryWork ? { sourceDeliveryWork: collection.sourceDeliveryWork } : {}),
        ...(readerAudits.length ? { readerAudits } : {}),
        request,
        index: ref.hash,
        ref,
        snapshot: snapshot.digest,
        replacements: snapshot.replacements,
        coverage,
        omissions: {
          ...(unreadableSources.length ? { unreadableSources } : {}),
          semanticRelations:
            partialProviders.length || project.configuration.clangd
              ? "only explicitly audited provider languages have symbol relations"
              : "not built; source windows and exact document citations only",
          ...collection.sourceOmissions,
        },
        counters: {
          ...graph.counters,
          ...collection.counts,
          ...closureReport.counters,
        },
        ...(closureReport.closureProof ? { closureProof: closureReport.closureProof } : {}),
        timings: { totalMs: performance.now() - started },
        ...(variantRun ? { variantCompiled: collection.variantCompiled } : {}),
      };
      if (!omitReceipt && !failedUnits.length)
        await atomicWrite(path.join(cache, "receipts", request + ".json"), canonical(receipt));
      return receipt;
    },
  );
}

export async function prebuildProject(options) {
  assertInternalVariantRun(options);
  const operation = options.operation ?? "index";
  if (
    !["index", "plan", "update"].includes(operation) ||
    (operation !== "index" && (options.variantRun || options.sharedSnapshot))
  )
    throw Error("index operation requires a top-level frozen project");
  await mkdir(options.cache, { recursive: true });
  const execute = async () => {
    let prepared;
    const savePlan = async (plan) => {
      await atomicWrite(
        path.join(options.cache, "index-change-plans", plan.identity + ".json"),
        canonical(plan),
      );
      return plan;
    };
    try {
      const measured = await measureSemanticExecution(() =>
        prebuildProjectCore({
          ...options,
          operation,
          onPrepared: async (plan) => {
            prepared = await savePlan(plan);
          },
        }),
      );
      const result = measured.value;
      if (result === null && options.reuseOnly) return null;
      if (operation !== "plan") result.executionMetrics = measured.metrics;
      if (operation === "plan" || options.variantRun) return result;
      const completed = await savePlan(finishIndexChangePlan(prepared, result));
      if (operation === "index") return result;
      return {
        schema: "IndexUpdate/1",
        project: options.id,
        request: result.request,
        index: result.index,
        sourceSnapshot: result.snapshot,
        plan: completed,
        publicationAccepted: false,
        boundary:
          "Compact update result. The index root is immutable; no lock promotion, upload or browser acceptance is implied.",
      };
    } catch (error) {
      if (options.reuseOnly && error instanceof SourceProviderCacheMiss) {
        console.error(`[symbols:cache] ${error.message}`);
        return null;
      }
      // The full project pool drains before propagating its aggregate error.
      // Persist this producer's real failure now, while unrelated projects run.
      if (!options.variantRun && error?.name !== "AbortError")
        await reportCompilerFailure(
          withDiagnosticContext(error, { stage: "symbols", buildContext: options.id }),
          { stage: "symbols" },
        );
      if (prepared) await finishWithCleanup(error, [() => savePlan(failIndexChangePlan(prepared, error))]);
      throw error;
    }
  };
  try {
    return await withSemanticLease(
      options.cache,
      projectRequestKey(options.id, options.project),
      async () => {
        const result = await withTask(`索引项目 ${options.id}`, execute);
        // A probe miss cannot publish an incomplete semantic context.
        if (options.reuseOnly && result === null) throw new IndexReuseMiss();
        return result;
      },
      {
        implementation:
          (await projectionImplementation(options.project.configuration)) ??
          keyOf("source-only-semantic-context/v1"),
        diskAdmission: { ...projectConfig.site.disk, root: options.root },
      },
    );
  } catch (error) {
    if (error instanceof IndexReuseMiss) return null;
    throw error;
  }
}
function assertInternalVariantRun({
  id,
  variantRun,
  sharedOutputs,
  sharedGraph,
  sharedSnapshot,
  sharedWorkspace,
  sharedWorkspaceProvider,
  requestOverride,
  omitReceipt = false,
}) {
  if (
    (variantRun &&
      (!/^[a-z][a-z0-9-]*$/.test(variantRun) ||
        !omitReceipt ||
        !sharedOutputs ||
        !sharedGraph ||
        !sharedSnapshot ||
        !sharedWorkspace ||
        !requestOverride ||
        (sharedWorkspaceProvider !== undefined && typeof sharedWorkspaceProvider !== "function"))) ||
    (!variantRun &&
      (omitReceipt ||
        requestOverride !== undefined ||
        sharedOutputs !== undefined ||
        sharedGraph !== undefined ||
        sharedSnapshot !== undefined ||
        sharedWorkspace !== undefined ||
        sharedWorkspaceProvider !== undefined))
  )
    throw Error(`${id}: partial variant runs are internal and cannot publish a standalone receipt`);
}
async function prebuildProjectCore(options) {
  const {
    root,
    cache,
    id,
    project,
    variantRun,
    sharedSnapshot,
    tolerateFailures = false,
    refreshAdapters = false,
    reuseOnly = false,
    operation = "index",
    onPrepared,
  } = options;
  assertInternalVariantRun(options);
  const started = performance.now();
  const configuration = project.configuration;
  const implementation = await prebuildImplementation(configuration);
  let preparedSnapshot;
  if (!variantRun && !sharedSnapshot) {
    preparedSnapshot = await captureGitSnapshot({ root, cache, id, project });
    const reuse = await reusePrebuiltReceipt({
      cache,
      id,
      project,
      snapshot: preparedSnapshot,
      implementation,
      started,
    });
    console.error(
      `[symbols:cache] ${JSON.stringify({ project: id, layer: "complete-index", ...reuse, receipt: undefined })}`,
    );
    const dispatch =
      configuration.providers?.some((item) => item.variants !== undefined) ||
      (!configuration.providers?.length &&
        configuration.partialProviders?.some((item) => item.variants !== undefined));
    if (reuseOnly && !reuse.hit && dispatch) return null;
    const prepare = async (collection) => {
      const plan = createIndexChangePlan({
        operation: operation === "index" ? "update" : operation,
        id,
        project,
        snapshot: preparedSnapshot,
        implementation,
        reuse,
        collection,
        dispatch: Boolean(dispatch),
        frozenInput: process.env.AIRI_COMMAND_INPUT_SNAPSHOT ?? null,
        changeSet: options.changeSet,
      });
      await onPrepared(plan);
      return plan;
    };
    const computed = (extra) =>
      prebuildProjectComputed({ ...options, ...extra, preparedSnapshot, implementation, started });
    if (reuse.hit || dispatch) {
      const plan = await prepare(null);
      if (operation === "plan") return plan;
      return executeIndexChangePlan(plan, {
        "reuse-index": () => {
          task(`复用索引 ${id}`).end("cached");
          return reuse.receipt;
        },
        "dispatch-contexts": () => computed({}),
      });
    }
    const collectionOptions = {
      cache,
      id,
      project,
      snapshot: preparedSnapshot,
      request: projectRequestKey(id, project),
      tolerateFailures,
      refreshAdapters,
      mode: configuration.providers?.length ? "native-providers" : "source-windows",
    };
    return withPreparedSourceCollection(collectionOptions, async (unit) => {
      const run = async (core) => {
        if (reuseOnly && configuration.providers?.length && unit.plan.decision !== "reuse") return null;
        const plan = await prepare({ ...unit.plan, ...(core ? { semanticCore: core.plan } : {}) });
        if (operation === "plan") return plan;
        const collect = () =>
          computed({
            collectionReuse: core?.plan.decision === "reuse",
            executeSourceDelivery: core ? (args) => collectSourceDelivery(args, core) : undefined,
            executeCollection: (collect, consume) => unit.collect(collect, consume),
          });
        return executeIndexChangePlan(plan, {
          "assemble-collection": () =>
            computed({
              collectionReuse: true,
              executeCollection: (_collect, consume) => unit.reuse(consume),
            }),
          "compose-source-delivery": collect,
          "collect-context": collect,
        });
      };
      return unit.plan.decision === "compute" && !configuration.providers?.length
        ? withPreparedSourceDelivery(collectionOptions, run)
        : run(null);
    });
  }
  return prebuildProjectComputed({ ...options, preparedSnapshot, implementation, started });
}

async function prebuildProjectComputed(options) {
  const {
    root,
    cache,
    id,
    project,
    variantRun,
    sharedOutputs,
    sharedGraph,
    sharedSnapshot,
    sharedWorkspace,
    sharedWorkspaceProvider,
    requestOverride,
    omitReceipt = false,
    tolerateFailures = false,
    refreshAdapters = false,
    preparedSnapshot,
    implementation,
    started,
    executeCollection,
    executeSourceDelivery,
    collectionReuse = false,
    reuseOnly = false,
  } = options;
  const configuration = project.configuration;
  if (!collectionReuse) await admitSemanticWork({ ...projectConfig.site.disk, root });
  if (
    (sharedSnapshot === undefined) !== (sharedWorkspace === undefined) ||
    (sharedSnapshot &&
      (sharedSnapshot.project !== id ||
        sharedSnapshot.revision !== project.revision ||
        !/^[a-f0-9]{64}$/.test(sharedSnapshot.digest ?? "") ||
        path.resolve(sharedWorkspace) !== path.resolve(cache, "workspaces", sharedSnapshot.digest)))
  )
    throw Error(`${id}: invalid shared frozen snapshot workspace`);
  if (
    !variantRun &&
    !configuration.providers?.length &&
    configuration.partialProviders?.some((item) => item.variants !== undefined)
  ) {
    const { dispatchPartialGoContexts } = await import("../providers/symbols-partial-context-dispatch.mjs");
    return dispatchPartialGoContexts({
      cache,
      id,
      project,
      snapshot: preparedSnapshot,
      implementation,
      started,
      projectionAbi: PREBUILD_PROJECTION_ABI,
      verifyClosure: verifyPrebuiltNavigationClosure,
      buildSourceWindows: prebuildSourceWindowsCore,
      tolerateFailures,
      refreshAdapters,
    });
  }
  const specialized = configuration.providers?.filter((item) => item.variants !== undefined) ?? [];
  if (configuration.goContextMode !== undefined && configuration.goContextMode !== "module-platform")
    throw Error(`${id}: invalid Go module context mode`);
  if (!variantRun && configuration.goContextMode && !specialized.length)
    throw Error(`${id}: Go module context mode requires exact build variants`);
  if (!variantRun && specialized.length) {
    if (
      specialized.some((item) => item.backend !== "go") ||
      configuration.providers.some((item) => item.backend === "go" && item.variants === undefined)
    )
      throw Error(`${id}: every Go provider must declare the same exact build variants`);
    const choices = specialized[0].variants;
    if (!choices || typeof choices !== "object" || Array.isArray(choices))
      throw Error(`${id}: invalid Go build variants`);
    const names = Object.keys(choices).sort();
    if (names.length < 2 || names.some((name) => !/^[a-z][a-z0-9-]*$/.test(name)))
      throw Error(`${id}: at least two named Go targets are required`);
    for (const provider of specialized) {
      if (
        !provider.variants ||
        typeof provider.variants !== "object" ||
        Array.isArray(provider.variants) ||
        canonical(Object.keys(provider.variants).sort()) !== canonical(names)
      )
        throw Error(`${id}: Go modules must use an identical set of exact build variants`);
      for (const name of names) {
        const choice = provider.variants[name];
        if (
          !choice ||
          typeof choice !== "object" ||
          Array.isArray(choice) ||
          choice.environment?.GOOS !== name ||
          choice.environment?.GOARCH !== "amd64"
        )
          throw Error(`${id}: Go target ${name} needs its exact GOOS/GOARCH in every module`);
      }
    }
    const contextual = configuration.goContextMode === "module-platform";
    const targets = contextual
      ? specialized.flatMap((provider) => {
          const module = provider.module ?? ".";
          if (module !== ".") relativePath(module, "Go module path");
          const slug = module === "." ? "root" : module.toLowerCase().replace(/[^a-z0-9]+/g, "-");
          if (!/^[a-z][a-z0-9-]*$/.test(slug)) throw Error(`${id}: unsafe Go module context name: ${module}`);
          return names.map((platform) => ({
            name: `${platform}-${slug}`,
            platform,
            module,
            provider,
          }));
        })
      : names.map((platform) => ({ name: platform, platform }));
    targets.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (new Set(targets.map((target) => target.name)).size !== targets.length)
      throw Error(`${id}: duplicate Go module context name`);
    const targetNames = targets.map((target) => target.name);
    const request = projectRequestKey(id, project);
    const snapshot =
      preparedSnapshot ?? sharedSnapshot ?? (await captureGitSnapshot({ root, cache, id, project }));
    // The path is an internal identity, not a reason to materialize it. Only a
    // provider cache miss acquires the shared frozen workspace.
    const workspace = path.join(cache, "workspaces", snapshot.digest);
    let workspaceReady,
      workspaceMaterializations = 0;
    const ensureSharedWorkspace = () =>
      (workspaceReady ??= (async () => {
        workspaceMaterializations++;
        return materializeSnapshot(snapshot, cache);
      })());
    const expectedGo = goProjectVariantExpectedFiles(snapshot.files);
    const excludedGoQuerySources = Object.keys(snapshot.files)
      .filter(
        (name) =>
          snapshot.files[name].role !== "dependency" &&
          snapshot.files[name].language === "go" &&
          isTestSource(name, snapshot.files[name]),
      )
      .sort();
    const graph = sharedGraph ?? new NavigationGraph(cache),
      shared = new Map(),
      children = {},
      compiled = new Set();
    const plan = compilerResources();
    // The two target environments have distinct GOOS keys and isolated Go
    // build state. Only the immutable workspace and common adapters are shared.
    const paired =
      !contextual &&
      !tolerateFailures &&
      targets.length === 2 &&
      specialized.length === 1 &&
      specialized[0].protocol === "lsp" &&
      configuration.providers.every((item) => item.backend === "go" || (!item.server && !item.protocol)) &&
      plan.workers >= 4 &&
      plan.memoryBytes >= 8 * 2 ** 30 &&
      plan.io >= 2 &&
      plan.compression >= 2;
    const collectTarget = async (target) => {
      const providers = configuration.providers
        .filter((item) => !contextual || item.backend !== "go" || item === target.provider)
        .map((item) => {
          return resolveProviderVariant(item, target.platform);
        });
      const childGraph = paired ? new NavigationGraph(cache) : graph;
      const child = await prebuildProject({
        root,
        cache,
        id,
        project: { ...project, configuration: { ...configuration, providers } },
        variantRun: target.name,
        sharedOutputs: shared,
        sharedGraph: childGraph,
        sharedSnapshot: snapshot,
        sharedWorkspace: workspace,
        sharedWorkspaceProvider: ensureSharedWorkspace,
        requestOverride: request,
        omitReceipt: true,
        tolerateFailures,
        refreshAdapters,
      });
      if (paired) graph.counters.encoded += childGraph.counters.encoded;
      return child;
    };
    if (paired) {
      const resources = projectResourceBudget(plan, 2);
      const results = await Promise.allSettled(
        targets.map((target) => runCapture({ exclusive: true, resources }, () => collectTarget(target))),
      );
      for (const [i, result] of results.entries()) {
        if (result.status === "rejected") throw result.reason;
        children[targets[i].name] = result.value;
      }
    } else {
      for (const target of targets) children[target.name] = await collectTarget(target);
    }
    for (const child of Object.values(children)) {
      for (const file of child.variantCompiled) compiled.add(file);
    }
    const failedUnits = targetNames.flatMap((variant) =>
      (children[variant].failedUnits ?? []).map((unit) => ({ variant, ...unit })),
    );
    if (!failedUnits.length && canonical([...compiled].sort()) !== canonical(expectedGo)) {
      const missing = expectedGo.filter((name) => !compiled.has(name)),
        extra = [...compiled].filter((name) => !expectedGo.includes(name)).sort();
      const error = new Error(
        `${id}: Go variants do not match native-admitted project source: ${canonical({ missing, extra })}`,
      );
      error.compilationDifference = {
        project: id,
        snapshot: snapshot.digest,
        expected: expectedGo.length,
        compiled: compiled.size,
        missing,
        extra,
      };
      throw error;
    }
    // Each newly collected child audited its inputs before checkpoint commit.
    // Reused children need no mutable workspace or repeated whole-input audit.
    const availability = goVariantAvailability(children);
    const coverage = navigationVariantCoverage(
      Object.fromEntries(targetNames.map((name) => [name, children[name].coverage])),
      { go: expectedGo.length },
      { degraded: tolerateFailures },
    );
    const ref = await graph.variantIndex(
      Object.fromEntries(targetNames.map((name) => [name, children[name].ref])),
      { coverage, availability },
    );
    const resources = await verifyPrebuiltNavigationClosure(graph, ref);
    const closureReport = prebuiltClosureReport(resources);
    const receipt = {
      version: 1,
      projectionAbi: PREBUILD_PROJECTION_ABI,
      implementation,
      project: id,
      request,
      index: ref.hash,
      ref,
      snapshot: snapshot.digest,
      replacements: snapshot.replacements,
      coverage,
      ...(failedUnits.length ? { failedUnits } : {}),
      excludedGoQuerySources,
      compilationScope:
        "native-admitted-non-test-project-files; frozen test source remains delivered without semantic coverage",
      diagnostics: targetNames.flatMap((name) =>
        children[name].diagnostics.map((item) => ({ variant: name, ...item })),
      ),
      variants: Object.fromEntries(
        targets.map((target) => [
          target.name,
          {
            index: children[target.name].index,
            compiled: children[target.name].variantCompiled.length,
            ...(contextual ? { module: target.module, platform: target.platform } : {}),
          },
        ]),
      ),
      readerAudits: targetNames.flatMap((variant) =>
        (children[variant].readerAudits ?? []).map((audit) => ({ variant, ...audit })),
      ),
      counters: {
        sourceFiles: Object.keys(snapshot.files).length,
        snapshotMaterializations: workspaceMaterializations,
        ...closureReport.counters,
        encoded: graph.counters.encoded,
      },
      ...(closureReport.closureProof ? { closureProof: closureReport.closureProof } : {}),
      timings: { totalMs: performance.now() - started },
    };
    if (!failedUnits.length)
      await atomicWrite(path.join(cache, "receipts", request + ".json"), canonical(receipt));
    return receipt;
  }
  const snapshot =
    preparedSnapshot ?? sharedSnapshot ?? (await captureGitSnapshot({ root, cache, id, project }));
  if (!configuration.providers?.length && !variantRun)
    return prebuildSourceWindows({
      cache,
      id,
      project,
      snapshot,
      started,
      tolerateFailures,
      refreshAdapters,
      executeCollection,
      executeSourceDelivery,
      reuseOnly,
      completeReceiptInspected: Boolean(preparedSnapshot),
    });
  if (!Array.isArray(configuration.providers) || !configuration.providers.length)
    throw Error(`${id}: explicit native provider configurations are required`);
  const request = requestOverride ?? projectRequestKey(id, project);
  const execute =
    executeCollection ??
    ((collect, consume) =>
      withSourceCollection(
        {
          cache,
          id,
          project,
          snapshot,
          request,
          tolerateFailures,
          refreshAdapters,
          mode: "native-providers",
          variantRun,
        },
        collect,
        consume,
      ));
  return execute(
    () =>
      collectNativeProject({
        cache,
        id,
        project,
        snapshot,
        variantRun,
        sharedOutputs,
        sharedWorkspace,
        sharedWorkspaceProvider,
        requestOverride,
        omitReceipt,
        tolerateFailures,
        refreshAdapters,
        materializeFacts: false,
      }),
    async (collection) => {
      const { normalizedInput, evidence, coverage, providers, semanticScopes, diagnostics, failedUnits } =
        collection;
      const graph = sharedGraph ?? new NavigationGraph(cache);
      let ref = await packNavigationCapture(graph, {
        capture: normalizedInput,
        project: id,
        request,
        validation: semanticValidation(snapshot.digest, request, evidence),
        snapshot: snapshot.digest,
        inventory: keyOf(snapshot.files),
        coverage,
        providers,
        replacements: snapshot.replacements,
      });
      const readerAudits = [];
      const auditOptions = { onAudit: (audit) => readerAudits.push(audit) };
      ref = collection.collectionCheckpoint
        ? await attachCapturedReaderFeatures(graph, ref, collection.collectionCheckpoint, auditOptions)
        : await attachReaderFeatures(graph, ref, await collection.loadReaders(), auditOptions);
      // Variant children are not receipts. The parent attaches their completed
      // typed closure proofs after assembling the wrapper.
      const resources = omitReceipt ? null : await verifyPrebuiltNavigationClosure(graph, ref);
      const closureReport = prebuiltClosureReport(resources);
      // Structural CAS verification alone cannot certify a production-usable
      // index. Never write a success receipt that the actual reader cannot load.
      if (!omitReceipt) validateNavigationIndex(await graph.read(ref), { id, request });
      const receipt = {
        version: 1,
        projectionAbi: PREBUILD_PROJECTION_ABI,
        implementation,
        project: id,
        request,
        index: ref.hash,
        ref,
        snapshot: snapshot.digest,
        replacements: snapshot.replacements,
        coverage,
        diagnostics,
        semanticScopes,
        normalizedInput,
        collectionCheckpoint: collection.collectionCheckpoint,
        collectionWork: collection.collectionWork,
        nativeUnitWork: collection.nativeUnitWork,
        indexDelta: collection.indexDelta,
        indexGeneration: collection.indexGeneration,
        mergeWork: collection.mergeWork,
        ...(failedUnits.length ? { failedUnits } : {}),
        ...(readerAudits.length ? { readerAudits } : {}),
        counters: {
          ...graph.counters,
          ...collection.counts,
          snapshotMaterializations: collection.collectionWork.providerCollections
            ? collection.workspaceAcquisitions
            : 0,
          ...closureReport.counters,
          encoded: graph.counters.encoded,
        },
        ...(closureReport.closureProof ? { closureProof: closureReport.closureProof } : {}),
        timings: { totalMs: performance.now() - started },
        ...(variantRun ? { variantCompiled: collection.variantCompiled } : {}),
      };
      if (!omitReceipt && !failedUnits.length)
        await atomicWrite(path.join(cache, "receipts", request + ".json"), canonical(receipt));
      return receipt;
    },
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.env.AIRI_COMMAND_INPUT_SNAPSHOT) {
    // Keep the historical CLI spelling, but use the same frozen admission as
    // make symbols ACTION=index. The parent performs no semantic work against live code.
    const { runFrozenIndex } = await import("../../semantic-index.mjs");
    try {
      process.exitCode = (await runFrozenIndex(process.argv.slice(2), { origin: projectRootPath })).code;
    } catch (error) {
      console.error(error.stack);
      process.exitCode = 1;
    }
  } else {
    // `index-symbols` is also a top-level compiler command. Give it the exact
    // same hardware/cgroup plan as document builds before flock re-executes us;
    // every CMake, clangd, worker-pool and language-server child inherits this
    // single lease instead of inventing its own fixed parallelism.
    if (!process.env.AIRI_COMPILER_RESOURCES) {
      const plan = buildResourceBudget(
        resourcePlan(projectConfig.build.resources),
        process.env.AIRI_COMPILER_BUILD_BUDGET,
      );
      process.env.AIRI_COMPILER_RESOURCES = JSON.stringify(plan);
    }
    const reuseOnly = process.env.AIRI_INDEX_REUSE_ONLY === "1";
    if (process.platform === "linux" && process.env.AIRI_SYMBOL_INDEX_LOCKED !== "1") {
      try {
        const cache = path.join(projectRootPath, projectConfig.site.buildCacheDir, "symbols");
        await mkdir(cache, { recursive: true });
        const resources = JSON.parse(process.env.AIRI_COMPILER_RESOURCES);
        const heapMiB = symbolIndexHeapMiB(resources);
        const childEnv = { ...process.env, AIRI_SYMBOL_INDEX_LOCKED: "1" };
        childEnv.UV_THREADPOOL_SIZE ??= String(resources.io);
        if (!reuseOnly && !/--max-old-space-size(?:=|\s)/u.test(childEnv.NODE_OPTIONS ?? "")) {
          childEnv.NODE_OPTIONS = [childEnv.NODE_OPTIONS, `--max-old-space-size=${heapMiB}`]
            .filter(Boolean)
            .join(" ");
          childEnv.AIRI_SYMBOL_AUTO_HEAP = "1";
          console.error(`[symbols:heap] max-old-space-size=${heapMiB} MiB`);
        }
        // The kernel releases this lock after a crash. Separate CLI invocations
        // cannot launch duplicate clangd servers over the same project database.
        const child = spawn(
          "flock",
          [
            "-x",
            path.join(cache, "prebuild.lock"),
            process.execPath,
            ...collectorHeapFlags(resources),
            fileURLToPath(import.meta.url),
            ...process.argv.slice(2),
          ],
          { stdio: "inherit", env: childEnv },
        );
        const code = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        process.exitCode = code ?? 1;
      } catch (error) {
        console.error(error.stack);
        process.exitCode = 1;
      }
    } else {
      try {
        const resources = JSON.parse(process.env.AIRI_COMPILER_RESOURCES);
        console.error(
          `[symbols:resources] profile=${resources.profile} workers=${resources.workers} ` +
            `io=${resources.io} memoryGiB=${(resources.memoryBytes / 2 ** 30).toFixed(1)} ` +
            `hardware=${resources.hardware?.physical ?? "?"}p/${resources.hardware?.cpu ?? "?"}t`,
        );
        const ids = [];
        let output,
          operation = "index";
        for (let i = 2; i < process.argv.length; i++) {
          const arg = process.argv[i],
            value = process.argv[++i];
          if (!value || value.startsWith("--")) throw Error(`missing value for ${arg}`);
          if (arg === "--project") ids.push(value);
          else if (arg === "--output") output = path.resolve(value);
          else if (arg === "--operation" && ["index", "plan", "update"].includes(value)) operation = value;
          else throw Error(`unknown prebuild argument: ${arg}`);
        }
        if (!ids.length)
          throw Error("symbol-index requires at least one exact --project ID from symbols.lock.json");
        const lock = await readSymbolLock(projectRootPath);
        const cache = path.join(projectRootPath, projectConfig.site.buildCacheDir, "symbols"),
          results = [];
        // Collection validates frozen source and compiler inputs only. Document
        // excerpt/history gates remain in captureCollectionSymbols and publish;
        // collecting an index is not accepting a binding or authorizing release.
        const ordered = [...new Set(ids)].sort();
        for (const id of ordered)
          if (!Object.hasOwn(lock.projects, id)) throw Error(`unknown locked project: ${id}`);
        // Project orchestration is bandwidth-bound. Native CPU pools inside each
        // admitted project must receive only their share, never the full host.
        // Isolated child processes also allow actual parallel JS semantic mergers.
        const lanes = reuseOnly
          ? 1
          : Number(process.env.AIRI_SYMBOL_PROJECT_LANES || 0) ||
            Math.min(
              bandwidthWorkers(ordered.length),
              resources.io,
              resources.compression,
              Math.max(1, Math.floor(resources.memoryBytes / (8 * 2 ** 30))),
            );
        const childPlan = projectResourceBudget(resources, lanes);
        const runProject = (id) =>
          prebuildProject({
            root: projectRootPath,
            cache,
            id,
            project: lock.projects[id],
            operation,
            reuseOnly,
          });
        const packed =
          lanes === 1
            ? await mapPool(ordered, 1, runProject)
            : await mapPool(ordered, lanes, async (id) => {
                const temporary = await mkdtemp(path.join(cache, "project-run-"));
                const result = path.join(temporary, "receipt.json");
                const env = {
                  ...process.env,
                  AIRI_COMPILER_RESOURCES: JSON.stringify(childPlan),
                  AIRI_SYMBOL_PROJECT_LANES: "1",
                  UV_THREADPOOL_SIZE: String(childPlan.io),
                  GOMAXPROCS: process.env.GOMAXPROCS ?? String(childPlan.workers),
                  CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? String(childPlan.workers),
                };
                if (env.AIRI_SYMBOL_AUTO_HEAP === "1")
                  env.NODE_OPTIONS = (env.NODE_OPTIONS ?? "").replace(
                    /--max-old-space-size(?:=|\s+)\d+/u,
                    `--max-old-space-size=${symbolIndexHeapMiB(childPlan)}`,
                  );
                try {
                  const child = spawn(
                    process.execPath,
                    [
                      ...collectorHeapFlags(childPlan),
                      fileURLToPath(import.meta.url),
                      "--project",
                      id,
                      "--output",
                      result,
                      "--operation",
                      operation,
                    ],
                    { env, stdio: ["ignore", "ignore", "inherit"] },
                  );
                  const code = await new Promise((resolve, reject) => {
                    child.once("error", reject);
                    child.once("close", resolve);
                  });
                  if (code !== 0)
                    throw Error(`${id}: isolated prebuild failed (${code}); see child diagnostic report`);
                  const values = JSON.parse(await readFile(result, "utf8"));
                  if (values.length !== 1 || values[0].project !== id)
                    throw Error(`${id}: isolated prebuild returned an invalid receipt`);
                  return values[0];
                } finally {
                  await rm(temporary, { recursive: true, force: true });
                }
              });
        // 回执顺序是索引契约的一部分（外层的差异比对按位置读），保持传入顺序而不是完成顺序。
        if (packed.some((result) => result === null)) process.exitCode = INDEX_REUSE_MISS;
        else {
          results.push(...packed);
          if (output) await atomicWrite(output, JSON.stringify(results, null, 2) + "\n");
          console.log(JSON.stringify(results, null, 2));
        }
      } catch (error) {
        await reportCompilerFailure(error, { stage: "verify" });
        process.exitCode = 1;
      }
    }
  }
}
