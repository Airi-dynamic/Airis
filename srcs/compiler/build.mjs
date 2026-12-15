#!/usr/bin/env node
import { restrictIntroImages } from "../scripts/markdown/reader-extension.mjs";
import {
  sourcesEnabled,
  sectionContextRequired,
  minimapEnabled,
  assertCollectionSourceAdmission,
} from "./document/title/collection-checks.mjs";
import { createNativeBodyClosure } from "./minimap/source/minimap-body-closure.mjs";
import { contextSourceTargets } from "./source/metadata/source-metadata-reference.mjs";
import { pageTransformOptions } from "./document/page/page-transform-options.mjs";
import { sourceRenderFactsKey } from "./source/verification/source-evidence-facts.mjs";
import { artifactMinimumBytes } from "./execution/workers/artifact-memory-ledger.mjs";
import {
  documentTaskIdentity,
  documentResourceIdentity,
  documentDeliveryKey,
} from "./document/document-task-identity.mjs";
import { pageShellIdentity } from "./document/page/page-application.mjs";
import { captureInlineAppInputs } from "./document/domain/inline-app-artifacts.mjs";
import { captureReaderNavigation, documentSourceScopes } from "./navigation/records/reader-navigation.mjs";
import { captureDevelopmentSearch } from "./search/index/development-search.mjs";
import {
  setObservationPhase,
  task,
  taskLog,
  withTask,
  taskDiagnostic,
  ensureProgress,
} from "../platform/task-progress.mjs";
import {
  parseBuildOptions,
  assertContextBuildMode,
  resolveMapDelivery,
  validateCandidatePreviewBuild,
  sourceReviewLockPath,
} from "./execution/build-options.mjs";
import {
  documentBuildScope,
  assertDocumentBuildOutput,
  assertDocumentBuildDirectory,
  selectedDocumentNames,
} from "./document/document-build-scope.mjs";
import { documentReleaseResources } from "./document/page/document-release-resources.mjs";
import { retirePagePointers } from "./output/page-retirement.mjs";
import {
  retainReaderStyles,
  rootOutputContributions,
  rootResourceClosure,
} from "./publication/root-output-contributions.mjs";
import {
  rootDeliveryInputs,
  rootDeliveryPlan,
  explainRootDelivery,
} from "./publication/root-delivery-plan.mjs";
import {
  minimapLocator,
  minimapPageHashes,
  retainMinimapOutputs,
} from "./minimap/delivery/minimap-prebuilt.mjs";
import { readDocumentSources } from "./source/metadata/source-metadata-files.mjs";
import { sourceMetadataPath } from "./source/metadata/source-metadata.mjs";
import { previewAuditAdmission } from "./authoring/comments/preview-audit-admission.mjs";
import { observeLiveAuditRuntime } from "./authoring/comments/preview-audit-runtime.mjs";
import { createLiveSourceAuditRetainer } from "./authoring/comments/live-source-audit-inputs.mjs";
import { SourceVerificationPool } from "./source/verification/source-verification-pool.mjs";
import { loadSourceSafety } from "./source/verification/source-safety.mjs";
import { patchVfileLocation } from "../scripts/markdown/patch-vfile-location.mjs";
import { deferMaintenance } from "./authoring/maintenance-task.mjs";
import { GATE_POLICY } from "./authoring/comments/gate-policy.mjs";
import { pinTransactionCommandInputs } from "./command/inputs/command-output-input-pins.mjs";
import { beginOutputPreparation } from "./output/completed-stage-retention.mjs";
import { sourceProofKeys } from "./source/verification/source-proof-key.mjs";
import { AdmittedDocumentSyntax, captureDocumentTitles } from "./document/title/document-title-preflight.mjs";
import {
  assertDocumentContextCoverage,
  CONTEXT_COMPATIBILITY_RETIREMENT_NOTICE,
} from "./document/syntax/document-context-coverage.mjs";
import { captureDocumentEdits, savedDocumentEditCharge } from "./document/input/document-edits.mjs";
import { documentQualityForTask } from "./authoring/document-quality.mjs";
import { captureAuthoredCodeAdmission } from "./authoring/comments/authored-code-preflight.mjs";
import { verifiedArtifactReport } from "./source/verification/verification-report.mjs";
import { acquireReader, reserveDisk } from "./storage/cache/disk-lifecycle.mjs";
import {
  buildResourceBudget,
  productionWorkloadBudget,
} from "./execution/resources/build-resource-budget.mjs";
import {
  documentAlgorithmKeys,
  DOCUMENT_COMPILER_ABI as ABI,
} from "./document/input/document-algorithm-keys.mjs";
import { phasePackageKey } from "./storage/dependencies/phase-package-key.mjs";
import { collectionSearchResources } from "./search/projection/search-task-resources.mjs";
import { executionPasses } from "./execution/execution-passes.mjs";
import { verifyResourceBatch } from "./symbols/symbol-resource-batch.mjs";
import {
  inDiagnosticContext,
  withDiagnosticContext,
  finishWithCleanup,
  runCompilerCli,
} from "./execution/diagnostics.mjs";
/** Document-granular compiler. The legacy pipeline remains a migration oracle. */
import { readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { publishPortal, PORTAL_CLIENT_TARGETS, portalStyleFiles } from "./portal/portal-publish.mjs";
import {
  createPortalOutlines,
  portalTreeProjection,
  readCommittedPortalTree,
} from "./portal/portal-tree.mjs";
import { createPublicationPipeline } from "./publication/local-publication-pipeline.mjs";
import {
  collectionPublicationKey,
  canReuseCollectionPublication,
} from "./publication/collection-publication.mjs";
import { publicationReceiptIdentities } from "./publication/delivery/publication-output-identity.mjs";
import { collectionDeliveryKey, collectionDeliveryInputs } from "./publication/collection-delivery-key.mjs";
import {
  collectionInputFields,
  collectionInputKey,
  explainCollectionInput,
} from "./document/title/collection-invalidation.mjs";
import { projectConfig, projectRootPath as root, siteBase, identityFor } from "../scripts/project-config.mjs";
import { catalogDocuments, collectionPublishes, documentMode } from "../scripts/page/document-catalog.mjs";
import {
  discoverSourceCollections,
  collectionDocuments,
  collectionConfig,
  collectionPipeline,
} from "../scripts/authoring/source/source-collections.mjs";
import { resourcePlan, schedule } from "./execution/resources/resources.mjs";
import { documentResources } from "./document/input/document-resources.mjs";
import { documentExecutionMode } from "./document/document-execution-mode.mjs";
import {
  documentImageKey,
  imageDependencyEvidence,
  validImageDependencyEvidence,
  imageInventoryKey,
} from "./document/input/document-image-dependencies.mjs";
import { taskGraphBudget } from "./execution/graph/task-graph-budget.mjs";
import { InputSnapshot } from "./storage/dependencies/inputs.mjs";
import { captureDocumentExampleAssets } from "./document/domain/example-bindings.mjs";
import { readFrozenInputs } from "./storage/dependencies/frozen-input-records.mjs";
import { frozenDependencyDirectory } from "./command/host/frozen-dependency-directories.mjs";
import { canonical, digest, keyOf } from "./storage/content-identity.mjs";
import { ContentStore, CompilerSession, atomicWrite } from "./storage/store.mjs";
import { ioConcurrency, mapPool } from "../scripts/config/hardware.mjs";
import { commentReviewIdentity, assertCommittedCommentPolicy } from "./authoring/comments/comment-policy.mjs";
import { searchFileMirrors } from "./search/index/search-file-mirrors.mjs";
import { readCollectionSearch } from "../scripts/search/collection-search.mjs";

import {
  readReceipt,
  writeReceipt,
  readRecoverableReceipt,
  outputsValid,
  verifyOutputs,
  outputsValidEach,
  commitOutputs,
  statsRevision,
  pruneOutputStats,
} from "./output/transaction.mjs";
import { acquireCommandInputLock } from "./command/inputs/command-acquisition-lock.mjs";
import { acquireHostMemory, capResourcePlan } from "./execution/resources/host-memory-budget.mjs";
import { observeLockedOutput } from "./output/generated-output-lifecycle.mjs";
import { requestResourceMaintenance } from "./execution/resources/resource-queue.mjs";
import {
  snapshotClosure,
  semanticSnapshotClosure,
  closureKey,
  publicationClosure,
  dependencyDigest,
} from "./storage/dependencies/algorithm-keys.mjs";
import { ArtifactCoordinator } from "./execution/workers/artifact-coordinator.mjs";
import { runArtifactPool } from "./execution/workers/artifact-pool.mjs";
import {
  composeOutputManifests,
  outputManifestRecord,
  outputManifestDigest,
  placeOutputManifest,
  selectCommittedPagePayloads,
} from "./output/output-manifest.mjs";
import { captureReaderStyles, compileReaderStyles } from "./reader/reader-styles.mjs";
import { nativeMinimapImplementation } from "./minimap/browser/minimap-native-producer.mjs";
import { loadClientArtifacts, clientArtifactInputRoots } from "../scripts/page/browser/client-artifacts.mjs";
import { readerCompanions } from "../scripts/page/browser/reader-companions.mjs";
import { clientScripts } from "../scripts/page/postbuild-page.mjs";
import { buildSearchWithOverlays } from "./search/index/search-overlay.mjs";
import { SearchCompressionCache } from "./search/index/search-compression-cache.mjs";
import { saveSearchProjection } from "./search/projection/search-projection.mjs";
import { processSearchFile } from "../scripts/search/build-search-worker.mjs";
import { localImageAssetFiles } from "../plugins/markdown/remark-local-images.mjs";
import { resolveDocumentRevisions } from "../scripts/document-revisions.mjs";
import { saveSharedResources } from "./renderer/assets/shared-resources.mjs";
import { StagedDocuments } from "./output/staged-documents.mjs";
import { ArtifactWorkerCache } from "./execution/workers/artifact-worker-cache.mjs";
import { WorkBudget, settledResults } from "./execution/work-budget.mjs";
import { InputInventory } from "./storage/dependencies/input-inventory.mjs";
import { diffOutputManifests } from "./output/manifest-delta.mjs";
import { cachedNavigation } from "./navigation/navigation.mjs";
import { kitFor } from "./renderer/renderer-bundle.mjs";
import { prebuiltViewports } from "./minimap/execution/minimap-viewports.mjs";
import { nativeMinimapLayouts } from "./minimap/delivery/minimap-native-request.mjs";
import { deferOutputRetirement } from "./output/gc/output-gc.mjs";
import { enqueueOutputRetirements } from "./output/gc/output-gc-queue.mjs";
import { maintainExplicitOutput, registerOutputMaintenance } from "./output/gc/output-gc-maintenance.mjs";
import { mirrorOutputReceipt, outputReceiptPath } from "./output/output-receipt.mjs";
import { touchCacheUse } from "./storage/cache/cache-gc.mjs";
import { prepareRendererStore } from "./renderer/renderer-store-migration.mjs";
import {
  bindingProjects,
  documentUsesSymbols,
  symbolMode,
  validateSymbolLock,
} from "./symbols/symbols-contract.mjs";
import { readSymbolLock } from "./symbols/symbols-projects.mjs";
import { captureCollectionSymbols } from "./symbols/reader/symbols-consumer.mjs";
import { documentSymbolInput } from "./document/input/document-symbol-input.mjs";
import { readerCodePool } from "./renderer/code/code-display.mjs";
import { TOKENIZE_WORKER_BYTES } from "./renderer/code/code-display-pool.mjs";
import { createCaptureTaskScheduler } from "./execution/workers/build-capture-scheduler.mjs";
import { runCapture } from "./execution/workers/capture-task-scheduler.mjs";
import { navigationRuntime, navigationMonacoAssets } from "./symbols/acceptance/symbols-delivery.mjs";
import { navigationRuntimeInputRoots } from "./navigation/navigation-runtime-inputs.mjs";
import {
  ParallelNavigationGraph,
  navigationWorkerCount,
  NAVIGATION_WORKER_BYTES,
} from "./navigation/records/navigation-closure-pool.mjs";
import {
  NAVIGATION_INDEX_DEFAULT_CACHE_BYTES,
  navigationIndexReadBudget,
} from "./navigation/records/navigation-index-read-session.mjs";
import {
  NAVIGATION_RECORD_MAX_PACK_BYTES,
  NAVIGATION_RECORD_MAX_WIRE_BYTES,
  navigationRecordLocation,
} from "../src/shared/navigation/navigation-record-codec.mjs";
import {
  createNavigationRecordDelivery,
  navigationRootsOf,
} from "./navigation/records/navigation-record-delivery.mjs";
import { NAVIGATION_OWNERSHIP_BOOTSTRAP_BATCH_BYTES } from "./navigation/records/navigation-record-frontier.mjs";
import { navigationRecordImplementation } from "./navigation/records/navigation-record-plan.mjs";
import { NAVIGATION_RECORD_WORKER_BYTES } from "./navigation/records/navigation-record-workers.mjs";
import { attachPageNavigationRecords } from "./navigation/records/navigation-record-page.mjs";
import {
  prepareDocumentNavigationRecords,
  documentNavigationRecordImplementation,
} from "./navigation/document-navigation-records.mjs";
import { navigationRecordRoots } from "./navigation/records/navigation-record-markup.mjs";
import { summarizeGates } from "./authoring/comments/gate-summary.mjs";
import { NavigationGraph } from "./symbols/symbols-graph.mjs";
import { frozenCommandOrigin } from "./command/inputs/command-input-origin.mjs";
import { contentCacheConfig, documentSearchConfig, semanticConfig } from "./content/content-cache-config.mjs";
import { documentFrontendImplementation } from "./document/input/document-implementation-dependencies.mjs";
import {
  readDocumentImageEvidence,
  readDocumentFrontendEvidence,
  rememberDocumentFrontendEvidence,
  validDocumentFrontendEvidence,
} from "./document/input/document-dependency-evidence.mjs";
export { semanticConfig } from "./content/content-cache-config.mjs";

const SEARCH_PROTOCOL = 7;
const COMMENT_RECORD_BINDING = "navigation-comment-record/1";
/** Runtime code/config is pinned by the host epoch. Only the invocation's
 * frozen proof and release stamp can change inside a retained module context. */
export function configureFrozenCommand({ env, release }) {
  for (const name of [
    "AIRI_LOCAL_PUBLICATION_SIMULATION",
    "AIRI_LOCAL_PUBLICATION_FAIL_KEY",
    "AIRI_PUBLICATION_REQUEST",
  ])
    if (!Object.hasOwn(env, name)) delete process.env[name];
  for (const [name, value] of Object.entries(env)) {
    if (
      !(
        name.startsWith("AIRI_COMMAND_") ||
        [
          "AIRI_COMPILER_OUTPUT_ROOT",
          "AIRI_COMPILER_LOCK_PATH",
          "AIRI_COMPILER_REPORT",
          "AIRI_LOCAL_PUBLICATION_SIMULATION",
          "AIRI_LOCAL_PUBLICATION_FAIL_KEY",
          "AIRI_PUBLICATION_REQUEST",
        ].includes(name)
      ) ||
      typeof value !== "string"
    )
      throw Error("invalid frozen command environment");
    process.env[name] = value;
  }
  if (release) {
    if (typeof release.version !== "string" || typeof release.release !== "string")
      throw Error("invalid frozen release stamp");
    projectConfig.site.portal.version = release.version;
    projectConfig.site.portal.release = release.release;
    if (release.identity) projectConfig.site.portal.identity = release.identity;
    if (release.identities) projectConfig.site.portal.identities = release.identities;
  }
}
const site = path.join(root, "srcs");
const source = process.env.AIRI_COMPILER_SOURCE_ROOT
  ? path.resolve(process.env.AIRI_COMPILER_SOURCE_ROOT)
  : path.join(root, projectConfig.site.srcRoot);
// Isolated migration output never shares a success receipt with the real dist.
const dist = process.env.AIRI_COMPILER_OUTPUT_ROOT
  ? path.resolve(process.env.AIRI_COMPILER_OUTPUT_ROOT)
  : path.join(root, projectConfig.site.distRoot);
const storageRoot = (await frozenCommandOrigin(root)) ?? root;
const compilerCacheRoot = path.join(storageRoot, projectConfig.site.buildCacheDir, "compiler");
const cache = path.join(compilerCacheRoot, "shared");
const stateDirectory = path.join(compilerCacheRoot, digest(dist).slice(0, 16));
const stateFile = path.join(stateDirectory, "state.json");
const gcStateFile = path.join(stateDirectory, "output-gc-queue.json");
const symbolRootOverride = process.env.AIRI_COMPILER_SYMBOL_ROOT;
const symbolRoot = symbolRootOverride ? path.resolve(symbolRootOverride) : root;
// Index objects live in the origin's derived store. A frozen runtime alias is
// specific to an output, so using it here gives identical symbol contexts
// different identities in a whole-site build and an isolated document build.
const symbolCache = path.join(
  symbolRootOverride ? symbolRoot : storageRoot,
  projectConfig.site.buildCacheDir,
  "symbols",
);
const retainedWorkers = process.env.AIRI_COMPILER_PERSISTENT === "1" ? new ArtifactWorkerCache() : null;
const retainedSearchCompression = retainedWorkers ? new SearchCompressionCache() : null;
let trustedOutputGeneration = null;
let retainedClientArtifacts = null;
let retainedHostMemory = null;
// Idle pressure can evict useful state between requests. Report those actual
// retirements separately from trims performed by the next active build.
const idleWorkerReclamation = {
  events: 0,
  workers: 0,
  bytes: 0,
  admission: 0,
  physicalPressure: 0,
};
let activeCompilerBuilds = 0;
const backgroundAudits = new Set();
const inflightAudits = new Map();
let compilerResourceTransition = null;
export async function closeCompiler() {
  while (compilerResourceTransition) await compilerResourceTransition.catch(() => {});
  if (activeCompilerBuilds)
    throw Object.assign(Error("compiler is active; drain builds before closing"), { code: "COMPILER_BUSY" });
  const transition = (async () => {
    await finishWithCleanup(null, [
      async () => {
        const drained = await Promise.allSettled(
          [...backgroundAudits].map((pool) =>
            finishWithCleanup(null, [
              () => pool.close({ cancel: true }),
              async () => {
                try {
                  await pool.releaseSourceReader?.();
                } finally {
                  pool.releaseSourceReader = null;
                }
              },
            ]),
          ),
        );
        backgroundAudits.clear();
        const failures = drained.filter((item) => item.status === "rejected").map((item) => item.reason);
        if (failures.length) throw new AggregateError(failures, "background audit shutdown failed");
      },
      async () => {
        // A failed worker termination must retain its host reservation.
        await retainedWorkers?.clear();
        await retainedHostMemory?.release();
        retainedHostMemory = null;
      },
      () => {
        retainedSearchCompression?.clear();
        trustedOutputGeneration = null;
        retainedClientArtifacts = null;
      },
    ]);
  })();
  compilerResourceTransition = transition;
  try {
    await transition;
  } finally {
    if (compilerResourceTransition === transition) compilerResourceTransition = null;
  }
}

export { parseBuildOptions };
function enumerateInputs(directory, readDirectory = readdirSync) {
  const result = [];
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop();
    try {
      for (const e of readDirectory(current, { withFileTypes: true })) {
        if (
          e.name.startsWith(".") ||
          e.name === "node_modules" ||
          e.name === "__pycache__" ||
          /\.py[co]$/u.test(e.name) ||
          e.name.includes(".test.")
        )
          continue;
        const p = path.join(current, e.name);
        if (e.isDirectory() || (e.isSymbolicLink?.() && frozenDependencyDirectory(p))) pending.push(p);
        else if (e.isFile()) result.push(p);
        else throw Error(`undeclared symlink/non-file input: ${p}`);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return result.sort();
}
// The CLI and worker enumerate local trees at snapshot boundaries. Readdir
// is still performed on every call, including negative dependency checks;
// synchronous traversal avoids one thread-pool round trip per directory.
export async function filesUnder(directory, { readDirectory = readdirSync } = {}) {
  return enumerateInputs(directory, readDirectory);
}
async function capturedFiles(snapshot, directory) {
  if (!snapshot.frozenInventory) return filesUnder(directory);
  return snapshot.frozenInventory.under(directory).filter((file) =>
    path
      .relative(directory, file)
      .split(path.sep)
      .every(
        (name) =>
          !name.startsWith(".") &&
          name !== "node_modules" &&
          name !== "__pycache__" &&
          !name.includes(".test.") &&
          !/\.py[co]$/u.test(name),
      ),
  );
}
async function toolchainKeys(
  snapshot,
  clientTargets,
  allowMissingContext,
  auditInputs,
  sectionContextExclusions,
) {
  snapshot.dependencies.beginObservationPhase({
    reuse: process.env.AIRI_COMPILER_DEPENDENCY_PHASE_CACHE !== "0",
  });
  const inputs = [];
  const inventory = new InputInventory();
  const inventoryDirectories = ["srcs/scripts", "srcs/plugins", "srcs/src", "scripts", "assets", "config"];
  for (const directory of inventoryDirectories) {
    const files = await capturedFiles(snapshot, path.join(root, directory));
    inventory.add(path.join(root, directory), files);
    // Membership is negative dependency evidence, not a request to read every
    // asset/configuration body. Actual producer closures capture their inputs.
  }
  snapshot.inventory = inventory;
  // Only reachable compiler modules are semantic inputs; independent analysis
  // tools may be edited concurrently without invalidating this build.
  for (const [file, bytes] of await publicationClosure(root, snapshot))
    inputs.push([path.relative(root, file), dependencyDigest(bytes)]);
  for (const file of [
    "README.md",
    "project.yaml",
    "srcs/package.json",
    "srcs/package-lock.json",
    "srcs/tsconfig.json",
    "srcs/shiki-config.mjs",
  ])
    inputs.push([file, await snapshot.hash(path.join(root, file))]);
  const portalStyles = await snapshot.dependencies.closure(portalStyleFiles(site), {
    client: true,
    inventory: true,
    cached: true,
  });
  for (const [file, value] of portalStyles) inputs.push([path.relative(root, file), dependencyDigest(value)]);
  // Dynamic filesystem consumers declare the same source paths as producers.
  // Symbols, authored source bindings and collection configuration are owned
  // by their capture phases rather than this host inventory.
  for (const file of [
    ...[projectConfig.site.assets.logo, projectConfig.site.assets.mascot].map((file) =>
      path.join(root, projectConfig.site.assets.dir, file),
    ),
  ])
    inputs.push([path.relative(root, file), await snapshot.hash(file)]);
  const config = semanticConfig(structuredClone(projectConfig));
  const contentConfig = contentCacheConfig(config);
  const titles = await snapshotClosure(snapshot, [path.join(site, "src/components/page-meta.ts")]);
  const contextAdmission = await snapshotClosure(snapshot, [
    path.join(site, "compiler/document/title/document-title-inspection.mjs"),
  ]);
  const titleAdmission =
    snapshot.frozenInventory && !snapshot.full
      ? await snapshotClosure(snapshot, [
          path.join(site, "compiler/document/title/document-title-worker.mjs"),
        ])
      : null;
  const authoredCode = await semanticSnapshotClosure(root, snapshot, [
    path.join(site, "compiler/authoring/comments/authored-code-check.mjs"),
  ]);
  const navigationAlgorithm = await snapshot.hash(path.join(site, "compiler/navigation/navigation.mjs"));
  const portalOutline = await snapshotClosure(snapshot, [path.join(site, "compiler/portal/portal-tree.mjs")]);
  const search = await snapshotClosure(snapshot, [
    path.join(site, "compiler/search/index/search.mjs"),
    path.join(site, "compiler/search/index/search-overlay.mjs"),
  ]);
  const renderer = await snapshotClosure(
    snapshot,
    [
      "renderer/renderer-bundle.mjs",
      "renderer/render-entry.tsx",
      "document/page/page-bindings-entry.tsx",
      "media/inspect-image.py",
    ].map((file) => path.join(site, "compiler", file)),
  );
  const styles = await snapshotClosure(snapshot, [path.join(site, "compiler/reader/reader-styles.mjs")]);
  const styleInputs = await captureReaderStyles(snapshot);
  const lock = inputs.find(([p]) => p === "srcs/package-lock.json")[1];
  const clientInputs = await snapshot.dependencies.closure(clientArtifactInputRoots(clientTargets), {
    client: true,
    inventory: true,
  });
  const minimapRuntimeKey = await nativeMinimapImplementation(snapshot);
  const workerRuntime = await snapshotClosure(snapshot, [path.join(site, "compiler/render-worker.mjs")]);
  const [rendererLock, stylesLock, portalLock, workerLock, titlesLock] = await Promise.all(
    [renderer, styles, portalOutline, workerRuntime, titles].map((closure) =>
      phasePackageKey(root, snapshot, closure, lock),
    ),
  );
  const readonlyInputs = await snapshot.dependencies.closure(navigationRuntimeInputRoots(site), {
    client: true,
    inventory: true,
  });
  const browserReaderInputs = await snapshot.dependencies.closure(
    clientArtifactInputRoots(["appJS", "diagramJS"]),
    { client: true, inventory: true, cached: true },
  );
  const pageProducer = await snapshotClosure(snapshot, [
    path.join(site, "compiler/document/page/document-page-driver.mjs"),
  ]);
  const clientKey = closureKey(root, new Map([...clientInputs, ...readonlyInputs]));
  const readerClients = new Map([...browserReaderInputs, ...readonlyInputs]);
  const keys = {
    all: keyOf(
      ABI,
      inputs,
      config,
      clientKey,
      minimapRuntimeKey,
      styleInputs,
      process.version,
      process.platform,
      process.arch,
    ),
    minimapRuntime: minimapRuntimeKey,
    browserInputs: {
      navigation: new Set(readonlyInputs.keys()),
      reader: new Set(browserReaderInputs.keys()),
      styles: new Set(styleInputs.dependencies.map(([file]) => file)),
      portal: new Set([...portalStyles.keys()].filter((file) => file.endsWith(".css"))),
      blocked: new Set([
        ...pageProducer.keys(),
        ...search.keys(),
        ...[...portalStyles.keys()].filter((file) => !file.endsWith(".css")),
      ]),
    },
    // A release bump or README counter changes publication, not imported
    // renderer modules. Tasks receive fresh assets, source and keys; preserve
    // initialized workers only under the complete renderer runtime recipe.
    // Workers import the renderer kit dynamically. Its external package epoch
    // must also retire workers, or their module cache could retain old React
    // even though the newly supplied kit itself has the right fingerprint.
    workerRuntime: closureKey(
      root,
      workerRuntime,
      contentConfig,
      keyOf(workerLock, rendererLock),
      minimapRuntimeKey,
      process.version,
      process.platform,
      process.arch,
    ),
    clientRuntime: closureKey(
      root,
      clientInputs,
      contentConfig,
      lock,
      await snapshot.hash(path.join(site, "scripts/page/browser/client-artifacts.mjs")),
      process.version,
      process.platform,
      process.arch,
    ),
    styles: closureKey(root, styles, stylesLock, process.version),
    styleInputs,
    ...(await documentAlgorithmKeys(root, snapshot, {
      contentConfig,
      qualityIndependent: true,
    })),
    search: closureKey(
      root,
      search,
      documentSearchConfig(contentConfig),
      ["srcs/package-lock.json", await phasePackageKey(root, snapshot, search, lock)],
      process.version,
    ),
    renderer: closureKey(root, renderer, rendererLock, process.version, process.platform, process.arch),
    titles: keyOf(
      closureKey(root, titles, titlesLock, process.version),
      closureKey(root, contextAdmission),
      allowMissingContext === true,
      sectionContextExclusions,
    ),
    titleAdmission:
      titleAdmission &&
      closureKey(
        root,
        titleAdmission,
        await phasePackageKey(root, snapshot, titleAdmission, lock, { installedFiles: filesUnder }),
        process.version,
        process.platform,
        process.arch,
      ),
    authoredCode: closureKey(
      root,
      authoredCode,
      await phasePackageKey(root, snapshot, authoredCode, lock, {
        installedFiles: filesUnder,
        installedInputs: auditInputs,
      }),
      process.version,
    ),
    readerNavigation: closureKey(
      root,
      await snapshotClosure(snapshot, [
        path.join(site, "compiler/navigation/records/reader-navigation.mjs"),
        path.join(site, "compiler/navigation/records/reader-navigation-outline-worker.mjs"),
      ]),
      process.version,
    ),
    // Source inventories and index bindings can change independently of the
    // document outline derived from the verified Markdown and metadata.
    readerNavigationOutline: closureKey(
      root,
      await snapshotClosure(snapshot, [
        path.join(site, "compiler/navigation/records/reader-navigation-outline-capture.mjs"),
        path.join(site, "compiler/navigation/records/reader-navigation-outline-worker.mjs"),
      ]),
      process.version,
    ),
    navigation: closureKey(root, titles, titlesLock, navigationAlgorithm, process.version),
    portalOutline: closureKey(root, portalOutline, portalLock, process.version),
  };
  keys.collectionInputs = collectionDeliveryInputs({
    document: Object.fromEntries(
      ["front", "code", "region", "domain", "web", "prepared", "page", "payload"].map((name) => [
        name,
        keys[name],
      ]),
    ),
    renderer: keys.renderer,
    styles: keys.styles,
    styleInputs: keys.styleInputs,
    clients: closureKey(
      root,
      readerClients,
      contentConfig,
      lock,
      await snapshot.hash(path.join(site, "scripts/page/browser/client-artifacts.mjs")),
      process.version,
      process.platform,
      process.arch,
    ),
    minimapRuntime: minimapRuntimeKey,
    titles: keys.titles,
    navigation: keys.navigation,

    readerNavigation: keys.readerNavigation,
    navigationDelivery: keyOf(
      navigationRecordImplementation(),
      documentNavigationRecordImplementation(),
      COMMENT_RECORD_BINDING,
    ),
    search: keys.search,
    config: contentConfig,
  });
  keys.collection = collectionDeliveryKey(keys.collectionInputs);
  const branding = [];
  for (const file of [projectConfig.site.assets.logo, projectConfig.site.assets.mascot])
    branding.push([file, await snapshot.hash(path.join(root, projectConfig.site.assets.dir, file))]);
  keys.intro = keyOf(
    "intro-producers/1",
    ...[
      "front",
      "code",
      "region",
      "domain",
      "web",
      "prepared",
      "page",
      "renderer",
      "styles",
      "styleInputs",
    ].map((name) => keys[name]),
    keys.collectionInputs.clients,
    keys.minimapRuntime,
    branding,
    contentConfig,
    identityFor(""),
  );
  if (clientTargets.some((target) => PORTAL_CLIENT_TARGETS.includes(target))) {
    const portal = await snapshotClosure(snapshot, [
      path.join(site, "compiler/portal/portal-publish.mjs"),
      path.join(site, "compiler/portal/portal-render.tsx"),
    ]);
    const clients = await snapshot.dependencies.closure(clientArtifactInputRoots(PORTAL_CLIENT_TARGETS), {
      client: true,
      inventory: true,
      cached: true,
    });
    for (const file of portal.keys()) keys.browserInputs.blocked.add(file);
    for (const file of clients.keys())
      if (!keys.browserInputs.portal.has(file)) keys.browserInputs.blocked.add(file);
    keys.portal = closureKey(
      root,
      new Map([...portal, ...clients, ...portalStyles]),
      config,
      await phasePackageKey(root, snapshot, portal, lock),
      lock,
      process.version,
      process.platform,
      process.arch,
    );
  } else keys.portal = null;
  return keys;
}
function collectionSourceReader(
  id,
  { keys, snapshot, verifySources, documentInputs, config = collectionConfig(source, id) },
) {
  if (!sourcesEnabled(config)) return async () => null;
  const names = documentInputs.map(({ name }) => name);
  const portalCollection = projectConfig.site.portal.systems.some((system) => system.collection === id);
  let navigationRequested = false;
  try {
    navigationRequested = names.some(
      (name) => documentUsesSymbols(config, name) && documentSourceScopes(config, name).length > 0,
    );
  } catch {
    /* The ordinary navigation path retains configuration diagnostics. */
  }
  return ({ sourcePath, input, authoredAudit, qualityAlgorithm }) =>
    readDocumentSources(sourcePath, {
      root,
      markdown: () => snapshot.text(sourcePath),
      markdownHash: input.hash,
      markdownBytes: input.size,
      authoredAudit,
      qualityAlgorithm,
      snapshot,
      lazyMetadata: true,
      verify: (input) =>
        verifySources({
          ...input,
          authoredAudit,
          ...(navigationRequested && verifySources.navigationPhase
            ? {
                navigationOutline: {
                  owner: snapshot,
                  entry: new URL("./navigation/records/reader-navigation-outline.mjs", import.meta.url).href,
                  recipe: keys.readerNavigationOutline,
                  reviewVersion: config.pipeline === "review",
                  ...(portalCollection ? { portalOutlineKey: keys.portalOutline } : {}),
                },
              }
            : {}),
        }),
    });
}
const buildSourceLocks = new WeakMap();

function buildSourceLock(snapshot) {
  if (!buildSourceLocks.has(snapshot)) {
    const pending = snapshot
      .text(path.join(symbolRoot, "symbols.lock.json"))
      .then(JSON.parse)
      .catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    buildSourceLocks.set(snapshot, pending);
  }
  return buildSourceLocks.get(snapshot);
}

// Start the largest independent projects while other collections can still
// fill the remaining lanes. Only the producer launch order changes.
function coldCaptureOrder(ids, inputs, lock, advanceBodies) {
  const weights = new Map();
  for (const id of ids) {
    const documents = lock?.collections?.[id]?.documents;
    let largest = 0;
    for (const { name } of inputs.get(id)) {
      const binding = documents?.[name];
      if (!binding) continue;
      for (const project of bindingProjects(binding)) {
        const config = lock.projects[project]?.configuration;
        largest = Math.max(largest, config?.sourceFiles?.length ?? 0);
      }
    }
    weights.set(id, largest);
  }
  const sorted = ids.toSorted((a, b) => weights.get(b) - weights.get(a));
  if (!advanceBodies) return sorted;
  // Fill both native lanes first. Collections without a project can then
  // deliver their documents without waiting behind the next native job.
  const pending = sorted.slice(2);
  return [
    ...sorted.slice(0, 2),
    ...pending.filter((id) => !weights.get(id)),
    ...pending.filter((id) => weights.get(id)),
  ];
}

async function captureCollection(
  id,
  {
    keys,
    assetBytes,
    snapshot,
    symbolOverride,
    indexReads,
    verifySources,
    readSource,
    sourceMetadataStore,
    timings,
    evidenceFull,
    documentInputs,
    retryIndex,
    semanticAdmission,
    candidateSymbolLock,
    audience = "local",
  },
) {
  const collectionStarted = performance.now();
  const directory = path.join(source, id);
  const config = collectionConfig(source, id);
  const search = readCollectionSearch(directory);
  const pipeline = collectionPipeline(source, id, source);
  /* 版本记录在这里就解析成渲染器要的扁平形态（entry/repository/branch/commit），
     并且只解一次 —— 渲染插件按扁平语法校验，直接递 config.revisions 的话，
     多仓库集合的每个条目都会被判「repositories 是未知字段」。
     collectionConfig() 已用 validateCollectionRevisions 校过原始配置，这里不再复检。 */
  const revisions = resolveDocumentRevisions(config, projectConfig.collections.defaultBranch);
  const docs = [];
  const names = documentInputs.map(({ name }) => name);
  // Check the frozen lock against the independent collection declaration, even
  // for source-only pages whose symbol navigation is disabled.
  if (config.projectSources?.length) {
    const lock = await buildSourceLock(snapshot);
    for (const name of names) {
      const rule = config.documentSettings?.[name]?.preSourceRevisions;
      const binding = lock?.collections[id]?.documents[name];
      if (!rule && !binding?.preOnly) continue;
      if (!rule || binding?.preOnly !== true)
        throw Error(`${id}/${name}: PRE 单篇版本声明与冻结来源绑定不一致`);
      const projects = (binding.sources ?? [binding]).map((item) => lock.projects[item.project]);
      for (const project of projects) {
        if (project?.kind === "local") continue;
        const source = config.projectSources.find((item) => "PROJECTS/" + item.path === project?.root);
        if (!source || project.revision !== (rule[source.id] ?? source.revision ?? source.checkout))
          throw Error(`${id}/${name}: 冻结来源与文档声明的提交不一致`);
      }
      for (const [sourceId, revision] of Object.entries(rule)) {
        const source = config.projectSources.find((item) => item.id === sourceId);
        if (!projects.some((item) => item?.root === "PROJECTS/" + source.path && item.revision === revision))
          throw Error(`${id}/${name}: 冻结来源与 PRE 单篇提交不一致`);
      }
    }
  }
  const existingNames = collectionDocuments(directory, {
    inventory: snapshot.frozenInventory,
  });
  const sourceNavigationOutlines = new Map();
  const portalOutlineKey = projectConfig.site.portal.systems.some((system) => system.collection === id)
    ? keys.portalOutline
    : null;
  const sourceSafety = snapshot.frozenInventory ? loadSourceSafety(root) : null;
  const readSources =
    readSource ??
    collectionSourceReader(id, {
      keys,
      snapshot,
      verifySources,
      documentInputs,
      config,
    });
  const sourceDocs = await mapPool(documentInputs, ioConcurrency(documentInputs.length), async (document) => {
    const { id, sourcePath, input, title, authoredCodeKey, authoredAudit, qualityAlgorithm } = document;
    const sources = await readSources(document);
    // Inline application resources must participate before collection admission. Capturing
    // them only after a collection is dirty misses resource-only edits.
    const capturedSource = await snapshot.capture(sourcePath, true);
    const appSource = capturedSource.bytes.toString("utf8");
    sourceSafety?.assertSafe(appSource, sourcePath);
    const inlineAppInputs = /(?:`{3,}|~{3,})[ \t]*inline-app(?:\s|$)/m.test(appSource)
      ? captureInlineAppInputs(appSource, { sourcePath, root })
      : undefined;
    // Example bytes belong to the collection that declares them (collection.yaml
    // examples:), and only the binding document's identity depends on them.
    const exampleAssets = captureDocumentExampleAssets(appSource, root, config.exampleRoot);
    if (sources?.navigationOutline) sourceNavigationOutlines.set(sourcePath, sources.navigationOutline);
    return {
      id,
      title,
      ...(inlineAppInputs ? { inlineAppInputs, inlineAppKey: digest(canonical(inlineAppInputs)) } : {}),
      ...(exampleAssets ? { exampleAssets, exampleKey: digest(canonical(exampleAssets)) } : {}),
      authoredCodeKey,
      authoredAudit,
      qualityAlgorithm,
      checks: config.checks,
      sourceExcerptAudit: sources?.excerptAudit ?? null,
      sourcePath,
      documentPath: path.posix.join(
        "/__docs__",
        projectConfig.site.srcRoot,
        path.relative(source, sourcePath).split(path.sep).join("/"),
      ),
      hash: input.hash,
      ...(sourceSafety ? { checkedSourceSafetyDigest: capturedSource.hash } : {}),
      bytes: input.size,
      sourceMetadata: sources?.metadata ?? null,
      ...(sources?.metadataReference ? { sourceMetadataReference: sources.metadataReference } : {}),
      documentComments: sources?.documentComments ?? [],
      sourceContextTargets:
        sources?.contextTargets ?? (sources?.metadata ? contextSourceTargets(sources.metadata) : null),
      sourceCardTargets:
        sources?.sourceContextBindings?.contexts.flatMap((binding) =>
          (binding?.cards ?? []).flatMap((card) => card.targets),
        ) ??
        Object.values(sources?.metadata?.references ?? {})
          .filter((entry) => entry.kind === "card")
          .flatMap((entry) => entry.targets),
      sourceMetadataHash: sources?.hash ?? null,
      sourceDiagnostics: sources?.diagnostics ?? [],
      sourceStatusKey: sourceRenderFactsKey(sources),
    };
  });
  assertCollectionSourceAdmission(sourceDocs, config, audience);
  const mode = symbolMode(config, symbolOverride);
  const symbolNames = mode === "required" ? names.filter((name) => documentUsesSymbols(config, name)) : [];
  const symbolStarted = performance.now();
  if (timings) timings[`capture.collection.${id}.sources`] = symbolStarted - collectionStarted;
  const symbols = symbolNames.length
    ? await captureCollectionSymbols({
        root: symbolRoot,
        cache: symbolCache,
        snapshot,
        indexReads,
        retryIndex,
        semanticAdmission,
        candidatePreview: Boolean(candidateSymbolLock),
        evidenceFull,
        sourceMetadata: new Map(sourceDocs.map((doc) => [`${doc.id}.md`, doc.sourceMetadata])),
        documentComments: sourceDocs
          .filter((doc) => documentUsesSymbols(config, doc.id + ".md"))
          .flatMap((doc) => doc.documentComments),
        sourceContextTargets: new Map(sourceDocs.map((doc) => [`${doc.id}.md`, doc.sourceContextTargets])),
        sourceCardTargets: new Map(sourceDocs.map((doc) => [`${doc.id}.md`, doc.sourceCardTargets])),
        id,
        documents: symbolNames,
        existingDocuments: existingNames,
        pipeline,
        config,
        directory,
        lock: candidateSymbolLock
          ? validateSymbolLock(
              JSON.parse(
                await snapshot.text(path.join(symbolRoot, candidateSymbolLock ?? "symbols.lock.json")),
              ),
            )
          : await readSymbolLock(symbolRoot, {
              snapshot,
              hostRuntime: semanticAdmission === "configured",
            }),
      })
    : null;
  if (timings) timings[`capture.collection.${id}.symbols`] = performance.now() - symbolStarted;
  docs.push(...sourceDocs);
  const navigationStarted = performance.now();
  const navigation = await captureReaderNavigation({
    root,
    sourceInputs: new Map(
      sourceDocs.map((document) => [
        document.sourcePath,
        {
          ...document,
          owner: snapshot,
          root,
          navigationPhase: verifySources.navigationPhase,
          navigationOutline: sourceNavigationOutlines.get(document.sourcePath),
        },
      ]),
    ),
    directory,
    config,
    symbols,
    names,
    documentSources: new Map(sourceDocs.map((document) => [`${document.id}.md`, document])),
    sourceMetadataStore,
    snapshot,
    settings: projectConfig.audits.coverage,
    cache,
    algorithm: keys.readerNavigationOutline,
    runOutline: verifySources.outline,
    portalOutlineKey,
    audience,
  });
  if (timings) timings[`capture.collection.${id}.navigation`] = performance.now() - navigationStarted;
  const maintenance = (config.revisions ?? [])
    .filter((revision) => !existingNames.includes(revision.entry))
    .map((revision) => ({
      state: "retired-binding",
      document: revision.entry,
      reason: "revision declaration names a deleted document",
    }));
  const identity = identityFor(id, config);
  const inputFields = collectionInputFields({
    algorithm: keys.collectionInputs,
    config: { collection: config, identity, portalMember: Boolean(portalOutlineKey) },
    search,
    documents: docs.map((d) => [
      d.id,
      d.hash,
      d.sourceMetadataHash,
      d.sourceStatusKey,
      ...(d.inlineAppKey ? [d.inlineAppKey] : []),
      ...(d.exampleKey ? [["examples", d.exampleKey]] : []),
    ]),
    images: assetBytes,
    symbols: symbols?.key ?? null,
    navigation,
  });
  return {
    id,
    config,
    identity,
    navigation,
    revisions: revisions.filter((revision) => names.includes(revision.entry)),
    maintenance,
    search,
    pipeline,
    symbols,
    docs,
    inputFields,
    input: collectionInputKey(inputFields),
  };
}
const collectionGates = (c, renderedDocs = {}) => {
  const sources = c.docs
    .map((d) => {
      const diagnostics = [
        ...(d.sourceDiagnostics ?? []),
        ...(renderedDocs[d.id]?.sourceStatus?.diagnostics ?? []),
      ];
      return {
        document: d.id,
        diagnostics: [...new Map(diagnostics.map((value) => [canonical(value), value])).values()],
      };
    })
    .filter((d) => d.diagnostics.length);
  return {
    policy: GATE_POLICY,
    semantics: [...(c.symbols?.gates ?? []), ...(c.maintenance ?? [])],
    sources,
  };
};
function currentCollectionQuality(owner, collection, policy, mode, titleKey) {
  let docs = owner.docs;
  for (const document of collection.docs) {
    const quality = documentQualityForTask({
      ...document,
      commentReview: mode,
    });
    const before = docs?.[document.id];
    const sourceProofMetadata = document.sourceMetadataReference
      ? {
          version: 1,
          sourceHash: document.sourceMetadataHash,
          reference: document.sourceMetadataReference,
        }
      : null;
    if (
      before &&
      ((titleKey !== undefined && before.titleKey !== titleKey) ||
        canonical(before.quality) !== canonical(quality) ||
        canonical(before.sourceProofMetadata ?? null) !== canonical(sourceProofMetadata))
    ) {
      if (docs === owner.docs) docs = { ...docs };
      const { sourceProofMetadata: _previousMetadata, ...rest } = before;
      docs[document.id] = {
        ...rest,
        quality,
        authoredCodeKey: document.authoredCodeKey,
        ...(titleKey !== undefined ? { titleKey } : {}),
        ...(sourceProofMetadata ? { sourceProofMetadata } : {}),
      };
    }
  }
  return docs === owner.docs && canonical(owner.commentPolicy) === canonical(policy)
    ? owner
    : { ...owner, docs, commentPolicy: policy };
}
function currentReceiptQuality(receipt, captured, policy, mode, introAudit, algorithm) {
  let collections = receipt.collections,
    root = receipt.root;
  for (const collection of captured) {
    const before = collections[collection.id];
    if (!before) continue;
    const next = currentCollectionQuality(before, collection, policy, mode);
    if (next !== before) {
      if (collections === receipt.collections) collections = { ...collections };
      collections[collection.id] = next;
    }
  }
  if (introAudit) {
    const quality = documentQualityForTask({
      hash: introAudit.inputDigest,
      authoredAudit: introAudit,
      qualityAlgorithm: algorithm,
      commentReview: mode,
    });
    if (
      canonical(root.quality) !== canonical(quality) ||
      canonical(root.commentPolicy) !== canonical(policy) ||
      root.introSourceHash !== introAudit.inputDigest
    )
      root = {
        ...root,
        quality,
        introSourceHash: introAudit.inputDigest,
        commentPolicy: policy,
      };
  }
  return collections === receipt.collections && root === receipt.root
    ? receipt
    : { ...receipt, collections, root };
}
// Output names are data; "__proto__" must stay an own property.
const setOutput = (outputs, file, hash) =>
  file === "__proto__"
    ? Object.defineProperty(outputs, file, {
        value: hash,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    : (outputs[file] = hash);
const sameInputRecord = (a, b) =>
  a === b || (a?.stamp === b?.stamp && a?.hash === b?.hash && a?.stable === b?.stable);
// A resident receipt is reused across builds; its merged output map is too.
const committedOutputs = new WeakMap();
const allOutputs = (state) =>
  committedOutputs.get(state) ??
  composeOutputManifests(
    state?.root?.outputs ?? {},
    ...Object.values(state?.collections ?? {}).map((c) => c.outputs),
  );
// Unchanged collections keep their committed (frozen) output maps, so a
// generation key only canonicalizes the maps a build actually replaced.
const outputKeys = new WeakMap();
const outputCounts = new WeakMap();
const outputCount = (outputs) => {
  let count = outputCounts.get(outputs);
  if (count === undefined)
    outputCounts.set(outputs, (count = Object.keys(outputManifestRecord(outputs)).length));
  return count;
};
/** Passive collection of the symbols cache entries this output owns. It runs
 * after the build released its reader; a live reader elsewhere makes it skip,
 * and the next committed build collects instead. It never fails a build. */
async function collectOwnedSymbols(result) {
  if (!result?.committed) return;
  try {
    const { collectOutputSymbols } = await import("./symbols/symbols-cache-gc.mjs");
    const outcome = await collectOutputSymbols({
      symbols: symbolCache,
      compilerRoot: compilerCacheRoot,
      stateFile,
    });
    if (outcome.removed?.requests || outcome.temporaries?.files)
      taskLog(
        `已回收符号缓存：${outcome.removed?.requests ?? 0} 个被取代的索引请求、` +
          `${outcome.removed?.blobs ?? 0} 个对象（${outcome.removed?.blobBytes ?? 0} 字节）、` +
          `${outcome.temporaries?.files ?? 0} 个中断遗留的临时文件`,
      );
    if (outcome.status === "busy" || outcome.status === "changed" || outcome.status === "partial")
      taskLog(`符号缓存回收留待下次构建（${outcome.status}）`);
  } catch (error) {
    compilerWarning("[symbols] cache collection deferred: " + error.message);
  }
}
const compilerWarning = (message) => {
  taskLog(message);
  taskDiagnostic(message, {
    level: "warning",
    backend: "compiler",
    code: "COMPILER_WARNING",
  });
};
const outputsKey = (outputs) => {
  let key = outputKeys.get(outputs);
  if (key === undefined) outputKeys.set(outputs, (key = outputManifestDigest(outputs)));
  return key;
};

async function gcCommittedOutputs(
  state,
  previous = null,
  { before = allOutputs(previous), after = allOutputs(state), retired, producerLock, workspace } = {},
) {
  await mirrorOutputReceipt({
    root: dist,
    file: stateFile,
    current: after,
    queueFile: gcStateFile,
  });
  const retirement = {
    root: dist,
    file: gcStateFile,
    generation: state.generation,
    previousGeneration: previous?.generation,
    current: after,
    retired: retired ?? Object.keys(before).filter((name) => !Object.hasOwn(after, name)),
  };
  if (!dist.startsWith(workspace + path.sep)) return maintainExplicitOutput(stateFile, retirement);
  await registerOutputMaintenance(workspace, {
    root: dist,
    file: gcStateFile,
    stateFile,
    producerLock,
    ...(projectConfig.site.cacheBudgetBytes
      ? {
          cachePolicy: {
            buildCacheDir: projectConfig.site.buildCacheDir,
            budgetBytes: projectConfig.site.cacheBudgetBytes,
            idleMaxDays: projectConfig.site.cacheIdleMaxDays,
          },
        }
      : {}),
  });
  return enqueueOutputRetirements(retirement);
}

function processUsageDelta(before) {
  return Object.fromEntries(
    Object.entries(process.resourceUsage()).map(([key, value]) => [
      key,
      key === "maxRSS" ? value : value - before[key],
    ]),
  );
}

// The last symbol manifest of each (frozen) root closure, with the frozen
// per-document parts it was proven for. An unchanged set needs no re-proof.
// A re-rendered document returns a fresh but usually equal small part.
const symbolManifests = new WeakMap();
const samePart = (known, part) => {
  if (known === part) return true;
  const names = Object.keys(part);
  return (
    names.length <= 4096 &&
    names.length === Object.keys(known).length &&
    names.every((name) => Object.hasOwn(known, name) && known[name] === part[name])
  );
};

/** The collection's symbol resource manifest entry. Its resources are the
 * root closure and every document's symbol outputs, merged by the caller. */
async function finalizeSymbolOutputs(
  collection,
  committed,
  store,
  counters,
  committedOutputs = {},
  trusted = true,
  preparedRoots,
  signal,
  parallel = false,
  commentsFile = "symbol-resources.json",
) {
  if (!collection.symbols) return committed.symbolRootOutputs ?? {};
  const projects = Object.fromEntries(
    Object.entries(collection.symbols.projects).map(([id, index]) => [
      id,
      { root: index.ref.hash, coverage: index.value.coverage },
    ]),
  );
  const parts = [
    committed.symbolRootOutputs,
    ...Object.values(committed.docs).map(
      (document) => document.navigationExtras?.outputs ?? document.symbolOutputs ?? {},
    ),
  ];
  const comments = (collection.symbols.comments ?? []).map((row) =>
    row.comments
      ? { ...row, location: navigationRecordLocation(committed.symbolDelivery.roots[row.comments.hash]) }
      : row,
  );
  const header = canonical([collection.id, committed.symbolRuntime, projects, comments, commentsFile]);
  const known = trusted ? symbolManifests.get(committed.symbolRootOutputs) : undefined;
  if (
    known?.header === header &&
    known.parts.length === parts.length &&
    known.parts.every((part, index) => samePart(part, parts[index]))
  ) {
    counters.symbolResourcesTrusted += known.resources;
    return known.outputs;
  }
  const graph = new NavigationGraph(symbolCache);
  const resources = new Set(Object.keys(committed.symbolRootOutputs));
  const commentOutputs = {};
  const commentTables = new Map(
    comments.filter((row) => row.comments).map((row) => [row.comments.hash, row.comments]),
  );
  for (const ref of commentTables.values())
    for (const resource of await graph.closure(ref, { signal })) {
      const name = `symbol-assets/${resource.hash}.js`;
      resources.add(name);
      commentOutputs[name] = resource.hash;
    }
  for (const document of Object.values(committed.docs))
    for (const name of Object.keys(document.navigationExtras?.outputs ?? document.symbolOutputs ?? {}))
      resources.add(name);
  await verifyResourceBatch(
    [...resources],
    parallel ? ioConcurrency(resources.size) : 1,
    async (name) => {
      const match = /^(symbol-assets|symbol-packs|symbol-records)\/([a-f0-9]{64})\.js$/u.exec(name);
      if (!match) throw Error(`invalid navigation output: ${name}`);
      const hash = match[2];
      // The last committed receipt already proved this blob, and the content
      // store never deletes blobs. A later corrupt read still fails restore.
      if (
        committedOutputs[name] === hash ||
        (preparedRoots?.has(committed.symbolRootOutputs) && committed.symbolRootOutputs[name] === hash)
      ) {
        counters.symbolResourcesTrusted++;
        return;
      }
      if (await store.has(hash)) return;
      if (match[1] !== "symbol-assets") throw Error(`missing/corrupt navigation pack: ${name}`);
      const bytes = await graph.store.get(hash);
      if (!bytes || (await store.put(bytes)) !== hash)
        throw Error(`missing/corrupt navigation resource: ${name}`);
      counters.symbolResourcesMaterialized++;
    },
    { signal },
  );
  const manifest = {
    version: 1,
    kind: "symbol-resources",
    collection: collection.id,
    runtime: committed.symbolRuntime,
    projects,
    comments,
    ...(committed.symbolDelivery ? { delivery: committed.symbolDelivery } : {}),
    gates: collection.symbols.gates ?? [],
    resources: [...resources].sort(),
  };
  const name = `${collection.id}/${commentsFile}`;
  const encoded = canonical(manifest);
  // The interactive control does not need the full resource inventory. It is
  // mutable publication metadata; the referenced tables remain immutable.
  const control = canonical({
    version: manifest.version,
    kind: manifest.kind,
    collection: manifest.collection,
    comments,
  });
  const outputs = Object.freeze({
    ...commentOutputs,
    [name]: await store.put(encoded),
    [name.slice(0, -5) + ".js"]: await store.put(`airiSymbolResources(${control});\n`),
  });
  // Every resource was just proven present in the store, which never deletes
  // blobs; the parts are frozen so identity implies the same resources.
  for (const part of parts) Object.freeze(part);
  symbolManifests.set(committed.symbolRootOutputs, {
    header,
    parts,
    outputs,
    resources: resources.size,
  });
  return outputs;
}

// Only actual semantic CAS reads can request this one-shot recovery. Graph
// shutdown can repeat its original failure; unrelated/cleanup failures and
// cancellation must still stop the build instead of being hidden by a retry.
function navigationInputUnavailable(error) {
  const pending = [error],
    seen = new Set();
  let missing = false;
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    if (node.name === "AbortError" || node.code === "ABORT_ERR" || node.diagnostic?.stage === "cleanup")
      return false;
    const nested = [...(node.cause ? [node.cause] : []), ...(Array.isArray(node.errors) ? node.errors : [])];
    if (nested.length) {
      pending.push(...nested);
      continue;
    }
    if (
      !/missing\/corrupt (?:navigation object|prebuilt navigation receipt|navigation record source)\b/iu.test(
        node.message ?? "",
      )
    )
      return false;
    missing = true;
  }
  return missing;
}

export async function buildProject(options = {}) {
  options = { ...options, semanticAdmission: options.semanticAdmission ?? "configured" };
  assertContextBuildMode(options);
  // The caller may reuse its editor buffer while the host acquires resources.
  // Capture this request before the first suspension; the signal stays owned
  // by the existing build/session lifecycle.
  if (options.documentEdits !== undefined)
    options = {
      ...options,
      documentEdits: structuredClone(options.documentEdits),
    };
  const started = performance.now();
  let failedAttemptMs = 0,
    resetMs = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    let committed = false;
    const attemptStarted = performance.now();
    try {
      const result = await buildProjectAttempt({
        ...options,
        repairMissingIndexes: Boolean(options.repairMissingIndexes || attempt),
        onCommitted: () => {
          committed = true;
        },
      });
      if (!attempt) return result;
      const total = performance.now() - started;
      taskLog(
        `[compiler] repaired ${(total / 1000).toFixed(2)}s including ${(failedAttemptMs / 1000).toFixed(2)}s failed attempt`,
      );
      return {
        ...result,
        counters: { ...result.counters, missingIndexRepairRetries: 1 },
        timings: {
          ...result.timings,
          missingIndexRepairFailedAttempt: failedAttemptMs,
          missingIndexRepairWorkerReset: resetMs,
          missingIndexRepairSuccessfulAttempt: performance.now() - attemptStarted,
          total,
        },
      };
    } catch (error) {
      const failure = navigationRepairFailure(error);
      if (
        attempt ||
        options.repairMissingIndexes ||
        committed ||
        failure.unsafe ||
        !failure.recoverable ||
        options.signal?.aborted ||
        options.verifyOnly ||
        options.force ||
        options.verify === "full" ||
        options.retryIndex ||
        options.candidateSymbolLock ||
        (options.semanticAdmission ?? "configured") !== "configured"
      )
        throw error;
      // The awaited attempt includes producer/reader release and every started
      // worker. Never begin repair while a failed attempt still owns its locks.
      if (failure.proof) {
        const { recoverFailedNavigationCache } =
          await import("./navigation/recovery/navigation-cache-recovery.mjs");
        if (!(await recoverFailedNavigationCache(symbolCache, { signal: options.signal }))) throw error;
      }
      failedAttemptMs = performance.now() - attemptStarted;
      const resetStarted = performance.now();
      if (retainedWorkers) {
        while (compilerResourceTransition) await compilerResourceTransition.catch(() => {});
        if (activeCompilerBuilds) throw error;
        const transition = retainedWorkers.clear();
        compilerResourceTransition = transition;
        try {
          await finishWithCleanup(error, [() => transition]);
        } finally {
          if (compilerResourceTransition === transition) compilerResourceTransition = null;
        }
      }
      resetMs = performance.now() - resetStarted;
      taskDiagnostic("语义索引缓存需要重建，正在重试本次冻结构建", {
        level: "warning",
        backend: "navigation",
        code: "NAVIGATION_CACHE_REPAIR",
      });
    }
  }
}

/** Retry only actual navigation-cache absence or integrity failure, including transported worker
 * errors. An unrelated ENOENT, cancellation or failed cleanup is not repair. */
function navigationRepairFailure(error, seen = new Set()) {
  if (!error || typeof error !== "object" || seen.has(error)) return { recoverable: false, unsafe: true };
  seen.add(error);
  try {
    const children = [error.cause, ...(Array.isArray(error.errors) ? error.errors : [])].filter(Boolean);
    const nested = children.map((value) => navigationRepairFailure(value, seen));
    const ownMissing =
      /missing\/corrupt navigation (?:object [a-f0-9]{64}|record source: [a-f0-9]{64})|missing\/corrupt prebuilt navigation receipt|exact prebuilt index is missing/iu.test(
        error.message ?? "",
      );
    const ownProof =
      error.code === "PROOF_INTEGRITY" ||
      /owned (?:navigation|proof) store failed scrub/u.test(error.message ?? "");
    return {
      // A wrapper may add context, but one missing-cache leaf cannot hide an
      // independent source, compilation or cleanup failure in the same batch.
      recoverable: nested.length ? nested.every((value) => value.recoverable) : ownMissing || ownProof,
      proof: ownProof || nested.some((value) => value.proof),
      unsafe:
        error.name === "AbortError" ||
        error.code === "ABORT_ERR" ||
        error.diagnostic?.stage === "cleanup" ||
        nested.some((value) => value.unsafe),
    };
  } finally {
    seen.delete(error);
  }
}

async function buildProjectAttempt(options) {
  while (compilerResourceTransition) await compilerResourceTransition.catch(() => {});
  activeCompilerBuilds++;
  let releaseReader, releaseArtifacts, result, auditPool, primaryFailure;
  try {
    const diagnostic = { stage: options.verifyOnly ? "verify" : "resources" };
    // Lease the cache actually read by semantic consumers (including isolated
    // test roots and frozen-command origin roots), not the execution-code root.
    const symbolsCache = symbolCache;
    await mkdir(symbolsCache, { recursive: true });
    if (!options.verifyOnly && (options.semanticAdmission ?? "configured") === "configured")
      await (
        await import("./navigation/recovery/navigation-cache-recovery.mjs")
      ).recoverFailedNavigationCache(symbolsCache, {
        signal: options.signal,
      });
    releaseReader = await acquireReader(symbolsCache, {
      purpose: "document-build",
    });
    await mkdir(cache, { recursive: true });
    releaseArtifacts = await acquireReader(cache, {
      purpose: "document-build",
      waitMs: 60000,
      signal: options.signal,
    });
    return (result = await withTask(options.verifyOnly ? "校验构建产物" : "编译文档", () =>
      inDiagnosticContext(diagnostic, () =>
        buildProjectCore(
          {
            ...options,
            onAuditPool: (pool) => {
              auditPool = pool;
            },
          },
          diagnostic,
        ),
      ),
    ));
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    await finishWithCleanup(primaryFailure, [
      async () => {
        const transferReader = Boolean(result?.committed && auditPool?.deferredMetrics.pending);
        if (transferReader) {
          // Keep semantic proof bytes leased until the pinned audit finishes.
          auditPool.releaseSourceReader = releaseReader;
          releaseReader = null;
        }
        if (releaseReader && result?.committed) {
          await releaseReader().catch((error) =>
            deferMaintenance(cache, "reader-release", error, {
              generation: result.generation,
            }),
          );
          await collectOwnedSymbols(result);
        } else await releaseReader?.();
      },
      () => releaseArtifacts?.(),
      async () => {
        activeCompilerBuilds--;
        if (auditPool) {
          if (!result?.committed) await auditPool.close({ cancel: true });
          else if (auditPool.deferredMetrics.pending) {
            backgroundAudits.add(auditPool);
            // The host sends the committed result before this next event-loop turn.
            // The queue owns separate frozen-input pins and host memory leases.
            setImmediate(async () => {
              if (!backgroundAudits.has(auditPool)) return;
              const started = performance.now(),
                usage = process.resourceUsage();
              let failure;
              try {
                await auditPool.start();
              } catch (error) {
                failure = error.message;
              } finally {
                try {
                  await auditPool.close();
                } catch (error) {
                  failure ??= error.message;
                }
                await auditPool
                  .releaseSourceReader?.()
                  .catch((error) => compilerWarning("quality audit lease: " + error.message));
                auditPool.releaseSourceReader = null;
                backgroundAudits.delete(auditPool);
                await collectOwnedSymbols(result);
                await atomicWrite(
                  path.join(stateDirectory, "quality-audit-status.json"),
                  JSON.stringify({
                    generation: result.generation,
                    wallMs: performance.now() - started,
                    metrics: auditPool.deferredMetrics,
                    failure: failure ?? null,
                    processResourceUsage: processUsageDelta(usage),
                    resourceScope:
                      "process delta; may overlap other work; maxRSS is lifetime KiB; excludes child processes",
                  }),
                ).catch((error) => compilerWarning("quality audit report: " + error.message));
              }
            });
          } else await auditPool.close();
        }
      },
    ]);
  }
}

async function buildProjectCore(options, diagnostic) {
  const workspaceConfig = projectConfig;
  return buildAudience(options, diagnostic, workspaceConfig);
}
async function buildAudience(options, diagnostic, workspaceConfig) {
  const contextCoverageBypass = options.preContextCompatibility
    ? "pre"
    : options.allowMissingContext === true;
  let deliveryLimit;
  if (options.candidateSymbolLock || contextCoverageBypass === true) deliveryLimit = "local";
  else if (options.commentReview === "preview" || options.semanticAdmission === "development")
    deliveryLimit = "pre";
  const previewScope =
    options.audience === "publish" && options.commentReview === "preview" && options.collections?.length
      ? new Set(options.collections)
      : null;
  const systems = workspaceConfig.site.portal.systems.flatMap((system) => {
    const config = collectionConfig(source, system.collection);
    if (options.audience === "publish" && !collectionPublishes(config, options)) return [];
    const names = collectionDocuments(path.join(source, system.collection)).filter((name) =>
      options.audience === "publish"
        ? documentMode(config, name) === "publish"
        : documentMode(config, name) !== "off",
    );
    return names.length
      ? [
          {
            ...system,
            entry: names.includes(system.entry) ? system.entry : names[0],
          },
        ]
      : [];
  });
  const projectConfig = {
    ...workspaceConfig,
    site: {
      ...workspaceConfig.site,
      portal: { ...workspaceConfig.site.portal, systems },
    },
  };
  const mapDelivery = resolveMapDelivery(options, projectConfig);
  const introConfig = projectConfig.site.portal.intro;
  const documentScope = documentBuildScope(options);
  if (documentScope)
    options = {
      ...options,
      documents: documentScope.documents,
      collections: documentScope.collections,
    };
  const resourceOwner = (await frozenCommandOrigin(root)) ?? root;
  const primaryOutput = path.join(resourceOwner, projectConfig.site.distRoot);
  validateCandidatePreviewBuild(options, { output: dist, primaryOutput });
  await assertDocumentBuildDirectory(documentScope, {
    output: dist,
    primaryOutput,
  });
  const signal = options.signal;
  signal?.throwIfAborted();
  if (options.verifyOnly && options.documentEdits !== undefined)
    throw Object.assign(Error("verification does not accept source edits"), {
      code: "DOC_EDIT_MODE",
    });
  if (options.outputMode && options.outputMode !== "site")
    throw Error("this build entry supports site mode only");
  const start = performance.now();
  const clockOrigin = {
    epochMs: performance.timeOrigin + start,
    monotonicNs: process.hrtime.bigint().toString(),
  };
  const timings = {};
  let currentPhase = task("输入与资源检查", {
    kind: "phase",
    action: "检查输入、来源与资源",
    capability: "aggregate",
    object: options.collections?.join(",") ?? "选定集合",
  });
  setObservationPhase(currentPhase);
  let renderedCount = 0;
  let highlighted = 0,
    reusedCode = 0;
  const observedRenderedResults = new WeakSet();
  const renderProgress = (result) => {
    // Ready collections report their closed pages before the final ordered
    // replay. Replaying those same results must not count them a second time.
    if (observedRenderedResults.has(result)) return;
    observedRenderedResults.add(result);
    highlighted += result.code?.highlighted ?? 0;
    reusedCode += result.code?.reused ?? 0;
    currentPhase.update({
      completed: ++renderedCount,
      highlighted,
      reusedCode,
    });
  };
  let preparationMeter;
  let detailLast = performance.now();
  const detail = (name) => {
    const now = performance.now();
    timings[name] = now - detailLast;
    detailLast = now;
    currentPhase.current(name, "完成构建检查点");
    if (
      preparationMeter &&
      ["setup.kit", "setup.client", "setup.styles", "setup.assets", "setup.jobs"].includes(name)
    )
      preparationMeter.add();
  };
  let lastPhase = start;
  const phase = (name) => {
    const now = performance.now();
    currentPhase.end();
    const labels = {
      capture: "准备渲染",
      setup: "渲染文档",
      render: "生成索引",
      index: "根入口与资源",
      root: "校验并提交",
      validateAndCommit: "完成",
    };
    if (name !== "validateAndCommit")
      currentPhase = task(labels[name] ?? name, {
        kind: "phase",
        action: labels[name] ?? name,
        object: options.collections?.join(",") ?? "选定集合",
        capability: "aggregate",
      });
    setObservationPhase(name === "validateAndCommit" ? undefined : currentPhase);
    preparationMeter =
      name === "capture" ? currentPhase.meter("preparation", { unit: "准备步骤", total: 5 }) : undefined;
    timings[name] = now - lastPhase;
    lastPhase = now;
    if (options.verbose) console.log(`[compiler:phase] ${name} ${(timings[name] / 1000).toFixed(3)}s`);
  };
  let plan = buildResourceBudget(
    resourcePlan(projectConfig.build.resources, options.profile),
    process.env.AIRI_COMPILER_BUILD_BUDGET,
  );
  const requestedPlan = plan;
  let passes = executionPasses(plan);
  if (
    projectConfig.build.resources?.detected &&
    keyOf(projectConfig.build.resources.detected) !== keyOf(plan.hardware)
  )
    compilerWarning(
      "[compiler] hardware/quota changed; run make build ACTION=configure PROFILE=auto; current quotas are applied now",
    );
  const previousBudget = process.env.AIRI_COMPILER_RESOURCES;
  // Fixture/migration outputs are independent of the real dist and must not
  // contend with its global lock. Keep the global lock for the production
  // output, which can still be written by the legacy builder during migration.
  diagnostic.stage = "lock";
  const producerLock =
    process.env.AIRI_COMPILER_LOCK_PATH ??
    (dist === path.join(root, projectConfig.site.distRoot)
      ? path.join(root, projectConfig.site.buildCacheDir, "build.lock")
      : path.join(stateDirectory, "build.lock"));
  const release = await acquireCommandInputLock(producerLock, { signal });
  let finishOutputObservation;
  const sourcePrefetches = new Map();
  const releaseReaderCodePool = readerCodePool.retain();
  let stage,
    navigationGraph,
    releaseNavigationRecovery,
    primaryFailure,
    buildTaskGraph,
    setupPreparation,
    captureWave,
    captureScheduler,
    admittedSyntax,
    earlyBodySession,
    nativePipeline,
    nativeBodyClosure,
    captureFinished = false,
    searchBuildPool,
    searchDocumentPreparation,
    releaseDisk,
    committedGeneration,
    publicationPipeline,
    publicationTransfer;
  let captureBudgetOpen = false,
    captureBudgetExpansion;
  diagnostic.stage = options.verifyOnly ? "verify" : "capture";
  try {
    const relativeSource = path.relative(root, source);
    const workflow = keyOf(
      "compiler-output/2",
      resourceOwner,
      relativeSource.startsWith("..") ? source : relativeSource,
      [...(options.collections ?? [])].sort(),
      [...(options.documents ?? [])].sort(),
      options.symbols ?? "configured",
      Boolean(options.candidateSymbolLock),
    );
    finishOutputObservation = await observeLockedOutput(resourceOwner, dist, producerLock, {
      workflow,
      cacheDirectory: path.join(
        resourceOwner,
        projectConfig.site.buildCacheDir,
        "compiler",
        digest(dist).slice(0, 16),
      ),
    });
    if (dist !== primaryOutput)
      await requestResourceMaintenance(resourceOwner).catch((error) =>
        compilerWarning("[resources] maintenance request deferred: " + error.message),
      );
    // Capturing a generation does not start renderers. Keep already resident
    // workers charged, but do not reserve a whole production wave for a no-op.
    let retiredBetweenBuilds = (await retainedWorkers?.reconfigure(requestedPlan)) ?? 0;
    const captureMinimum = Math.min(
      plan.memoryBytes,
      Math.max(
        2 ** 30,
        (retainedWorkers?.reservedBytes ?? 0) + 512 * 2 ** 20,
        process.memoryUsage().rss + 256 * 2 ** 20,
      ),
    );
    const captureRequested = Math.min(plan.memoryBytes, Math.max(2 * 2 ** 30, captureMinimum));
    const memoryCounters = {
      hostMemoryProductionBytes: 0,
      workersReclaimedWhileIdle: idleWorkerReclamation.workers,
      workerBytesReclaimedWhileIdle: idleWorkerReclamation.bytes,
      workerIdleReclaimEvents: idleWorkerReclamation.events,
      workerIdleAdmissionReclaims: idleWorkerReclamation.admission,
      workerIdlePhysicalPressureReclaims: idleWorkerReclamation.physicalPressure,
    };
    if (!retainedHostMemory)
      retainedHostMemory = await acquireHostMemory({
        requestedBytes: captureRequested,
        minimumBytes: captureMinimum,
        purpose: "compiler",
        scope: dist,
        waitForHeadroom: true,
        signal,
        reclaim: retainedWorkers
          ? async ({ resize, neededBytes, reason }) => {
              if (activeCompilerBuilds || compilerResourceTransition || retainedWorkers.leased) return false;
              const transition = (async () => {
                const beforeWorkers = retainedWorkers.slots.size,
                  beforeBytes = retainedWorkers.reservedBytes;
                if (Number.isSafeInteger(neededBytes) && neededBytes > 0)
                  await retainedWorkers.reclaim(neededBytes, {
                    memoryBytes: retainedHostMemory.bytes,
                    workers: requestedPlan.workers,
                  });
                else await retainedWorkers.clear();
                idleWorkerReclamation.events++;
                idleWorkerReclamation.workers += beforeWorkers - retainedWorkers.slots.size;
                idleWorkerReclamation.bytes += Math.max(0, beforeBytes - retainedWorkers.reservedBytes);
                if (reason === "admission") idleWorkerReclamation.admission++;
                if (reason === "physical-pressure") idleWorkerReclamation.physicalPressure++;
                retainedSearchCompression?.clear();
                retainedClientArtifacts = null;
                await resize(
                  Math.min(
                    retainedHostMemory.bytes,
                    Math.max(256 * 2 ** 20, retainedWorkers.residentFloorBytes),
                  ),
                );
                return true;
              })();
              compilerResourceTransition = transition;
              try {
                return await transition;
              } finally {
                if (compilerResourceTransition === transition) compilerResourceTransition = null;
              }
            }
          : undefined,
      });
    else
      await retainedHostMemory.resize(captureRequested, {
        minimum: captureMinimum,
        signal,
      });
    memoryCounters.hostMemoryCaptureBytes = retainedHostMemory.bytes;
    plan = capResourcePlan(plan, retainedHostMemory.bytes);
    const setPhaseBudget = () => {
      const reserved = retainedWorkers?.reservedBytes ?? 0;
      process.env.AIRI_COMPILER_RESOURCES = JSON.stringify({
        ...plan,
        memoryBytes: plan.memoryBytes - reserved,
        retainedCompilerBytes: reserved,
      });
    };
    let expandingMemory;
    let sourceVerification;
    const productionBudget = async (
      required,
      wanted = requestedPlan.memoryBytes,
      { refresh = false, optional = false } = {},
    ) => {
      while (expandingMemory) await expandingMemory;
      if (!refresh && memoryCounters.hostMemoryProductionBytes && retainedHostMemory.bytes >= required)
        return;
      expandingMemory = (async () => {
        const started = performance.now();
        const previousMemoryBytes = retainedHostMemory.bytes;
        if (optional)
          memoryCounters.hostMemoryCaptureExpansionAttempts =
            (memoryCounters.hostMemoryCaptureExpansionAttempts ?? 0) + 1;
        await retainedHostMemory.resize(Math.max(retainedHostMemory.bytes, wanted), {
          minimum: optional
            ? retainedHostMemory.bytes
            : Math.min(requestedPlan.memoryBytes, Math.max(captureMinimum, required)),
          signal,
        });
        if (optional && retainedHostMemory.bytes > previousMemoryBytes) {
          memoryCounters.hostMemoryCaptureExpansionGrowths =
            (memoryCounters.hostMemoryCaptureExpansionGrowths ?? 0) + 1;
          memoryCounters.hostMemoryCaptureExpansionBytes =
            (memoryCounters.hostMemoryCaptureExpansionBytes ?? 0) +
            retainedHostMemory.bytes -
            previousMemoryBytes;
        }
        plan = capResourcePlan(requestedPlan, retainedHostMemory.bytes);
        passes = executionPasses(plan);
        // Monotonic capture growth leaves the already charged idle cache alone.
        if (!optional) retiredBetweenBuilds += (await retainedWorkers?.reconfigure(plan)) ?? 0;
        if (sourceVerification) {
          sourceVerification.plan = plan;
          sourceVerification.budget.workers = plan.workers;
          sourceVerification.budget.memoryBytes = plan.memoryBytes - (retainedWorkers?.reservedBytes ?? 0);
          sourceVerification.budget.pump();
        }
        retainedSearchCompression?.configure(Math.min(128 * 2 ** 20, Math.floor(plan.memoryBytes / 64)));
        setPhaseBudget();
        memoryCounters.hostMemoryProductionBytes = retainedHostMemory.bytes;
        timings["setup.hostMemoryAdmission"] = performance.now() - started;
      })();
      try {
        await expandingMemory;
      } finally {
        expandingMemory = null;
      }
    };
    // Real author/proof activity can revisit headroom after another owner
    // finishes. Coalesce requests, with no timer and no idle-loop retry.
    let captureBudgetAfter = Infinity;
    const refreshCaptureBudget = () => {
      if (!captureBudgetOpen) return;
      signal?.throwIfAborted();
      if (captureBudgetExpansion) return captureBudgetExpansion;
      if (retainedHostMemory.bytes >= requestedPlan.memoryBytes || performance.now() < captureBudgetAfter)
        return;
      captureBudgetAfter = performance.now() + 5000;
      const work = productionBudget(captureMinimum, requestedPlan.memoryBytes, {
        refresh: true,
        optional: true,
      }).finally(() => {
        if (captureBudgetExpansion === work) captureBudgetExpansion = null;
        captureBudgetAfter = performance.now() + 5000;
      });
      captureBudgetExpansion = work;
      return work;
    };
    setPhaseBudget();
    await mkdir(cache, { recursive: true });
    // 一拿到输出根就记一笔使用：收口那一笔在构建中途崩溃或被打断时不会发生，
    // 而这样的构建同样读过这份缓存，不该让它在 GC 眼里显得闲置。
    await touchCacheUse(root, {
      buildCacheDir: projectConfig.site.buildCacheDir,
      activeDir: path.basename(cache),
    }).catch((error) => compilerWarning(`[compiler] cache-gc 使用标记写入失败：${error.message}`));
    const store = new ContentStore(cache);
    await prepareRendererStore({
      stateFile,
      sharedRoot: cache,
      outputRoot: dist,
      signal,
    });
    const receiptStartedAt = performance.now();
    const previous = await readRecoverableReceipt(stateFile, dist, {
      resident: Boolean(retainedWorkers),
    });
    if (previous?.navigationDelivery && !options.force && options.verify !== "full") {
      const recovery = await import("./navigation/recovery/navigation-recovery.mjs");
      const recoveryInputs = {
        cache: symbolCache,
        store,
        delivery: previous.navigationDelivery,
        outputRoot: dist,
      };
      const reference = await recovery.createNavigationRecoveryReference(recoveryInputs);
      releaseNavigationRecovery = await recovery.installNavigationRecovery({
        ...recoveryInputs,
        reference,
      });
    }
    if (previous && options.verify === "full") {
      await mirrorOutputReceipt({
        root: dist,
        file: stateFile,
        current: allOutputs(previous),
        queueFile: gcStateFile,
        full: true,
      });
      await readReceipt(outputReceiptPath(dist));
    }
    assertDocumentBuildOutput(documentScope, {
      output: dist,
      primaryOutput,
      previous,
      verifyOnly: options.verifyOnly,
    });
    timings["capture.receiptRead"] = performance.now() - receiptStartedAt;
    const verifyCommitted = async (outputs) => {
      const startedAt = performance.now();
      try {
        return options.verify === "full" || options.verifyOnly
          ? await outputsValid(dist, outputs, previous?.stats, true)
          : true;
      } finally {
        timings["capture.outputValidation"] =
          (timings["capture.outputValidation"] ?? 0) + performance.now() - startedAt;
      }
    };
    signal?.throwIfAborted();
    const previousStatsRevision = statsRevision(previous?.stats);
    const frozen = await readFrozenInputs(root, previous?.inputs, process.env, {
      from: previous?.commandInputs?.snapshot,
    });
    const snapshot = new InputSnapshot(frozen.records, {
      full: options.force || options.verify === "full",
      dependencyGraph: previous?.dependencyGraph,
      ioConcurrency: plan.io,
    });
    snapshot.frozenInventory = frozen.inventory;
    snapshot.acceptedInputDelta = frozen.delta;
    if (options.verifyOnly) {
      if (!previous) throw Error("no compiler manifest; run a full compiler build first");
      assertCommittedCommentPolicy(previous);
      const verifiedOutputs = allOutputs(previous),
        verificationStarted = performance.now();
      if (options.verify === "full") await verifyOutputs(dist, verifiedOutputs, previous.stats);
      else if (!(await outputsValid(dist, verifiedOutputs, previous.stats)))
        throw Error("committed output differs from its receipt; run make build to repair it");
      signal?.throwIfAborted();
      const report = verifiedArtifactReport(previous, verifiedOutputs, {
        mode: options.verify,
        elapsedMs: performance.now() - verificationStarted,
      });
      console.log(`[compiler] verified ${report.outputCount} output identities (${options.verify})`);
      return report;
    }
    const discovered = discoverSourceCollections(source, {
      explicit: options.collections ?? [],
      inventory: snapshot.frozenInventory,
    });
    const known = discovered.filter((id) => {
      if (options.audience !== "publish") return true;
      const config = collectionConfig(source, id);
      return (
        collectionPublishes(config, options) &&
        collectionDocuments(path.join(source, id), { inventory: snapshot.frozenInventory }).some(
          (name) => documentMode(config, name) === "publish",
        )
      );
    });
    const migration =
      Boolean(
        previous &&
        (previous.audience !== (options.audience ?? "local") ||
          previous.abi !== ABI ||
          previous.root?.searchProtocol !== SEARCH_PROTOCOL ||
          (previous.navigationDelivery?.version === 2 &&
            previous.navigationDelivery.implementation !== navigationRecordImplementation()) ||
          previous.gatePolicy !== GATE_POLICY),
      ) || Boolean(!previous && options.collections?.length && (await filesUnder(dist)).length);
    if (migration)
      compilerWarning("[compiler] stale derived format: automatically expanding to a complete rebuild");
    if (migration && documentScope)
      throw Error("document artifact requires a clean, compatible isolated output directory");
    // Retire the removed root executable through the ordinary output diff.
    // A complete site scope is needed, but its unrelated reusable indexes and
    // document producers do not need the force rebuild used for ABI migration.
    const retiredRootProducer = Boolean(previous?.root?.cliKey || previous?.root?.producerOutputs?.cli);
    const partial = Boolean(options.collections?.length) && !migration && !retiredRootProducer;
    // A scoped build retains the old portal intro and its compilation policy.
    const retainedRootLimit =
      partial && previous?.root?.introInput ? previous.publication?.deliveryLimit : undefined;
    const publicationLimit = retainedRootLimit === "local" ? "local" : (deliveryLimit ?? retainedRootLimit);
    // Only a scoped build can leave other collections' inputs unobserved.
    // A complete capture retires old paths, including relocated host tools.
    let carriedInputs = partial ? previous?.inputs : undefined;
    const selected = partial
      ? [
          ...new Set([
            ...options.collections,
            ...Object.keys(previous?.collections ?? {}).filter(
              (id) => options.audience === "publish" && !known.includes(id),
            ),
          ]),
        ]
      : [...new Set([...known, ...Object.keys(previous?.collections ?? {})])];
    const beginPublication = (publication) =>
      createPublicationPipeline({
        root: resourceOwner,
        outputRoot: dist,
        artifactRoot: cache,
        stateFile,
        publication,
        collections: selected,
        workers: plan.workers,
        signal,
        overlapReady: true,
        /* 门户与版本清单同属根产物：局部发布也要带上门户，否则 iframe 里的门户
           停在上一次全量发布的版本号，而 version.json 已经是新的。 */
        portal: true,
        all: !partial,
        commandInputs: {
          origin: resourceOwner,
          output: dist,
          snapshot: process.env.AIRI_COMMAND_INPUT_SNAPSHOT,
          manifest: process.env.AIRI_COMMAND_INPUT_MANIFEST,
        },
      });
    const selectedNames = new Map();
    let hasPreEntry = false;
    for (const id of selected.filter((name) => known.includes(name))) {
      const config = collectionConfig(source, id);
      const names = selectedDocumentNames(
        documentScope,
        id,
        catalogDocuments(path.join(source, id), config, {
          inventory: snapshot.frozenInventory,
          audience: options.audience,
          explicit: (options.documents ?? [])
            .filter((name) => path.posix.dirname(name) === id)
            .map((name) => path.posix.basename(name)),
        }).map(({ name }) => name),
      );
      selectedNames.set(id, names);
      const hasPreCollection = collectionPublishes(config, { commentReview: "preview" });
      for (const name of names) {
        const hasEntry = hasPreCollection && documentMode(config, name) === "publish";
        hasPreEntry ||= hasEntry;
        if (!config.documentSettings?.[name]?.preSourceRevisions) continue;
        if (!hasEntry) throw Error(`${id}/${name} 使用了显式源码版本，但没有 PRE 发布入口`);
        if (options.commentReview !== "preview")
          throw Error(`${id}/${name} 使用了显式源码版本，须使用 PRE=1 构建或发布`);
      }
    }
    if (deliveryLimit === "pre" && !hasPreEntry)
      throw Error("本次构建使用了 PRE 编译选项，但所选范围没有 PRE 发布入口");
    for (const id of selected)
      if (!known.includes(id) && !previous?.collections?.[id])
        throw Error(`unknown collection: ${id}; available: ${known.join(", ")}`);
    const previousPortalEntries = new Map();
    if (previewScope && !documentScope) {
      // A scoped PRE build adds to the committed portal. Read the actual
      // projection because older receipts could record a different scope.
      const digest = !migration && previous?.root?.outputs?.[projectConfig.site.portal.output];
      if (digest) {
        const page = (await store.get(digest)).toString("utf8");
        const manifest = /<script id="portal-manifest" type="application\/json">([^<]+)<\/script>/u.exec(
          page,
        );
        if (manifest) {
          for (const { collection, entryId } of JSON.parse(manifest[1]).systems)
            previousPortalEntries.set(collection, entryId);
        }
      }
      projectConfig.site.portal.systems = systems.flatMap((system) => {
        const id = system.collection;
        if (previewScope.has(id)) return [system];
        const entry = previousPortalEntries.get(id);
        return known.includes(id) && entry && previous?.collections?.[id]?.docs[entry]
          ? [{ ...system, entry: entry + ".md" }]
          : [];
      });
    }
    if (migration) options = { ...options, force: true };
    // A persistent compiler may reuse a previously verified committed output
    // generation. Establish trust once per process/generation; a different
    // process's commit, restart, or failed initial verification falls back to
    // the ordinary per-output checks. Full publication audit never uses it.
    // Outputs this establishment just checked need not be checked again below.
    let verifiedNow = false;
    if (retainedWorkers && previous && trustedOutputGeneration !== previous.generation) {
      trustedOutputGeneration = null;
      if (!options.force && options.verify !== "full" && (await verifyCommitted(allOutputs(previous)))) {
        trustedOutputGeneration = previous.generation;
        verifiedNow = true;
      }
    }
    const inputStartedAt = performance.now();
    const clientTargets = [
      "appJS",
      ...Object.keys(readerCompanions),
      "diagramJS",
      // 门户输出键含版本号；每次构建都要算出它，局部构建才会随版本重渲门户。
      ...PORTAL_CLIENT_TARGETS,
    ];
    const authoredAuditInputs = options.commentReview === "preview" && !frozen.inventory ? new Map() : null;
    const sectionContextExclusions = discovered
      .filter((id) => !sectionContextRequired(collectionConfig(source, id)))
      .sort();
    const keys = await toolchainKeys(
      snapshot,
      clientTargets,
      options.allowMissingContext,
      authoredAuditInputs,
      sectionContextExclusions,
    );
    const rootDeliveryKeys = {
      ...keys,
      intro: keyOf(keys.intro, mapDelivery),
      // The toolchain has the workspace configuration. A scoped PRE build
      // can change which systems belong to the portal at the same release.
      portal: keyOf(keys.portal, projectConfig.site.portal.systems),
    };
    timings["capture.toolchain"] = performance.now() - inputStartedAt;
    let rendererPreparation;
    const prepareRenderer = () =>
      (rendererPreparation ??= (async () => {
        const began = performance.now();
        if (!process.env.AIRI_COMMAND_INPUT_SNAPSHOT) await patchVfileLocation();
        const { kit, pageBindings } = await kitFor(cache, keys.renderer, site, root);
        // Hash the actual bundle: extensionless TSX and equal client-only edits
        // keep the same page identity as the ordinary serial setup.
        const kitHash = digest(await readFile(kit));
        const pageKey = keyOf(keys.page, kitHash);
        const plainPageKey = keyOf(keys.withoutSymbols.page, kitHash);
        const renderer = await import(pathToFileURL(kit));
        timings["setup.rendererWork"] = performance.now() - began;
        return { kit, pageKey, plainPageKey, pageBindings, ...renderer };
      })());
    let captureIds = [...selectedNames.keys()];
    if (
      (options.audience === "publish" || (previous?.audience === "local" && !options.documentEdits)) &&
      (partial ? selected.every((id) => known.includes(id)) : options.all) &&
      !documentScope &&
      !retiredRootProducer &&
      !options.force &&
      options.verify !== "full" &&
      !options.retryIndex &&
      !options.repairMissingIndexes &&
      !options.explain &&
      !options.developmentDemand &&
      previous?.publication?.deliveryLimit === publicationLimit &&
      (!deliveryLimit ||
        selected.every((id) => previous?.publication?.collections[id]?.deliveryLimit === deliveryLimit)) &&
      (!options.allowMissingContext || options.preContextCompatibility) &&
      mapDelivery === "live"
    ) {
      const { browserPublicationPlan, prepareBrowserPublication, browserPublicationBaseUnavailable } =
        await import("./publication/browser-publication.mjs");
      const browserPlan = await browserPublicationPlan({
        local: options.audience !== "publish",
        previous,
        frozen,
        snapshot,
        standardLayout:
          source === path.join(root, "docs") &&
          projectConfig.site.srcRoot === "docs" &&
          projectConfig.site.assets.dir === "assets" &&
          symbolRoot === root &&
          !options.candidateSymbolLock,
        root: resourceOwner,
        output: dist,
        collections: partial ? selected : known,
        partial,
        config: projectConfig,
        keys,
        env: process.env,
        preContextCompatibility: options.preContextCompatibility,
      });
      if (browserPlan?.documentOwners) {
        // Keep the complete selection and root transaction. Only the
        // collections consuming these Markdown edits need a new capture.
        captureIds = captureIds.filter((id) => browserPlan.documentOwners.has(id));
        carriedInputs = previous.inputs;
      } else if (browserPlan) {
        currentPhase.current("浏览器资源", "复用已提交正文、源码和搜索索引");
        releaseDisk ??= await reserveDisk(path.join(root, projectConfig.site.buildCacheDir), {
          ...projectConfig.site.disk,
          root,
        });
        const refreshed = await prepareBrowserPublication({
          plan: browserPlan,
          site,
          prepareRenderer,
          store,
          symbolCache,
          snapshot,
          previous,
          config: projectConfig,
          keys,
          signal,
        }).catch((error) => {
          if (!browserPublicationBaseUnavailable(error)) throw error;
          compilerWarning("[compiler] " + error.message + "，继续常规构建");
          return null;
        });
        if (refreshed) {
          const { collections, publication, portalOutputs, readerStyles, metadata, rebound } = refreshed;
          const commandInputs = {
            origin: resourceOwner,
            output: dist,
            snapshot: process.env.AIRI_COMMAND_INPUT_SNAPSHOT,
            manifest: process.env.AIRI_COMMAND_INPUT_MANIFEST,
          };
          metadata[".input-retention.json"] = await store.put(canonical(commandInputs));
          const producerOutputs = { ...previous.root.producerOutputs, portal: portalOutputs };
          if (readerStyles)
            producerOutputs.readerStyles = retainReaderStyles(
              producerOutputs.readerStyles,
              readerStyles,
              collections,
            );
          const producerInputs = rootDeliveryInputs(rootDeliveryKeys);
          const rootOutputs = rootResourceClosure(producerOutputs, collections, previous.root.outputs, {
            ...metadata,
            ...previous.root.pageTombstones,
          });
          const next = publicationReceiptIdentities(
            {
              ...previous,
              collections,
              publication,
              commandInputs,
              inputs: { ...previous.inputs, ...snapshot.records },
              dependencyGraph: snapshot.dependencies.state,
              root: {
                ...previous.root,
                input: keyOf("root-delivery/1", producerInputs),
                outputs: rootOutputs,
                producerOutputs,
                producerInputs,
                toolchainKey: keys.all,
                portalToolchainKey: keys.portal,
                portalKey: null,
              },
            },
            previous,
          );
          const before = allOutputs(previous),
            after = allOutputs(next);
          const delta = diffOutputManifests(before, after);
          next.generation = keyOf(
            ABI,
            Object.fromEntries(
              Object.entries(collections).map(([id, owner]) => [
                id,
                [owner.input, outputsKey(owner.outputs)],
              ]),
            ),
            next.root.input,
            outputsKey(rootOutputs),
          );
          next.outputCount = outputCount(after);
          await releaseDisk.check();
          await pinTransactionCommandInputs({
            root: commandInputs.origin,
            directory: path.dirname(path.dirname(commandInputs.manifest)),
            receipt: { ...commandInputs, generation: next.generation },
          });
          await commitOutputs({
            outputReceipt: true,
            publicationPlan: { workers: plan.workers, memoryBytes: plan.memoryBytes },
            root: dist,
            stateFile,
            store,
            previous,
            previousOutputs: before,
            next,
            updates: delta.set,
            deletions: delta.removed.filter((file) => !deferOutputRetirement(file)),
            liveOutputs: after,
            retiredOutputs: delta.removed,
            signal,
            resident: Boolean(retainedWorkers),
          });
          committedGeneration = next.generation;
          options.onCommitted?.();
          publicationPipeline = await beginPublication(publication);
          publicationTransfer = await publicationPipeline?.closed({ generation: next.generation });
          const outputGc = await gcCommittedOutputs(next, previous, {
            before,
            after,
            retired: delta.removed,
            producerLock,
            workspace: resourceOwner,
          }).catch(async (error) => {
            await deferMaintenance(cache, "output-cleanup", error, { generation: next.generation });
            return null;
          });
          console.log(
            `[compiler] browser-only ${(performance.now() - start).toFixed(0)}ms; rendered=0; rebound=${rebound}; sourceIndexesVerified=0`,
          );
          return {
            generation: next.generation,
            committed: true,
            publicationTransfer,
            collections: selected,
            outputs: after,
            gates: publication.gates,
            diagnostics: [],
            artifactRoot: cache,
            sourceRoot: source,
            maintenancePending: Boolean(outputGc?.eligible),
            counters: { rendered: 0, browserPagesRebound: rebound, sourceIndexesVerified: 0 },
            timings: { ...timings, total: performance.now() - start },
          };
        }
      }
    }
    // Complete cheap format admission for every selected collection before
    // any expensive source verification or renderer setup can start.
    currentPhase.current("章节标题", "读取并核验标题与 Context 覆盖");
    const titlesStarted = performance.now();
    const titleMemory =
      plan.memoryBytes - Math.max(process.memoryUsage().rss, retainedWorkers?.reservedBytes ?? 0);
    // A resident pool uses its own syntax generations on incremental work.
    // Before the dirty body count is known, only prepare a resident handoff
    // for a fresh output with a graph-capable production plan.
    const handoffBytes =
      (!retainedWorkers || (!previous && passes.taskGraph)) &&
      !options.force &&
      !options.verifyOnly &&
      options.documentEdits === undefined &&
      plan.workers > 1 &&
      titleMemory > 256 * 2 ** 20
        ? Math.min(320 * 2 ** 20, Math.floor(titleMemory / 8))
        : 0;
    if (handoffBytes) admittedSyntax = new AdmittedDocumentSyntax(handoffBytes, keys.syntax);
    const titleBudget =
      titleMemory > 0
        ? new WorkBudget({ workers: plan.workers, memoryBytes: titleMemory - handoffBytes })
        : null;
    const paragraphBaseline =
      snapshot.frozenInventory && previous?.commandInputs && !options.force && options.verify !== "full"
        ? { root, cacheRoot: cache, commandInputs: previous.commandInputs, syntaxKey: keys.syntax }
        : undefined;
    const titleAdmission =
      keys.titleAdmission && !options.force && options.verify !== "full"
        ? { session: new CompilerSession(cache), algorithm: keys.titleAdmission }
        : undefined;
    const titleInputs = new Map(
      await mapPool(captureIds, Math.min(ioConcurrency(), 4), async (id) => [
        id,
        await inDiagnosticContext({ stage: "capture", collection: id }, () =>
          captureDocumentTitles(path.join(source, id), selectedNames.get(id), {
            snapshot,
            algorithm: keys.titles,
            previous: previous?.collections?.[id],
            pipeline: collectionConfig(source, id).pipeline,
            allowMissingContext: options.allowMissingContext,
            requireSectionContext: !sectionContextExclusions.includes(id),
            budget: titleBudget,
            admittedSyntax,
            titleAdmission,
            paragraphBaseline,
            logicalDirectory: path.posix.join("/__docs__", projectConfig.site.srcRoot, id),
            signal,
          }),
        ),
      ]),
    );
    const paragraphTitlesReused = [...titleInputs.values()]
      .flat()
      .filter((input) => input.paragraphTitleReused).length;
    const sharedTitleAdmissionsReused = [...titleInputs.values()]
      .flat()
      .filter((input) => input.sharedTitleAdmissionReused).length;
    const checkIntroContext = async () => {
      const sourcePath = path.join(source, introConfig.source);
      assertDocumentContextCoverage(await snapshot.text(sourcePath), {
        sourcePath,
        allowMissingContext: options.allowMissingContext,
      });
    };
    if (!partial && introConfig) await checkIntroContext();
    if (
      options.all &&
      options.audience === "publish" &&
      !options.allowMissingContext &&
      discovered.every((id) => known.includes(id) || !collectionConfig(source, id).previewPublish)
    )
      taskDiagnostic(CONTEXT_COMPATIBILITY_RETIREMENT_NOTICE, { level: "warning" });
    timings["capture.titles"] = performance.now() - titlesStarted;
    const editStarted = performance.now();
    const documentEdits = await captureDocumentEdits(options.documentEdits, {
      documents: titleInputs,
      previous,
      snapshot,
    });
    timings["capture.documentEdits"] = performance.now() - editStarted;
    const sourceProofWorkerClosure = await semanticSnapshotClosure(root, snapshot, [
      path.join(site, "compiler/source-document-worker.mjs"),
      path.join(site, "compiler/frozen-package-imports.mjs"),
      path.join(site, "compiler/frozen-package-resolver.mjs"),
    ]);
    const sourceAuditInputs = authoredAuditInputs && new Map();
    const sourceProofPackages = await phasePackageKey(
      root,
      snapshot,
      sourceProofWorkerClosure,
      await snapshot.hash(path.join(site, "package-lock.json")),
      {
        installedFiles: (directory) =>
          snapshot.frozenInventory ? snapshot.frozenInventory.under(directory) : filesUnder(directory),
        installedInputs: sourceAuditInputs,
      },
    );
    const auditRuntimeStarted = performance.now();
    const auditAdmission = previewAuditAdmission({
      origin: resourceOwner,
      scope: dist,
      liveRuntime: authoredAuditInputs
        ? await observeLiveAuditRuntime(root, snapshot, filesUnder, [authoredAuditInputs, sourceAuditInputs])
        : undefined,
    });
    if (authoredAuditInputs) timings["capture.auditRuntime"] = performance.now() - auditRuntimeStarted;
    const previewAudit = options.commentReview === "preview" ? auditAdmission : null;
    // PRE may defer authored-comment checks, but collection publication must
    // have exact source proof before it can admit symbol navigation.
    const deferSourceProofs = Boolean(previewAudit) && options.audience !== "publish";
    auditAdmission.deferred.inflight = inflightAudits;
    if (!auditAdmission.frozen) auditAdmission.deferred.retain = createLiveSourceAuditRetainer({ root });
    // Source verification is production work too. Leaving it inside the 2 GiB
    // capture envelope serialized the entire corpus to four 512 MiB tasks,
    // even when the configured CPU and physical-memory envelope was available.
    await productionBudget(captureMinimum);
    captureBudgetOpen = !deferSourceProofs;
    captureBudgetAfter = performance.now() + 5000;
    sourceVerification = new SourceVerificationPool(plan, {
      admittedSyntax: auditAdmission.frozen ? admittedSyntax : undefined,
      onActivity: refreshCaptureBudget,
      deferred: auditAdmission.deferred,
      foregroundAuthor: !auditAdmission.frozen && options.commentReview !== "preview",
      authorHostMemoryOwned: true,
      signal,
      admit: async (bytes) => {
        await productionBudget(bytes + (retainedWorkers?.reservedBytes ?? 0));
      },
      proofCache: {
        directory: path.join(symbolCache, "source-verification-proofs"),
        metadataStore: store,
        authoredReuse: previous?.commandInputs
          ? {
              commandInputs: previous.commandInputs,
              cacheRoot: cache,
              syntaxKey: keys.syntax,
            }
          : undefined,
        previous: Object.fromEntries(
          [...titleInputs].flatMap(([collection, documents]) =>
            documents.flatMap(({ id, sourcePath }) => {
              const before = previous?.collections?.[collection]?.docs?.[id];
              const quality = before?.quality;
              const sourceKey = quality?.sourceVerification?.proofKey;
              return sourceKey || quality?.authorKey
                ? [
                    [
                      path.relative(root, sourcePath).split(path.sep).join("/"),
                      {
                        sourceKey,
                        inputDigest: quality.inputDigest,
                        ...(before.sourceHash === quality.inputDigest
                          ? {
                              authorKey: quality.authorKey,
                              syntaxDocument: path.posix.join(
                                "/__docs__",
                                projectConfig.site.srcRoot,
                                path.relative(source, sourcePath).split(path.sep).join("/"),
                              ),
                            }
                          : {}),
                      },
                    ],
                  ]
                : [];
            }),
          ),
        ),
        metadataProjectionKey: closureKey(
          root,
          await semanticSnapshotClosure(root, snapshot, [
            path.join(site, "compiler/source/metadata/source-metadata-projection.mjs"),
          ]),
          "source-metadata-projection/1",
          process.version,
        ),
        ...sourceProofKeys({
          root,
          workerClosure: sourceProofWorkerClosure,
          runtime: process.version,
          dependencyIdentity: sourceProofPackages,
        }),
        force: options.force || options.verify === "full",
      },
    });
    options.onAuditPool?.(sourceVerification);
    const indexReads = new Map();
    // Scope caches to one observation phase, never across builds or commit
    // revalidation. Lazy creation preserves documents without source bindings.
    const sourcePhase = () =>
      sourceVerification.phase(
        () => snapshot.text(path.join(symbolRoot, sourceReviewLockPath())),
        plan.memoryBytes - (retainedWorkers?.reservedBytes ?? 0),
        {
          preview: deferSourceProofs,
          ...(!deferSourceProofs ? { navigationOwner: snapshot } : {}),
        },
      );
    // Ordinary source proofs share this phase and budget with author checks.
    const preparedSources = deferSourceProofs ? null : sourcePhase();
    const sourceReaders = new Map();
    if (preparedSources)
      for (const [id, documentInputs] of titleInputs) {
        const results = new Map();
        let read;
        sourceReaders.set(id, (document) => {
          // Author admission returns a new object for the same captured bytes.
          const identity = JSON.stringify([document.sourcePath, document.input.hash]);
          if (!results.has(identity)) {
            const work = Promise.resolve().then(() =>
              inDiagnosticContext({ stage: "capture", collection: id }, () => {
                read ??= collectionSourceReader(id, {
                  keys,
                  snapshot,
                  verifySources: preparedSources,
                  documentInputs,
                });
                return read(document);
              }),
            );
            // A proof can fail before the author batch finishes. Keep its failure
            // for the ordinary consumer, without a detached rejection meanwhile.
            work.catch(() => {});
            results.set(identity, work);
            sourcePrefetches.set(id + "\0" + identity, work);
          }
          return results.get(identity);
        });
      }
    // A changed immutable document with a current sidecar already needs a
    // source proof independently of author admission. Overlap those two jobs,
    // using the same phase, pool and failure/drain path as the ordinary reader.
    // Cold/new documents and sidecar absence keep the post-author boundary.
    if (preparedSources && snapshot.frozenInventory)
      for (const [id, documents] of titleInputs) {
        for (const document of documents) {
          const before = previous?.collections?.[id]?.docs?.[document.id];
          if (!before?.sourceHash || before.sourceHash === document.input.hash) continue;
          const metadata = sourceMetadataPath(document.sourcePath);
          if (
            !snapshot.frozenInventory.byDirectory
              .get(path.dirname(metadata))
              ?.includes(path.basename(metadata))
          )
            continue;
          sourceReaders.get(id)(document);
        }
      }
    // Pure authored checks must finish across ALL collections before a cold
    // language server can spend minutes collecting semantics for bad input.
    currentPhase.current("作者代码", "检查摘抄与代码门禁");
    const authoredStarted = performance.now();
    const authoredCollections = [...titleInputs].map(([id, documents]) => [
      id,
      documents.map((document) => ({ ...document, checks: collectionConfig(source, id).checks })),
    ]);
    const authoredInputs = authoredCollections.flatMap(([, documents]) => documents);
    const authoredOwners = new Map(
      authoredCollections.flatMap(([id, documents]) =>
        documents.map((document) => [document.sourcePath, id]),
      ),
    );
    let introAudit;
    if (!partial && introConfig) {
      const sourcePath = path.join(source, introConfig.source);
      const input = await snapshot.capture(sourcePath);
      authoredInputs.push({
        id: "intro",
        sourcePath,
        input: { hash: input.hash, size: input.size },
      });
    }
    const authored = await captureAuthoredCodeAdmission(authoredInputs, {
      snapshot,
      algorithm: keys.authoredCode,
      preview: options.commentReview === "preview",
      force: options.force || options.verify === "full",
      concurrency: Math.min(plan.workers, sourceVerification.deferred.maxPending ?? 128),
      maxRetainedBytes: sourceVerification.deferred.maxBytes ?? 64 * 2 ** 20,
      memoryBytes: sourceVerification.budget.memoryBytes,
      refreshBudget: refreshCaptureBudget,
      currentBudget: () => ({
        concurrency: Math.min(
          sourceVerification.budget.workers,
          sourceVerification.deferred.maxPending ?? 128,
        ),
        memoryBytes: sourceVerification.budget.memoryBytes,
      }),
      signal,
      settle: previewAudit ? undefined : () => sourceVerification.drain(),
      onAdmitted: (document) => sourceReaders.get(authoredOwners.get(document.sourcePath))?.(document),
      resolveAudit: (input, settings) =>
        inDiagnosticContext(
          {
            stage: "capture",
            ...(authoredOwners.has(input.document) ? { collection: authoredOwners.get(input.document) } : {}),
          },
          () => sourceVerification.authored({ ...input, root }, settings),
        ),
    });
    let authoredOffset = 0;
    for (const [id, documents] of authoredCollections) {
      titleInputs.set(id, authored.slice(authoredOffset, authoredOffset + documents.length));
      authoredOffset += documents.length;
    }
    if (!partial && introConfig) introAudit = authored[authoredOffset].authoredAudit;
    timings["capture.authoredCode"] = performance.now() - authoredStarted;
    if (options.audience === "publish") {
      // Cross-collection publication must pass its existing source admission
      // before any collection can start an expensive native index repair.
      await mapPool([...titleInputs], Math.min(ioConcurrency(), 4), async ([id, documents]) => {
        const config = collectionConfig(source, id);
        const read = sourceReaders.get(id);
        await mapPool(documents, ioConcurrency(documents.length), async (document) => {
          const sources = await read(document);
          assertCollectionSourceAdmission(
            [
              {
                sourcePath: document.sourcePath,
                sourceDiagnostics: sources?.diagnostics,
                sourceExcerptAudit: sources?.excerptAudit,
              },
            ],
            config,
            options.audience,
          );
          documentQualityForTask({
            checks: config.checks,
            hash: document.input.hash,
            sourcePath: document.sourcePath,
            qualityAlgorithm: document.qualityAlgorithm,
            authoredAudit: document.authoredAudit,
            sourceExcerptAudit: sources?.excerptAudit,
            commentReview: options.commentReview,
          });
        });
      });
    }
    currentPhase.current("图片与静态资源", "枚举并核验资源摘要");
    const imagesStarted = performance.now();
    // Reused subtrees in an issued snapshot may be directory symlinks.
    // Enumerate their declared files without following arbitrary live links.
    const collectImages = () => {
      const images = (directory) =>
        localImageAssetFiles(directory, { capturedFiles: snapshot.frozenInventory?.under(directory) });
      const assets = path.join(root, projectConfig.site.assets.dir);
      return [...new Set([...images(source), ...images(assets)])].sort();
    };
    const imageFiles = collectImages();
    const imageHashes = [];
    for (const file of imageFiles) imageHashes.push([file, await snapshot.hash(file)]);
    const imageKey = imageInventoryKey(root, imageHashes);
    snapshot.counters.imageInventoryFromCapture = snapshot.frozenInventory ? 1 : 0;
    snapshot.counters.imageInventoryFiles = imageFiles.length;
    timings["capture.images"] = performance.now() - imagesStarted;
    let sharedAssemblySession;
    const getAssemblySession = () =>
      (sharedAssemblySession ??= new CompilerSession(cache, {
        force: options.force,
      }));
    const prepareSharedSetup = (portalNeedsRender) =>
      (setupPreparation ??= (async () => {
        const began = performance.now();
        const client = async () => {
          const clientCounters = { built: [], reused: [], memoryHits: 0 };
          const clientTargetsNeeded = [
            "appJS",
            ...Object.keys(readerCompanions),
            "diagramJS",
            ...(portalNeedsRender ? PORTAL_CLIENT_TARGETS : []),
          ];
          // A retained host already owns the immutable client bytes it just checked.
          // Key by both semantic inputs and the configured artifact location; a new
          // toolchain, force request, or host shutdown cannot reuse stale bytes.
          const clientMemoryKey = keyOf(
            "client-artifacts/retained-v1",
            keys.clientRuntime,
            process.env[projectConfig.build.env.clientArtifactDir] ?? null,
          );
          if (retainedClientArtifacts?.key !== clientMemoryKey) retainedClientArtifacts = null;
          const retained = !options.force && retainedWorkers ? (retainedClientArtifacts?.values ?? {}) : {};
          const clientMissing = clientTargetsNeeded.filter((target) => !Object.hasOwn(retained, target));
          clientCounters.memoryHits = clientTargetsNeeded.length - clientMissing.length;
          const loaded = clientMissing.length
            ? await loadClientArtifacts(undefined, {
                targets: clientMissing,
                counters: clientCounters,
                force: options.force,
                snapshot,
              })
            : {};
          const artifacts = Object.fromEntries(
            clientTargetsNeeded.map((target) => [target, loaded[target] ?? retained[target]]),
          );
          if (retainedWorkers)
            retainedClientArtifacts = {
              key: clientMemoryKey,
              values: { ...(retainedClientArtifacts?.values ?? {}), ...loaded },
            };
          return { artifacts, clientCounters };
        };
        // These producers have independent keys and CAS writes. Join every one
        // on failure too, before the build can release inputs or its host lease.
        const [, clients, readerStyles] = await settledResults([
          prepareRenderer(),
          client(),
          compileReaderStyles(getAssemblySession(), snapshot, keys.styleInputs, keys.styles),
        ]);
        const scripts = clientScripts(clients.artifacts);
        const sharedResources = await saveSharedResources(
          store,
          {
            css: readerStyles.css,
            fontOutputs: readerStyles.fontOutputs,
            clientJS: scripts.app,
            ...scripts.companions,
            diagramJS: scripts.diagram,
          },
          undefined,
          {
            liveReaderStyle:
              options.audience === "publish" &&
              mapDelivery === "live" &&
              !documentScope &&
              !projectConfig.site.portal.intro,
          },
        );
        timings["setup.sharedPreparation"] = performance.now() - began;
        return { ...clients, readerStyles, sharedResources };
      })());
    // A new full generation must produce all shared resources and its portal.
    // Warm/partial builds keep their original exact reuse/portal decision first.
    if (!previous && !partial && !documentScope) {
      releaseDisk = await reserveDisk(path.join(root, projectConfig.site.buildCacheDir), {
        ...projectConfig.site.disk,
        root,
      });
      prepareSharedSetup(true).catch(() => {});
    }
    const ensureBuildTaskGraph = async (minimumDocumentBytes) => {
      if (buildTaskGraph) return buildTaskGraph;
      const graphHostMemory = retainedHostMemory;
      memoryCounters.hostMemoryRenderInitialBytes = graphHostMemory.bytes;
      memoryCounters.hostMemoryRenderPeakBytes = graphHostMemory.bytes;
      buildTaskGraph = (await import("./execution/workers/graph-artifact-pool.mjs")).createBuildTaskGraph(
        plan,
        {
          signal,
          minimumDocumentBytes,
          executionPasses: passes,
          externalResources: () => nativePipeline?.resources ?? { cpu: 0, memoryBytes: 0 },
          onResourcesChanged: () => nativePipeline?.resourcesChanged(),
          maximumMemoryBytes: Math.max(graphHostMemory.bytes, requestedPlan.memoryBytes),
          expandMemory: async ({ memoryBytes, maximumMemoryBytes, signal: expansionSignal }) => {
            const began = performance.now(),
              currentGrant = graphHostMemory.bytes;
            // Keep this exact owner until graph drain. Only its real host grant
            // can enlarge the graph; existing quotations and CPU policy remain.
            try {
              await graphHostMemory.resize(Math.max(currentGrant, maximumMemoryBytes), {
                minimum: currentGrant,
                signal: expansionSignal,
              });
            } catch (error) {
              if (error.code !== "HOST_MEMORY_BUSY") throw error;
              return memoryBytes;
            }
            expansionSignal.throwIfAborted();
            memoryCounters.hostMemoryProductionBytes = graphHostMemory.bytes;
            memoryCounters.hostMemoryRenderPeakBytes = Math.max(
              memoryCounters.hostMemoryRenderPeakBytes,
              graphHostMemory.bytes,
            );
            timings["render.hostMemoryAdmission"] =
              (timings["render.hostMemoryAdmission"] ?? 0) + performance.now() - began;
            return Math.max(memoryBytes, graphHostMemory.bytes);
          },
        },
      );
      return buildTaskGraph;
    };
    currentPhase.current("冻结源码", "核验文档来源与索引资源");
    const initialSources = preparedSources ?? sourcePhase();
    const frontierEligible =
      !previous &&
      !partial &&
      !documentScope &&
      !options.explain &&
      !previewAudit &&
      (options.semanticAdmission ?? "configured") === "configured" &&
      passes.taskGraph;
    const sourceOrdinals = new Map(
      frontierEligible
        ? [...titleInputs.values()].flat().map((document, ordinal) => [document.sourcePath, ordinal])
        : [],
    );
    const introOrdinal = sourceOrdinals.size;
    const futureDocuments = frontierEligible
      ? [...titleInputs.values()].flat().map((document) => ({
          bytes: document.input.size,
          sourceEdit: documentEdits.get(document.sourcePath),
        }))
      : [];
    if (frontierEligible && introConfig) futureDocuments.push({ bytes: authored[authoredOffset].input.size });
    const documentQuote = (document, resourcePlan) =>
      documentResources(document.bytes, resourcePlan, {
        taskGraph: true,
        inputOverheadBytes: savedDocumentEditCharge(document.sourceEdit),
      }).memoryBytes;
    const frontierDocumentQuote = (resourcePlan = plan) =>
      futureDocuments.reduce(
        (maximum, document) => Math.max(maximum, documentQuote(document, resourcePlan)),
        0,
      );
    let frontierDocumentBytes = frontierDocumentQuote();
    let frontierBudget = frontierEligible
      ? taskGraphBudget(plan, {
          minimumDocumentBytes: frontierDocumentBytes,
          executionPasses: passes,
        })
      : null;
    let tokenizeBytes = frontierEligible ? readerCodePool.lanes() * TOKENIZE_WORKER_BYTES : 0;
    let collectionFrontier = Boolean(
      frontierBudget &&
      tokenizeBytes + frontierDocumentBytes + frontierBudget.documentHeadroom <= frontierBudget.memoryBytes,
    );
    const captureReady = new Map(
      captureIds.map((id) => {
        const gate = Promise.withResolvers();
        gate.promise.catch(() => {});
        return [id, gate];
      }),
    );
    let captureFailure;
    const stopCapture = (error) => {
      captureFailure ??= error;
      buildTaskGraph?.graph.stop(error);
    };
    if (frontierEligible) {
      // Existing proofs entered the old budget before author admission. Join
      // their real work before handing subsequent capture tasks to this graph.
      await settledResults(
        [...titleInputs].flatMap(([id, documents]) =>
          documents
            .map((document) =>
              sourcePrefetches.get(id + "\0" + JSON.stringify([document.sourcePath, document.input.hash])),
            )
            .filter(Boolean),
        ),
      );
      captureBudgetOpen = false;
      await captureBudgetExpansion;
      if (retainedWorkers) {
        await retainedWorkers.clear();
        setPhaseBudget();
      }
      // Freeze the actual post-growth lane plan before reserving its runtimes.
      // A prior optional expansion may have changed the default pool width.
      tokenizeBytes = readerCodePool.lanes() * TOKENIZE_WORKER_BYTES;
      frontierDocumentBytes = frontierDocumentQuote();
      frontierBudget = taskGraphBudget(plan, {
        minimumDocumentBytes: frontierDocumentBytes,
        executionPasses: passes,
      });
      const requestedDocumentBytes = frontierDocumentQuote(requestedPlan);
      const requestedFrontier = taskGraphBudget(requestedPlan, {
        minimumDocumentBytes: requestedDocumentBytes,
        executionPasses: executionPasses(requestedPlan),
      });
      if (requestedFrontier) {
        const required =
          requestedPlan.memoryBytes -
          requestedFrontier.memoryBytes +
          tokenizeBytes +
          Math.max(
            sourceVerification.maximumTaskBytes ?? 0,
            requestedDocumentBytes + requestedFrontier.documentHeadroom,
          );
        if (required > retainedHostMemory.bytes)
          await productionBudget(required, Math.min(requestedPlan.memoryBytes, required), {
            refresh: true,
            optional: true,
          });
        frontierDocumentBytes = frontierDocumentQuote();
        frontierBudget = taskGraphBudget(plan, {
          minimumDocumentBytes: frontierDocumentBytes,
          executionPasses: passes,
        });
      }
      // The later outline uses the same 24*(Markdown+metadata) worker quote
      // already observed by these exact source proofs. Keep room for its real
      // largest task beside the persistent display runtimes as well.
      collectionFrontier = Boolean(
        frontierBudget &&
        tokenizeBytes +
          Math.max(
            sourceVerification.maximumTaskBytes ?? 0,
            frontierDocumentBytes + frontierBudget.documentHeadroom,
          ) <=
          frontierBudget.memoryBytes,
      );
      if (!collectionFrontier) captureBudgetOpen = !previewAudit;
    }
    const captureConcurrency = Math.min(ioConcurrency(), 4);
    const coldWave =
      collectionFrontier &&
      Number(process.env.AIRI_COMMAND_INDEX_MISSES) > 1 &&
      captureIds.length > captureConcurrency;
    let bodySpace = 0;
    if (collectionFrontier) {
      await prepareSharedSetup(true);
      await ensureBuildTaskGraph(frontierDocumentBytes);
      // Two equal native leases leave one CPU free on an odd-width graph.
      // Keep a document and its producer runnable alongside them, preserving
      // the large collector memory class and any live or explicit display pool.
      if (
        coldWave &&
        frontierBudget.workers >= 3 &&
        frontierBudget.workers % 2 === 1 &&
        !process.env.AIRI_SYMBOL_HIGHLIGHT_LANES
      ) {
        const display = runCapture({ tokenizeLanes: 1 }, readerCodePool.lanes) * TOKENIZE_WORKER_BYTES;
        const available = frontierBudget.memoryBytes - display - 2 * 12 * 2 ** 30;
        const overhead = frontierBudget.documentHeadroom + frontierBudget.leafBaseBytes;
        if (futureDocuments.some((document) => overhead + documentQuote(document, plan) <= available)) {
          tokenizeBytes = display;
          bodySpace = Math.min(available, overhead + frontierDocumentBytes);
        } else if (
          frontierBudget.memoryBytes - tokenizeBytes < 2 * 8 * 2 ** 30 &&
          frontierBudget.memoryBytes - display >= 2 * 8 * 2 ** 30
        ) {
          // An unstarted display pool must not turn two viable 8 GiB
          // collectors into one. Leave all remaining space to the pair.
          tokenizeBytes = display;
        }
      }
      captureScheduler = await createCaptureTaskScheduler(buildTaskGraph, {
        tokenizeBytes,
        tokenizeLanes: tokenizeBytes / TOKENIZE_WORKER_BYTES,
        bodySpace,
        resourcePlan: plan,
      });
    }
    const captureOne = (id) =>
      inDiagnosticContext({ stage: "capture", collection: id }, () =>
        captureCollection(id, {
          keys,
          assetBytes: imageKey,
          snapshot,
          symbolOverride: options.symbols,
          indexReads,
          verifySources: initialSources,
          readSource: sourceReaders.get(id),
          sourceMetadataStore: store,
          timings,
          evidenceFull: options.force || options.verify === "full" || Boolean(options.repairMissingIndexes),
          documentInputs: titleInputs.get(id),
          retryIndex: options.retryIndex,
          semanticAdmission: options.semanticAdmission,
          candidateSymbolLock: options.candidateSymbolLock,
          audience: options.audience,
        }),
      );
    const frontierCollections = collectionFrontier
      ? captureIds.map((id) => ({
          id,
          config: collectionConfig(source, id),
          docs: [],
        }))
      : null;
    const collectionWaveStarted = performance.now();
    const launchIds = coldWave
      ? coldCaptureOrder(captureIds, titleInputs, await buildSourceLock(snapshot), bodySpace > 0)
      : captureIds;
    captureWave = mapPool(launchIds, captureConcurrency, async (id) => {
      try {
        if (captureFailure) throw captureFailure;
        const result = await (captureScheduler ? captureScheduler.run(() => captureOne(id)) : captureOne(id));
        if (collectionFrontier)
          Object.assign(
            frontierCollections.find((collection) => collection.id === id),
            result,
          );
        captureReady.get(id).resolve(result);
        return result;
      } catch (error) {
        captureReady.get(id).reject(error);
        if (collectionFrontier) stopCapture(error);
        throw error;
      }
    }).finally(() => {
      timings["capture.collectionWave"] = performance.now() - collectionWaveStarted;
    });
    captureWave.catch(() => {});
    const captured = collectionFrontier ? frontierCollections : await captureWave;
    const finishCapture = async () => {
      await captureWave;
      // All selected collection/source/index/browser continuations have joined.
      // Source display runtimes are independent of the body workers already
      // admitted by the frontier. Retire only this fully joined capture wave.
      const readerCodeRetirementStarted = performance.now();
      await releaseReaderCodePool();
      timings["capture.readerCodeRetirement"] = performance.now() - readerCodeRetirementStarted;
      // Close and join optional growth before no-op return or the next phase
      // changes its envelope. Late source completions cannot reopen capture.
      captureBudgetOpen = false;
      await captureBudgetExpansion;
      // Every selected source result has now been consumed in document order.
      // Drop prefetch-only outline/results ownership before body compilation.
      sourceReaders.clear();
      sourcePrefetches.clear();
      await captureScheduler?.close();
      captureFinished = true;
      nativePipeline?.start();
    };
    if (!collectionFrontier) await finishCapture();
    const commentPolicy = commentReviewIdentity(options.commentReview);
    // A preview receipt must not bypass a later formal build, including no-op paths.

    const batchResources = documentReleaseResources(documentScope, {
      collections: captured,
      algorithm: keys.collection,
      site: projectConfig.site,
    });
    const metadataFiles = batchResources ?? projectConfig.site;
    if (batchResources)
      for (const collection of captured) {
        collection.input = keyOf(collection.input, batchResources);
        collection.inputFields = {
          ...collection.inputFields,
          resourceBinding: keyOf(batchResources),
        };
      }
    const invalidation = options.explain
      ? captured.map((c) => explainCollectionInput(c.id, previous?.collections?.[c.id], c))
      : undefined;
    for (const row of invalidation ?? []) console.log("[compiler:invalidation] " + JSON.stringify(row));
    const auditIntro = async () =>
      sourceVerification.authored(
        {
          root,
          document: path.join(source, introConfig.source),
          markdown: () => snapshot.text(path.join(source, introConfig.source)),
          markdownHash: await snapshot.hash(path.join(source, introConfig.source)),
          algorithm: keys.authoredCode,
        },
        { required: !previewAudit },
      );
    let introInput = !introConfig
      ? null
      : partial
        ? previous?.root?.introInput
        : keyOf(
            "intro-delivery/1",
            keys.collection,
            introAudit.inputDigest,
            imageKey,
            identityFor(""),
            mapDelivery,
          );
    const rootSource = !introConfig
      ? undefined
      : partial
        ? null
        : await snapshot.hash(path.join(source, introConfig.source));
    const rootPlan = rootDeliveryPlan(previous?.root, rootDeliveryInputs(rootDeliveryKeys, rootSource), {
      partial,
      force: options.force,
      isolated: Boolean(documentScope),
    });
    if (introConfig && !documentScope && !partial && previous?.root?.mapDelivery !== mapDelivery) {
      rootPlan.changed = true;
      rootPlan.changes.intro = true;
    }
    const rootInput = rootPlan.input;
    const rootInvalidation =
      options.explain && !partial ? explainRootDelivery(previous?.root, rootPlan) : undefined;
    if (rootInvalidation) console.log("[compiler:root-invalidation] " + JSON.stringify(rootInvalidation));
    const inputChanged = captured.map(
      (collection) =>
        collectionFrontier ||
        options.force ||
        previous?.collections?.[collection.id]?.input !== collection.input ||
        previous?.collections?.[collection.id]?.mapDelivery !== mapDelivery,
    );
    const removed = selected.filter((id) => !known.includes(id));
    const publicationCollections = { ...previous?.publication?.collections };
    for (const { id, config } of captured) {
      const restricted = titleInputs
        .get(id)
        .map(({ name }) => name)
        .filter((name) => config.documentSettings?.[name]?.preSourceRevisions);
      const limit = deliveryLimit ?? (restricted.length ? "pre" : undefined);
      publicationCollections[id] = {
        ...config,
        ...(limit ? { deliveryLimit: limit } : {}),
        ...(restricted.length ? { preOnlyDocuments: restricted } : {}),
      };
    }
    for (const id of removed) delete publicationCollections[id];
    const previewEligibleCollections =
      options.audience === "publish" && options.commentReview === "preview" && !documentScope
        ? discoverSourceCollections(source, {
            includeExcluded: true,
            inventory: snapshot.frozenInventory,
          })
            .filter((id) => {
              const config = collectionConfig(source, id);
              return (
                collectionPublishes(config, { commentReview: "preview" }) &&
                collectionDocuments(path.join(source, id), { inventory: snapshot.frozenInventory }).some(
                  (name) => documentMode(config, name) === "publish",
                )
              );
            })
            .sort()
        : undefined;
    const publicationPolicyChanged =
      previous?.publication?.deliveryLimit !== publicationLimit ||
      canonical(previous?.publication?.previewEligibleCollections ?? null) !==
        canonical(previewEligibleCollections ?? null) ||
      captured.some(({ id }) => {
        const before = previous?.publication?.collections[id];
        const after = publicationCollections[id];
        return (
          before?.deliveryLimit !== after.deliveryLimit ||
          canonical(before?.preOnlyDocuments ?? []) !== canonical(after.preOnlyDocuments ?? [])
        );
      });
    let rootChanged = rootPlan.changed;
    // A build that commits a new generation anyway trusts the verified outputs
    // of unchanged collections, as it does the unchanged outputs of changed
    // ones. Only a no-op build audits them; it is the repair path.
    const skipOutputChecks =
      verifiedNow ||
      (Boolean(retainedWorkers) &&
        trustedOutputGeneration === previous?.generation &&
        options.verify !== "full" &&
        !options.force &&
        (inputChanged.some(Boolean) || removed.length > 0 || rootChanged));
    timings["capture.inputs"] = performance.now() - inputStartedAt;
    const pending = [];
    for (const [index, collection] of captured.entries()) {
      const before = previous?.collections?.[collection.id];
      let needsBuild =
        inputChanged[index] ||
        Boolean(
          options.developmentDemand &&
          collection.docs.some((document) => !previous?.developmentDocuments?.[document.sourcePath]),
        );
      if (!needsBuild && !skipOutputChecks && !(await verifyCommitted(before.outputs))) {
        needsBuild = true;
        trustedOutputGeneration = null;
      }
      if (needsBuild) pending.push(collection);
    }
    if (!partial && !rootChanged && !skipOutputChecks && !(await verifyCommitted(previous.root.outputs))) {
      rootChanged = true;
      const entries = Object.entries(previous.root.outputs),
        valid = await outputsValidEach(dist, entries, previous.stats);
      for (const [index, [file, body]] of entries.entries())
        if (!valid[index] && !(await store.get(body)))
          for (const name of ["intro", "portal"])
            if (previous.root.producerOutputs[name]?.[file] === body) rootPlan.changes[name] = true;
      trustedOutputGeneration = null;
    }
    // A new frozen acquisition still needs the ordinary transaction: its
    // retention control and command-input pin belong to the accepted version,
    // even when every selected semantic producer can retain its output bytes.
    const commandInputBindingChanged = Boolean(
      process.env.AIRI_COMMAND_INPUT_MANIFEST &&
      process.env.AIRI_COMMAND_ORIGIN &&
      (previous?.commandInputs?.snapshot !== process.env.AIRI_COMMAND_INPUT_SNAPSHOT ||
        previous?.commandInputs?.origin !== process.env.AIRI_COMMAND_ORIGIN ||
        previous?.commandInputs?.output !== dist),
    );
    if (
      previous &&
      !pending.length &&
      !removed.length &&
      !rootChanged &&
      !commandInputBindingChanged &&
      !publicationPolicyChanged
    ) {
      const finalizeStartedAt = performance.now();
      signal?.throwIfAborted();
      let verificationCounters = {};
      if (options.verify === "full") {
        const styles = await compileReaderStyles(
          new CompilerSession(cache),
          snapshot,
          keys.styleInputs,
          keys.styles,
        );
        await styles.ensureOutputs({}, { full: true, signal });
        verificationCounters = styles.counters;
      }
      const liveOutputs = allOutputs(previous);
      const retiredStats = pruneOutputStats(previous.stats, liveOutputs);
      // Persist newly established safe observations, not a new semantic
      // generation. Merely waiting cannot promote a racy old digest to trusted.
      let committed = currentReceiptQuality(
        previous,
        captured,
        commentPolicy,
        options.commentReview,
        introAudit,
        keys.authoredCode,
      );
      committed = publicationReceiptIdentities(committed, previous);
      if (
        committed !== previous ||
        previous.artifactRoot !== cache ||
        previous.outputRoot !== dist ||
        retiredStats.length ||
        // Byte consumers (config, lock files, styles) re-read on every build and
        // yield an equal but fresh record; only a changed observation is news.
        Object.entries(snapshot.records).some(
          ([file, record]) => !sameInputRecord(record, previous.inputs?.[file]),
        ) ||
        (!partial && Object.keys(previous.inputs ?? {}).some((file) => !snapshot.records[file])) ||
        snapshot.dependencies.counters.parsed > 0 ||
        statsRevision(previous.stats) !== previousStatsRevision ||
        (options.explain && captured.some((c) => !previous.collections[c.id].inputFields))
      ) {
        committed = {
          ...committed,
          artifactRoot: cache,
          outputRoot: dist,
          inputs: { ...carriedInputs, ...snapshot.records },
          dependencyGraph: snapshot.dependencies.state,
        };
        if (options.explain) {
          committed.collections = { ...committed.collections };
          for (const c of captured)
            committed.collections[c.id] = {
              ...committed.collections[c.id],
              inputFields: c.inputFields,
            };
        }
        await writeReceipt(stateFile, committed, {
          resident: Boolean(retainedWorkers),
        });
        options.onCommitted?.();
      } else options.onCommitted?.();
      if (retainedWorkers) committedOutputs.set(committed, liveOutputs);
      committedGeneration = previous.generation;
      const gates = Object.fromEntries(
        captured.map((c) => [c.id, collectionGates(c, committed.collections[c.id]?.docs)]),
      );
      if (
        Object.entries(gates).some(
          ([id, value]) => canonical(value) !== canonical(committed.collections[id]?.gates),
        )
      ) {
        committed = { ...committed, collections: { ...committed.collections } };
        for (const [id, value] of Object.entries(gates))
          committed.collections[id] = {
            ...committed.collections[id],
            gates: value,
          };
        await writeReceipt(stateFile, committed, {
          resident: Boolean(retainedWorkers),
        });
      }
      const outputGc = await gcCommittedOutputs(previous, null, {
        after: liveOutputs,
        producerLock,
        workspace: resourceOwner,
      }).catch(async (error) => {
        await deferMaintenance(cache, "output-cleanup", error, {
          generation: previous.generation,
        });
        return {
          files: 0,
          bytes: 0,
          pending: -1,
          rollback: 0,
          needsScan: true,
        };
      });
      publicationPipeline = await beginPublication(committed.publication);
      publicationTransfer = await publicationPipeline?.closed({
        generation: committed.generation,
      });
      // Shared-cache maintenance runs after releasing the reader lease.
      task("复用已验证产物").end("cached");
      console.log(
        `[compiler] no-op ${(performance.now() - start).toFixed(0)}ms; profile=${plan.profile}; rendered=0; gc=${outputGc.files}`,
      );
      timings["noop.finalize"] = performance.now() - finalizeStartedAt;
      return {
        generation: previous.generation,
        ...(publicationTransfer ? { publicationTransfer } : {}),
        committed: true,
        invalidation,
        rootInvalidation,
        gates: Object.fromEntries(Object.entries(committed.collections).map(([id, c]) => [id, c.gates])),
        gateSummary: summarizeGates(
          Object.fromEntries(Object.entries(committed.collections).map(([id, c]) => [id, c.gates])),
          { outputGcPending: outputGc.pending },
        ),
        base: siteBase(),
        receipt: previous.transaction ?? null,
        collections: selected,
        outputs: liveOutputs,
        diagnostics: [],
        watchFiles: [...new Set([...Object.keys(snapshot.records), ...snapshot.dependencies.files])],
        sourceRoot: source,
        developmentDocuments: options.developmentDemand ? committed.developmentDocuments : undefined,
        developmentSearch: options.developmentDemand
          ? await captureDevelopmentSearch(store, committed.collections, metadataFiles.indexFile)
          : undefined,
        developmentInputs: options.developmentDemand
          ? await store.put(JSON.stringify(snapshot.records))
          : undefined,
        artifactRoot: cache,
        maintenancePending: Boolean(outputGc.eligible),
        qualityPending: Boolean(
          previewAudit &&
          (sourceVerification.deferredMetrics.pending ||
            sourceVerification.deferredMetrics.dropped ||
            sourceVerification.deferredMetrics.coalesced ||
            sourceVerification.deferredMetrics.unretained),
        ),
        resources: {
          profile: plan.profile,
          executionPasses: passes,
          workers: plan.workers,
          memoryBytes: plan.memoryBytes,
          sourceVerification: {
            ...sourceVerification.budget.stats,
            ...sourceVerification.metrics,
            ...(previewAudit ? { deferred: { ...sourceVerification.deferredMetrics } } : {}),
          },
        },
        counters: {
          ...verificationCounters,
          paragraphTitlesReused,
          sharedTitleAdmissionsReused,
          rendered: 0,
          navigationBuilt: 0,
          navigationReused: 0,
          searchBodiesBuilt: 0,
          searchBodiesReused: 0,
          collectionPublicationsReused: 0,
          pageTemplatesBuilt: 0,
          pageTemplatesReused: 0,
          documentBodyReads: 0,
          outputFilesWritten: 0,
          portalBuilt: 0,
          highlighted: 0,
          clientArtifactsBuilt: 0,
          outputGcFiles: outputGc.files,
          outputGcBytes: outputGc.bytes,
          outputGcPending: outputGc.pending,
          outputGcRollback: outputGc.rollback,
          outputGcNeedsScan: outputGc.needsScan,
          retainedWorkerBytes: retainedWorkers?.reservedBytes ?? 0,
          ...memoryCounters,
          workersRetiredBetweenBuilds: retiredBetweenBuilds,
          dependencyModulesParsed: snapshot.dependencies.counters.parsed,
          dependencyModulesReused: snapshot.dependencies.counters.reused,
          ...snapshot.counters,
          acceptedInputDelta: Number(Boolean(frozen.delta)),
          acceptedInputChanges: frozen.delta?.changes.length ?? 0,
        },
        timings: { ...timings, total: performance.now() - start },
      };
    }
    const documentWorkerUrl = new URL("./render-worker.mjs", import.meta.url);
    if (
      retainedWorkers?.key &&
      (options.force || retainedWorkers.key !== documentWorkerUrl.href + "\n" + keys.workerRuntime)
    ) {
      // The pool must retire an incompatible runtime before executing any
      // task. Do that now instead of reserving both old and replacement heaps.
      retiredBetweenBuilds += retainedWorkers.slots.size;
      await retainedWorkers.clear();
      setPhaseBudget();
    }
    // Close real task identities before requesting a document wave. The
    // existing coordinator/index envelope still covers kit/client/style setup;
    // navigation workers and document workers have not been started here.
    if (!collectionFrontier)
      await productionBudget(
        captureMinimum,
        productionWorkloadBudget(requestedPlan, [], {
          minimumBytes: captureMinimum,
          retainedBytes: retainedWorkers?.reservedBytes ?? 0,
        }),
        { refresh: true },
      );
    releaseDisk ??= await reserveDisk(path.join(root, projectConfig.site.buildCacheDir), {
      ...projectConfig.site.disk,
      root,
    });
    phase("capture");
    diagnostic.stage = "setup";
    detailLast = performance.now();
    signal?.throwIfAborted();
    stage = await mkdtemp(path.join(cache, "stage-"));
    const stagedDocuments = new StagedDocuments({
      stage,
      committed: dist,
      store,
    });
    const { kit, pageKey, plainPageKey, pageBindings, buildChapters, requiredDocumentTitle, renderPortal } =
      await prepareRenderer();
    detail("setup.kit");
    // An isolated document batch does not replace the site's portal or require
    // its unrelated landing document. Whole-site/collection builds are unchanged.
    const portalSystemIds = new Set(
      documentScope ? [] : projectConfig.site.portal.systems.map((system) => system.collection),
    );
    const portalChanged =
      rootPlan.changes.portal ||
      [...pending.map((c) => c.id), ...removed].some((id) => portalSystemIds.has(id));
    const titleFor = async (collection, document) => {
      if (document.title !== undefined) return document.title;
      const before = previous?.collections?.[collection.id]?.docs?.[document.id];
      if (before?.sourceHash === document.hash && before.titleKey === keys.titles)
        document.title = before.title;
      else {
        document.md = await snapshot.text(document.sourcePath);
        document.title = requiredDocumentTitle(document.md, document.sourcePath, {
          filename: collection.config.pipeline !== "review",
        });
      }
      return document.title;
    };
    /* 门户树的标签来自文档的章节结构，不是标题；结构与标题共用同一次快照读。 */
    const assemblySession = getAssemblySession();
    const portalOutlines = createPortalOutlines(source, (file) => snapshot.text(file), {
      session: assemblySession,
      hash: (file) => snapshot.hash(file),
      algorithmKey: keys.portalOutline,
      audience: options.audience,
    });
    let retainedPortalProjection;
    const previousPortalProjection = async () =>
      (retainedPortalProjection ??= await readCommittedPortalTree({
        outputs: previous?.root?.outputs,
        output: projectConfig.site.portal.output,
        read: (hash) => store.get(hash),
      }));
    let portalNeedsRender =
      portalChanged &&
      (rootPlan.changes.portal ||
        !previous?.root?.portalKey ||
        !previous?.root?.outputs?.[projectConfig.site.portal.output] ||
        previous?.root?.portalToolchainKey !== keys.portal ||
        removed.some((id) => portalSystemIds.has(id)));
    if (portalChanged && !portalNeedsRender)
      for (const collection of pending.filter((item) => portalSystemIds.has(item.id))) {
        const before = previous?.collections?.[collection.id]?.docs;
        if (!before || Object.keys(before).length !== collection.docs.length) {
          portalNeedsRender = true;
          break;
        }
        for (const document of collection.docs)
          if ((await titleFor(collection, document)) !== before[document.id]?.title) portalNeedsRender = true;
        /* 标题没动而章节结构动了同样要重渲染 —— 树挂的是章节标签。 */
        if (
          !portalNeedsRender &&
          (await portalOutlines.keyFor(collection.id)) !==
            previous?.collections?.[collection.id]?.portalOutline
        )
          portalNeedsRender = true;
      }
    const { artifacts, clientCounters, readerStyles, sharedResources } =
      await prepareSharedSetup(portalNeedsRender);
    const preparationInputs = {
      origin: resourceOwner,
      output: dist,
      snapshot: process.env.AIRI_COMMAND_INPUT_SNAPSHOT,
      manifest: process.env.AIRI_COMMAND_INPUT_MANIFEST,
    };
    // Title admission already captured the full selection. Frontier collection
    // objects may still be completing when body preparation starts.
    const sourcePages = [...titleInputs].flatMap(([collection, documents]) =>
      documents.map((document) => [
        collection + "/" + document.id + ".html",
        path.posix.join(
          projectConfig.site.srcRoot,
          path.relative(source, document.sourcePath).split(path.sep).join("/"),
        ),
      ]),
    );
    if (introConfig)
      sourcePages.push([introConfig.output, path.posix.join(projectConfig.site.srcRoot, introConfig.source)]);
    const preparation = await beginOutputPreparation({
      store,
      inputs: preparationInputs,
      request: {
        workflow,
        audience: options.audience ?? "local",
        mapDelivery,
        nativePrepare: Boolean(options.nativePrepare),
      },
      pages: sourcePages.map(([page]) => page),
      sourcePages,
      sharedOutputs: sharedResources.outputs,
      ensureShared: () => readerStyles.ensureOutputs(sharedResources.outputs, { signal }),
      signal,
    });
    if (options.nativePrepare) {
      const { createNativeBuildPipeline } = await import("./minimap/execution/minimap-build-pipeline.mjs");
      nativePipeline = createNativeBuildPipeline({
        root: cache,
        previous,
        preparation,
        workers: requestedPlan.workers,
        signal,
        deferStart: !captureFinished,
        getBudget: () => ({
          owner: retainedHostMemory,
          graph: buildTaskGraph?.graph,
          fixedMemoryBytes: buildTaskGraph?.fixedMemoryBytes ?? 0,
        }),
        ensureInputs: () => readerStyles.ensureOutputs(sharedResources.outputs, { signal }),
        onFailure: (error) => buildTaskGraph?.graph.stop(error),
        onProgress: (value) => {
          console.log("[minimap:prepare] " + JSON.stringify(value));
          buildTaskGraph?.graph.pump();
        },
      });
    }
    detail("setup.client");
    detail("setup.styles");
    const assetsDir = path.join(root, projectConfig.site.assets.dir);
    const image = async (name, mime) =>
      `data:${mime};base64,${(await readFile(path.join(assetsDir, name))).toString("base64")}`;
    const rootProducers = rootOutputContributions(previous?.root, {
      partial,
      previousBatch: previous?.publication?.documentBatch ?? (batchResources ? projectConfig.site : null),
    });
    for (const name of rootPlan.retired) delete rootProducers[name];
    const assets = {
      ...pageBindings,
      minimapLayouts: nativeMinimapLayouts(prebuiltViewports()),
      logoUrl: await image(projectConfig.site.assets.logo, "image/png"),
      mascotUrl: await image(projectConfig.site.assets.mascot, "image/webp"),
      base: siteBase(),
      indexFile: metadataFiles.indexFile,
      portalFile:
        !documentScope ||
        Object.values(rootProducers).some((outputs) =>
          Object.hasOwn(outputs, projectConfig.site.portal.output),
        )
          ? projectConfig.site.portal.output
          : undefined,
      releaseFile: metadataFiles.releaseFile,
      showCollectionVersion: !documentScope,
      showCredit: projectConfig.site.showCredit,
      symbolCommentsFile: batchResources
        ? `symbol-resources.batch-${batchResources.identity}.json`
        : "symbol-resources.json",
      themeStorageKey: projectConfig.site.themeStorageKey,
      sourceDigestMeta: projectConfig.site.sourceDigestMeta,
      pageTransform: pageTransformOptions(projectConfig),
      theme: projectConfig.site.defaultTheme,
    };
    const next = {
      version: 1,
      abi: ABI,
      audience: options.audience ?? "local",
      artifactRoot: cache,
      outputRoot: dist,
      ...(documentScope ? { documentScope } : {}),
      collections: { ...previous?.collections },
      root: previous?.root ?? { outputs: {} },
      ...(options.developmentDemand ? { developmentDocuments: { ...previous?.developmentDocuments } } : {}),
      gatePolicy: GATE_POLICY,
      publication: {
        version: 1,
        config: projectConfig,
        ...(publicationLimit ? { deliveryLimit: publicationLimit } : {}),
        ...(batchResources ? { documentBatch: batchResources } : {}),
        ...(previewEligibleCollections ? { previewEligibleCollections } : {}),
        collections: publicationCollections,
      },
    };
    for (const id of removed) delete next.collections[id];
    publicationPipeline = await beginPublication(next.publication);
    await publicationPipeline?.ready({ outputs: sharedResources.outputs });
    // Compare body inputs, not page chrome: a stylesheet/navigation edit must
    // not evict useful syntax state just because many page shells changed.
    const bodyInputKeys = new Map(),
      documentImages = new Map(),
      dirtyDocuments = [];
    const plainAlgorithms = {
      frontCoreKey: keys.withoutSymbols.frontCore,
      regionKey: keys.withoutSymbols.region,
      pageKey: plainPageKey,
    };
    const imageHashMap = new Map(imageHashes);
    const bodySchedulingKey = (document, pipeline, symbols, images) =>
      keyOf(
        "document-body-scheduling/1",
        document.frontKey ?? keys.front,
        keys.code,
        pipeline,
        document.hash,
        document.sourceMetadataHash,
        document.sourceStatusKey,
        images,
        symbols,
      );
    const symbolRoots = new Map();
    const symbolTasks = [];
    let symbolCompletion;
    const jobs = [];
    // Each document captures only referenced images from the frozen input tree.
    detail("setup.assets");
    const navigationCounters = { navigationBuilt: 0, navigationReused: 0 };
    const symbolCounters = {
      symbolIndexesReused: 0,
      symbolResourcesMaterialized: 0,
      symbolResourcesTrusted: 0,
    };
    const symbolClosures = new Map();
    const preparedSymbolRoots = new WeakSet();
    const retainedPublications = new Set();
    const symbolPreparations = [];
    // All document collections share read-only code interactions. Index roots remain
    // optional, and the browser never starts semantic queries for an unbound excerpt.
    let runtimeLoad = null;
    let monacoAssetsLoad = null;
    const symbolRuntimeFor = (collection) => {
      if (!collection.docs.length) return Promise.resolve(null);
      if (!runtimeLoad) {
        monacoAssetsLoad = navigationMonacoAssets(symbolCache);
        const monacoRuntime = monacoAssetsLoad.then((assets) => assets.hash);
        monacoRuntime.catch(() => {});
        symbolClosures.set("runtime:monaco", monacoRuntime);
        runtimeLoad = navigationRuntime(symbolCache, {
          monacoRuntime,
          monacoAssets: monacoAssetsLoad,
        });
      }
      return runtimeLoad;
    };
    // A development capsule must replay the same document recipe as its worker.
    // Keep resource budgets and execution flags local to the scheduled task.
    const documentInputs = {
      kit,
      frontKey: keys.front,
      frontCoreKey: keys.frontCore,
      syntaxKey: keys.syntax,
      domainKey: keys.domain,
      webKey: keys.web,
      codeKey: keys.code,
      regionKey: keys.region,
      preparedKey: keys.prepared,
      analysisKey: keys.analysis,
      compositionKey: keys.composition,
      closedSourceKey: keys.closedSource,
      nativeSourceKey: keys.nativeSource,
      sourceProductKey: keys.sourceProduct,
      outlineKey: keys.outline,
      articleKey: keys.article,
      payloadKey: keys.payload,
      pageKey,
      assets,
      sharedResources: sharedResources.files,
      minimapImplementation: keys.minimapRuntime,
    };
    const bodyShared = (resourcePlan, useIncrementalSyntax) => ({
      ...documentInputs,
      cacheRoot: cache,
      sourcePreparationInputs: preparation ? preparationInputs : null,
      force: options.force,
      allowStoredParagraph:
        !options.force && options.verify !== "full" && !options.repairMissingIndexes && !options.retryIndex,
      resourcePlan,
      executionPasses: passes,
      captureDevelopmentBaseline: Boolean(options.developmentDemand),
      incrementalSyntax: useIncrementalSyntax,
      materializeOutput: false,
      // Payloads named by the committed receipt can be re-admitted from here.
      committedOutputRoot: dist,
    });
    const coordinator = new ArtifactCoordinator({ admittedSyntax });
    const closedNavigationExtras = new WeakSet();
    if (nativePipeline && collectionFrontier)
      nativeBodyClosure = createNativeBodyClosure({
        collections: captured.filter((c) => minimapEnabled(c.config)),
        store,
        graph: buildTaskGraph.graph,
        pipeline: nativePipeline,
        signal,
        prepareRoots: async (job, result, externalRoots) => {
          const extras = await prepareDocumentNavigationRecords({
            store,
            source: new NavigationGraph(symbolCache).store,
            logicalOutputs: result.symbolOutputs,
            externalRoots,
            previous: previous?.collections?.[job.collection]?.docs?.[job.id]?.navigationExtras,
            signal,
          });
          Object.freeze(extras.state);
          closedNavigationExtras.add(extras.state);
          for (const [key, value] of Object.entries(extras.work))
            symbolCounters[key] = (symbolCounters[key] ?? 0) + value;
          return {
            roots: [...externalRoots, ...extras.state.roots],
            navigationExtras: extras.state,
          };
        },
        onCounters: (result) => {
          for (const key of [
            "navigationPackPagesChanged",
            "navigationPackPagesReused",
            "navigationPackPageBytes",
          ])
            symbolCounters[key] = (symbolCounters[key] ?? 0) + (result[key] ?? 0);
        },
      });
    const nativeEnabled = (id) => !id || minimapEnabled(captured.find((c) => c.id === id)?.config);
    const offerBody = (page, hash, outputs, related) =>
      nativePipeline
        ? nativePipeline.offer(page, hash, outputs, related)
        : preparation?.body(page, hash, outputs, related);
    const nativeJobsByOrdinal = new Map(),
      nativeCollectionPages = new Set();
    // Collection HTML still receives immutable navigation records below.
    // Only the intro is already its final CAS document at render completion.
    const nativeReady = (job, result) => {
      if ((!nativePipeline && !preparation) || !nativeEnabled(job.collection)) return;
      if (job.collection) {
        nativeCollectionPages.add(job.relative);
        return;
      }
      return offerBody(job.relative, result.outputs[path.posix.basename(job.relative)], result.outputs);
    };
    // This owner-local notification observes a closed CAS result immediately;
    // formal publication/search/receipt consumers still replay in source order.
    const bodyResultClosed = (index, result) => {
      timings["render.collectionFrontierFirstCompletedAt"] ??= performance.now() - start;
      renderProgress(result);
      const job = nativeJobsByOrdinal.get(index);
      if (!nativeEnabled(job.collection)) return;
      if (nativeBodyClosure) {
        if (job.collection) nativeCollectionPages.add(job.relative);
        nativeBodyClosure.enqueue(job, result);
        return;
      }
      return nativeReady(job, result);
    };
    if (collectionFrontier)
      earlyBodySession = (
        await import("./execution/workers/graph-artifact-pool.mjs")
      ).createGraphArtifactPool(documentWorkerUrl, plan, bodyShared(plan, false), coordinator, {
        signal,
        executor: buildTaskGraph,
        onResult: bodyResultClosed,
      });
    const enqueueBody = (job) => {
      if (!earlyBodySession) return;
      Object.assign(
        job,
        documentResources(job.bytes, plan, {
          inputOverheadBytes: savedDocumentEditCharge(job.sourceEdit),
          taskGraph: true,
          blockFrontend: passes.blockFrontend,
          blockAll: passes.blockAll || Boolean(options.developmentDemand),
          incrementalSyntax: false,
          highlightLanes: Number(process.env.AIRI_COMPILER_HIGHLIGHT_LANES ?? 2),
        }),
      );
      job.diagnosticOrder = job.collection ? sourceOrdinals.get(job.sourcePath) : introOrdinal;
      nativeJobsByOrdinal.set(job.diagnosticOrder, job);
      timings["render.collectionFrontierFirstQueuedAt"] ??= performance.now() - start;
      earlyBodySession.enqueue(job, job.diagnosticOrder);
    };
    async function* pendingCollections() {
      if (!collectionFrontier) {
        yield* pending;
        return;
      }
      const waiting = new Map(
        pending.map((collection) => [collection.id, captureReady.get(collection.id).promise]),
      );
      while (waiting.size) {
        const collection = await Promise.race(waiting.values());
        waiting.delete(collection.id);
        yield captured.find((candidate) => candidate.id === collection.id);
      }
    }
    for await (const c of pendingCollections()) {
      const algorithms = c.symbols ? null : plainAlgorithms;
      const core = algorithms?.frontCoreKey ?? keys.frontCore;
      const frontendInputs = { full: keys.front, core, domain: keys.domain, web: keys.web };
      for (const document of c.docs) {
        const priorDocument = previous?.collections?.[c.id]?.docs?.[document.id];
        const frontendDocument = { ...document, pipeline: c.pipeline };
        const priorFrontend = priorDocument?.frontendDependencies;
        const frontendEvidence = validDocumentFrontendEvidence(document, core, priorFrontend)
          ? priorFrontend
          : await readDocumentFrontendEvidence(store, frontendDocument, core);
        if (frontendEvidence === priorFrontend)
          await rememberDocumentFrontendEvidence(assemblySession, frontendDocument, core, frontendEvidence);
        document.frontKey = documentFrontendImplementation(frontendInputs, document, frontendEvidence);
        const priorImageEvidence = priorDocument?.imageDependencies;
        const imageEvidence = validImageDependencyEvidence(document, document.frontKey, priorImageEvidence)
          ? priorImageEvidence
          : await readDocumentImageEvidence(store, { ...document, pipeline: c.pipeline }, document.frontKey);
        const images = documentImageKey(document, imageEvidence, {
          frontKey: document.frontKey,
          hashes: imageHashMap,
          fallback: imageKey,
        });
        documentImages.set(document, documentResourceIdentity(document, images));
        const bodyKey = bodySchedulingKey(
          document,
          c.pipeline,
          documentSymbolInput(c.symbols, document.id + ".md")?.key ?? null,
          documentImages.get(document),
        );
        bodyInputKeys.set(document, bodyKey);
        if (previous?.collections?.[c.id]?.docs?.[document.id]?.bodyInputKey !== bodyKey)
          dirtyDocuments.push(document);
      }

      const before = previous?.collections?.[c.id];
      const symbolRuntime = await symbolRuntimeFor(c);
      for (const d of c.docs) await titleFor(c, d);
      const navigation = await cachedNavigation(assemblySession, {
        collection: c.id,
        titles: c.docs.map(({ id, title }) => ({ id, title })),
        algorithmKey: keys.navigation,
        build: buildChapters,
      });
      const { chapters } = navigation;
      for (const [name, value] of Object.entries(navigation.counters)) navigationCounters[name] += value;
      const docs = {};
      // When this collection's input changed, the final update filter checks
      // every reused output before commit. Avoid checking all unchanged pages
      // twice. A repair-only build (same input, bad output) still locates the
      // damaged page here so a missing CAS object can be regenerated.
      const deferOutputCheck = options.verify !== "full" && before?.input !== c.input;
      // Collection-wide task inputs (chapters, symbol runtime, config) are
      // canonicalized once, not once per document.
      const browserBindings = {
        files: sharedResources.files,
        shell: pageShellIdentity(assets),
        navigation: symbolRuntime,
        navigationStyles: (await monacoAssetsLoad)?.styles?.hash ?? null,
      };
      const taskScope = keyOf(
        "document-task/v8",
        keys.code,
        algorithms?.regionKey ?? keys.region,
        keys.prepared,
        algorithms?.pageKey ?? pageKey,
        keys.payload,
        assets,
        keys.minimapRuntime,
        mapDelivery,
        c.pipeline,
        c.config,
        c.identity,
        c.search,
        navigationRecordImplementation(),
        chapters,
      );
      const publicationKey = collectionPublicationKey({
        taskScope: keyOf(
          taskScope,
          browserBindings,
          c.symbols?.key ?? null,
          c.navigation,
          documentNavigationRecordImplementation(),
          COMMENT_RECORD_BINDING,
        ),
        searchKey: keys.search,
        outlineKey: portalSystemIds.has(c.id) ? keys.portalOutline : null,
        documents: c.docs,
        documentInputs: bodyInputKeys,
      });
      let reusePublication = canReuseCollectionPublication(before, publicationKey, {
        ...options,
        inputChanged: before?.input !== c.input,
      });
      if (reusePublication)
        reusePublication =
          (documentScope || Boolean(before.outputs[`${c.id}/${metadataFiles.releaseFile}`])) &&
          (await store.has(before.outputs[`${c.id}/${metadataFiles.indexFile}`]));
      if (reusePublication && portalSystemIds.has(c.id)) {
        try {
          await previousPortalProjection();
        } catch (error) {
          // Selected frozen sources can rebuild a lost/corrupt portal cache.
          // I/O failures and unavailable unselected sources are not swallowed.
          if (error.code || !/^已提交门户/u.test(error.message)) throw error;
          reusePublication = false;
        }
      }
      if (reusePublication) {
        // Capture already verified the new frozen source/index bindings. The
        // final commit still checks unchanged output identities and repairs
        // missing files. Reuse does not weaken either of those gates.
        next.collections[c.id] = currentCollectionQuality(
          {
            ...before,
            input: c.input,
            inputFields: c.inputFields,
            sharedOutputs: c.docs.length ? sharedResources.outputs : {},
            gates: collectionGates(c),
            contextCoverageBypass,
          },
          c,
          commentPolicy,
          options.commentReview,
          keys.titles,
        );
        retainedPublications.add(c.id);
        continue;
      }
      // The document key uses immutable semantic refs/runtime, not physical
      // navigation root locations. Materialize them under the final grant.
      symbolPreparations.push({ collection: c, symbolRuntime });
      const symbolRootOutputs = {};
      for (const d of c.docs) {
        const documentSymbols = documentSymbolInput(c.symbols, `${d.id}.md`);
        const priorRoots = Object.values(documentSymbols?.projects ?? {}).map((project) => ({
          index: project.ref,
          location:
            previous?.navigationDelivery?.version === 2
              ? previous.navigationDelivery.roots?.[project.ref.hash]
              : undefined,
        }));
        const symbolRecordRoots = priorRoots.every((root) => root.location) ? priorRoots : undefined;
        const relative = `${c.id}/${d.id}.html`;
        // Inventory changes prompt reconsideration, not unconditional rendering.
        // These are the actual frontend, page, resource and navigation inputs.
        const taskInput = documentTaskIdentity({
          ...d,
          scope: taskScope,
          collection: c.id,
          navigation: c.navigation?.[d.id],
          symbolKey: documentSymbols?.key ?? null,
          imageKey: documentImages.get(d),
        });
        const key = documentDeliveryKey(taskInput, browserBindings);
        if (
          !options.force &&
          before?.docs?.[d.id]?.key === key &&
          (!options.developmentDemand || next.developmentDocuments[d.sourcePath]) &&
          (deferOutputCheck ||
            (await outputsValid(dist, before.docs[d.id].outputs, previous?.stats, options.verify === "full")))
        ) {
          docs[d.id] = {
            ...before.docs[d.id],
            titleKey: keys.titles,
            bodyInputKey: bodyInputKeys.get(d),
            authoredCodeKey: d.authoredCodeKey,
            quality: documentQualityForTask({
              ...d,
              commentReview: options.commentReview,
            }),
          };
          continue;
        }
        docs[d.id] = {
          key,
          taskInput,
          bodyInputKey: bodyInputKeys.get(d),
          sourceHash: d.hash,
          authoredCodeKey: d.authoredCodeKey,
          quality: documentQualityForTask({
            ...d,
            commentReview: options.commentReview,
          }),
          outputs: {},
          symbolOutputs: {},
          title: d.title,
          titleKey: keys.titles,
        };
        // A persistent session has already verified this committed generation.
        // Unchanged immutable page payloads may retain those output references
        // during a local edit; new payloads still enter the CAS normally.
        const trustedPayloads =
          retainedWorkers &&
          !options.force &&
          options.verify !== "full" &&
          trustedOutputGeneration === previous?.generation
            ? selectCommittedPagePayloads(before?.docs?.[d.id]?.outputs, relative)
            : null;
        jobs.push({
          ...d,
          documentAlgorithms: algorithms,
          preferredInput: keyOf("document-syntax", d.documentPath ?? d.sourcePath),
          sourceEdit: documentEdits.get(d.sourcePath),
          syntaxBaseDigest: before?.docs?.[d.id]?.sourceHash,
          previousDocumentArtifact: before?.docs?.[d.id]?.documentArtifact,
          previousPage: before?.docs?.[d.id]?.pageTemplate
            ? {
                sourceHash: before.docs[d.id].sourceHash,
                documentArtifact: before.docs[d.id].documentArtifact,
                documentModelKey: before.docs[d.id].documentModelKey,
                articleDelivery: before.docs[d.id].articleDelivery,
                pageTemplate: before.docs[d.id].pageTemplate,
                search: before.docs[d.id].search,
              }
            : null,
          previousCommandInputs: previous?.commandInputs,
          previousArticleSearch: before?.docs?.[d.id]?.articleSearch,
          previousSearchBody: before?.docs?.[d.id]?.search?.body ?? null,
          md: d.md ?? snapshot.bytes.get(d.sourcePath)?.toString("utf8"),
          collection: c.id,
          taskScope,
          browserBindings,
          pipeline: c.pipeline,
          minimap: minimapEnabled(c.config),
          mapDelivery,
          identity: c.identity,
          chapters,
          searchIncludeInSite: c.search.includeInSite,
          navigation: c.navigation?.[d.id],
          output: path.join(stage, relative),
          relative,
          trustedPayloads,
          imageKey: documentImages.get(d),
          symbolKey: documentSymbols?.key ?? null,
          symbolRuntime,
          symbolStyles: (await monacoAssetsLoad).styles,
          symbolRecordRoots,
          symbols: documentSymbols,
          revision: {
            sourceRoot: path.join(source, c.id),
            revisions: c.revisions,
            defaultBranch: projectConfig.collections.defaultBranch,
            commitAbbrevLen: projectConfig.collections.commitAbbrevLen,
          },
          commentReview: options.commentReview,
        });
      }
      next.collections[c.id] = {
        input: c.input,
        mapDelivery,
        inputFields: c.inputFields,
        sharedOutputs: c.docs.length ? sharedResources.outputs : {},
        commentPolicy,
        publicationKey,
        browserBindings,
        docs,
        outputs: {},
        pipeline: c.pipeline,
        includeInSite: c.search.includeInSite,
        searchAlgorithmKey: keys.search,
        symbolKey: c.symbols?.key ?? null,
        symbolRuntime,
        symbolRootOutputs,
        gates: collectionGates(c),
        contextCoverageBypass,
      };
      /* 只有门户集合需要：下次构建据此判断章节结构动没动。别的集合不写这个字段，
         状态保持原样，免得与门户无关的一次改动也去翻它们的 markdown。 */
      if (portalSystemIds.has(c.id)) next.collections[c.id].portalOutline = await portalOutlines.keyFor(c.id);
      if (collectionFrontier) for (const job of jobs) if (job.collection === c.id) enqueueBody(job);
    }
    const needIntro = Boolean(
      introConfig &&
      (rootPlan.changes.intro || (portalChanged && !previous?.root?.outputs?.[introConfig.output])),
    );
    const introHash = needIntro ? await snapshot.hash(path.join(source, introConfig.source)) : null;
    if (needIntro) {
      if (partial) await checkIntroContext();
      // A fresh scoped collection can create the portal's intro too. Its
      // existing formal audit is required for both rendering and the receipt.
      if (!introAudit) {
        introAudit = await auditIntro();
        introInput = keyOf(
          "intro-delivery/1",
          keys.collection,
          introAudit.inputDigest,
          imageKey,
          identityFor(""),
          mapDelivery,
        );
      }
      const md = await snapshot.text(path.join(source, introConfig.source));
      jobs.push({
        id: introConfig.output.slice(0, -".html".length),
        mapDelivery,
        authoredAudit: introAudit,
        qualityAlgorithm: keys.authoredCode,
        collection: "",
        pipeline: "document",
        // 介绍页不属于任何集合，用站点自己那份身份。
        identity: identityFor(""),
        md,
        hash: introHash,
        bytes: Buffer.byteLength(md),
        sourcePath: path.join(source, introConfig.source),
        ...(restrictIntroImages ? { imageRoot: source } : {}),
        documentPath: path.posix.join("/__docs__", projectConfig.site.srcRoot, introConfig.source),
        chapters: [],
        imageKey,
        searchIncludeInSite: false,
        revision: {},
        commentReview: options.commentReview,
        relative: introConfig.output,
        output: path.join(stage, introConfig.output),
        memoryBytes: 128 * 2 ** 20 + Buffer.byteLength(md) * 320,
      });
    }
    if (collectionFrontier) {
      for (const job of jobs) if (!job.collection) enqueueBody(job);
      jobs.sort((left, right) => left.diagnosticOrder - right.diagnosticOrder);
      await finishCapture();
      next.collections = Object.fromEntries(
        captured.map((collection) => [collection.id, next.collections[collection.id]]),
      );
      const collectionOrder = new Map(captured.map((collection, index) => [collection.id, index]));
      symbolPreparations.sort(
        (left, right) => collectionOrder.get(left.collection.id) - collectionOrder.get(right.collection.id),
      );
    }
    if (options.developmentDemand) {
      const live = new Set(
        captured.flatMap((collection) => collection.docs.map((document) => document.sourcePath)),
      );
      for (const file of Object.keys(next.developmentDocuments))
        if (!live.has(file) && selected.some((id) => file.startsWith(path.join(source, id) + path.sep)))
          delete next.developmentDocuments[file];
    }
    // Only executable jobs need a wave; reused documents keep their resident
    // R but do not nominate their historical peak as new work. Final execution
    // mode follows the granted plan below, so admission covers either eligible
    // serial or graph peak without treating V8 capacity as idle residency.
    const productionDocuments = jobs.map((job) => ({
      bytes: job.bytes,
      preferredInput: job.preferredInput,
      inputOverheadBytes: savedDocumentEditCharge(job.sourceEdit),
    }));
    const productionTasks = jobs.map((job, index) => {
      if (!job.collection)
        return {
          memoryBytes: job.memoryBytes,
          preferredInput: job.preferredInput,
        };
      const options = {
        inputOverheadBytes: productionDocuments[index].inputOverheadBytes,
        highlightLanes: Number(process.env.AIRI_COMPILER_HIGHLIGHT_LANES ?? 2),
      };
      const serial = documentResources(job.bytes, requestedPlan, {
        ...options,
        taskGraph: false,
        incrementalSyntax: Boolean(retainedWorkers),
      });
      const graph = passes.taskGraph
        ? documentResources(job.bytes, requestedPlan, {
            ...options,
            taskGraph: true,
            incrementalSyntax: false,
          })
        : serial;
      return {
        ...serial,
        memoryBytes: Math.max(serial.memoryBytes, graph.memoryBytes),
        preferredInput: job.preferredInput,
      };
    });
    const documentMemoryMinimum = retainedWorkers
      ? retainedWorkers.minimumBytesFor(productionTasks, {
          baseBytes: 512 * 2 ** 20,
        })
      : artifactMinimumBytes([], productionTasks, { baseBytes: 512 * 2 ** 20 });
    if (!collectionFrontier)
      await productionBudget(
        documentMemoryMinimum,
        Math.min(
          requestedPlan.memoryBytes,
          Math.max(
            documentMemoryMinimum,
            productionWorkloadBudget(requestedPlan, productionDocuments, {
              minimumBytes: captureMinimum,
              retainedBytes: retainedWorkers?.reservedBytes ?? 0,
              workerCache: retainedWorkers,
            }),
          ),
        ),
        { refresh: true },
      );
    const runningSources = new Set(jobs.map((job) => job.sourcePath));
    const dirtyJobDocuments = dirtyDocuments.filter((document) => runningSources.has(document.sourcePath));
    console.log(
      `[compiler] ${partial ? "partial" : "full"}: ${selected.join(", ")}; profile=${plan.profile}; workers=${plan.workers}; memory=${(plan.memoryBytes / 2 ** 30).toFixed(1)}GiB`,
    );
    const graphDocumentBytes = jobs.reduce(
      (maximum, job) =>
        Math.max(
          maximum,
          job.collection
            ? documentResources(job.bytes, plan, {
                taskGraph: true,
                inputOverheadBytes: savedDocumentEditCharge(job.sourceEdit),
              }).memoryBytes
            : job.memoryBytes,
        ),
      0,
    );
    const graphBudget = passes.taskGraph
      ? taskGraphBudget(plan, {
          minimumDocumentBytes: graphDocumentBytes,
          executionPasses: passes,
        })
      : null;
    const execution = documentExecutionMode({
      enabled: passes.taskGraph,
      graphBudget,
      retained: retainedWorkers,
      previous,
      force: options.force,
      dirtyDocuments: dirtyJobDocuments,
      jobs,
      runtimeChanged: Boolean(
        retainedWorkers?.key &&
        retainedWorkers.key !==
          new URL("./render-worker.mjs", import.meta.url).href + "\n" + keys.workerRuntime,
      ),
    });
    const taskGraph = execution.taskGraph;
    diagnostic.execution = {
      ...execution,
      dirtyBodies: dirtyJobDocuments.length,
      grantedWorkers: plan.workers,
      grantedMemoryBytes: plan.memoryBytes,
      graphBudget,
    };
    const incrementalSyntax = Boolean(retainedWorkers) && !taskGraph;
    // The production grant can still be too small for the cold task graph.
    if (incrementalSyntax) admittedSyntax?.clear();
    if (taskGraph && retainedWorkers && !collectionFrontier) {
      await retainedWorkers.clear();
      setPhaseBudget();
    }
    const setupOverlap = taskGraph && passes.setupPipeline;
    if (taskGraph) await ensureBuildTaskGraph(graphDocumentBytes);

    for (const job of jobs)
      if (job.collection)
        Object.assign(
          job,
          documentResources(job.bytes, plan, {
            inputOverheadBytes: savedDocumentEditCharge(job.sourceEdit),
            taskGraph,
            blockFrontend: passes.blockFrontend,
            blockAll: passes.blockAll || Boolean(options.developmentDemand),
            incrementalSyntax,
            highlightLanes: Number(process.env.AIRI_COMPILER_HIGHLIGHT_LANES ?? 2),
          }),
        );
    const hasNavigationRecords =
      Boolean(previous?.navigationDelivery) ||
      symbolPreparations.some(
        ({ collection, symbolRuntime }) => symbolRuntime && navigationRootsOf(collection).length,
      );
    const navigationMemoryBytes = setupOverlap
      ? buildTaskGraph.navigationMemoryBytes
      : Math.max(1, plan.memoryBytes - (retainedWorkers?.reservedBytes ?? 0));
    const indexReadCacheBytes = previous?.navigationDelivery?.inventory
      ? navigationIndexReadBudget(navigationMemoryBytes)
      : 0;
    // The original coordinator quote covers the default cache. Charge any
    // larger retained-tree cache before allocating the edge reader lanes.
    const extraNavigationCacheBytes = Math.max(0, indexReadCacheBytes - NAVIGATION_INDEX_DEFAULT_CACHE_BYTES);
    const navigationCoordinatorBytes = 256 * 2 ** 20 + extraNavigationCacheBytes;
    const navigationWorkers = hasNavigationRecords
      ? navigationWorkerCount({
          workers: setupOverlap ? buildTaskGraph.graph.workers : plan.workers,
          io: plan.io,
          memoryBytes: Math.max(1, navigationMemoryBytes - extraNavigationCacheBytes),
          limit:
            process.env.AIRI_COMPILER_NAVIGATION_WORKERS === undefined
              ? undefined
              : Number(process.env.AIRI_COMPILER_NAVIGATION_WORKERS),
        })
      : 1;
    // A missing prior inventory requires every source to be authenticated.
    // Exchange at most two worker charges for a fixed one-read handoff arena;
    // keep at least two existing lanes on smaller grants, and leave warm
    // incremental paths unchanged. No extra bytes enter the original lease.
    const navigationCaptureLanes = previous?.navigationDelivery?.inventory
      ? 0
      : Math.min(2, Math.max(0, navigationWorkers - 2));
    const navigationCaptureBytes = navigationCaptureLanes * NAVIGATION_WORKER_BYTES;
    const navigationDynamicCpu =
      setupOverlap && buildTaskGraph.graph.workers > 1 && navigationWorkers - navigationCaptureLanes > 1;
    // A first inventory feeds the record packer and holds its parent memory
    // lease until the handoff. Admit both stages alongside page regions so a
    // full queue of page leaves cannot defer the entire chain to the end.
    const navigationTier = navigationCaptureBytes ? 2 : 0;
    let navigationCpuSequence = 0;
    navigationGraph = new ParallelNavigationGraph(symbolCache, {
      workers: navigationWorkers - navigationCaptureLanes,
      captureBytes: navigationCaptureBytes,
      ...(navigationDynamicCpu
        ? {
            signal,
            runCpu: (execute, operation) =>
              symbolRootLease.runCpu(
                {
                  id: "symbols:cpu:" + operation.kind + ":" + navigationCpuSequence++,
                  // Heap/raw/control state remains in this exact live parent lease.
                  priority: 0,
                  tier: navigationTier,
                  order: operation.lane,
                },
                execute,
              ),
          }
        : {}),
    });
    symbolCounters.symbolSourceCaptureQuotaBytes = navigationCaptureBytes;
    symbolCounters.symbolSourceCaptureReleasedLanes = navigationCaptureLanes;
    const symbolRootMemoryBytes =
      setupOverlap && hasNavigationRecords
        ? navigationGraph.lanes === 1
          ? Math.min(navigationCoordinatorBytes, buildTaskGraph.graph.memoryBytes)
          : navigationGraph.lanes * NAVIGATION_WORKER_BYTES +
            navigationCaptureBytes +
            navigationCoordinatorBytes
        : 0;
    let symbolRootLease, recordExecution;
    const symbolDelivery = createNavigationRecordDelivery({
      collections: captured,
      sharedCheckpoint:
        !options.force && options.verify !== "full" && !options.retryIndex && !options.repairMissingIndexes,
      previous,
      removed,
      store,
      graph: navigationGraph,
      counters: symbolCounters,
      proofs: preparedSymbolRoots,
      signal,
      checkpointExecution: () =>
        navigationDynamicCpu && symbolRootLease
          ? {
              workers: Math.min(navigationGraph.lanes, buildTaskGraph.graph.workers - 1),
              runCpu: (execute, order) =>
                symbolRootLease.runCpu({ id: "symbols:checkpoint:" + order, priority: 0, order }, execute),
            }
          : undefined,
      recordExecution: () => recordExecution,
      indexReadCacheBytes,
      onInventoryComplete: async (closedInventory) => {
        const started = performance.now();
        // Join all edge readers before exchanging their isolate quote for the
        // coordinator's input-sized inventory/owner/record working-set estimate.
        await navigationGraph.close();
        symbolCounters.symbolRecordNavigationRetirementMs = performance.now() - started;
        if (symbolRootLease) {
          await symbolRootLease.resizeCpu(1);
          signal?.throwIfAborted();
          let retainedBytes = symbolRootMemoryBytes;
          if (closedInventory) {
            const {
              members,
              edges,
              ownerCount,
              concurrency,
              maxPayloadBytes,
              maxIncoming = edges,
            } = closedInventory;
            // Closed refs have two 64-byte hashes and bytes<=262144. A row
            // needs <=211 ASCII bytes before edges; 71 covers its tree key.
            const inventoryBytes = 282 * members + 165 * edges;
            const typedBytes =
              4 * (members + 1) + 4 * edges + 4 * members * Math.ceil(ownerCount / 32) + 5 * members;
            // Eight inventory sizes cover JS graph/maps, raw+inline tree
            // edits and one group's catalog/location mutations. The complete
            // IO reorder window and pack flush buffers are charged separately.
            const ioBytes =
              concurrency * 4 * Math.max(NAVIGATION_RECORD_MAX_WIRE_BYTES, maxPayloadBytes) +
              8 * NAVIGATION_RECORD_MAX_PACK_BYTES;
            // The private owner frontier bootstraps sparse incoming counts,
            // reverse adjacency and heights from the accepted cold masks.
            // Metadata edits are bounded by encoded bytes plus one row;
            // observed maxIncoming bounds that row's parent list exactly.
            const ownershipBootstrapBytes =
              4 * (members * (ownerCount + 5) + edges + 1) +
              8 * (NAVIGATION_OWNERSHIP_BOOTSTRAP_BATCH_BYTES + 48 + 24 * ownerCount + 67 * maxIncoming) +
              64 * 2 ** 20;
            const modeledBytes =
              navigationCaptureBytes +
              8 * inventoryBytes +
              64 * members +
              typedBytes +
              ioBytes +
              ownershipBootstrapBytes +
              256 * 2 ** 20;
            // This transition only returns an existing grant. A larger model
            // keeps the old quote; it never borrows unadmitted host memory.
            const recordCapacity = previous?.navigationDelivery
              ? 0
              : Math.max(
                  0,
                  Math.min(
                    plan.hardware?.physical ?? plan.workers,
                    plan.workers - 1,
                    Math.floor((symbolRootMemoryBytes - modeledBytes) / NAVIGATION_RECORD_WORKER_BYTES),
                  ),
                );
            const recordWorkers = recordCapacity > 1 ? recordCapacity : 0;
            retainedBytes = Math.min(
              symbolRootMemoryBytes,
              modeledBytes + recordWorkers * NAVIGATION_RECORD_WORKER_BYTES,
            );
            if (recordWorkers > 1)
              recordExecution = {
                workers: recordWorkers,
                runCpu: (execute, order) =>
                  symbolRootLease.runCpu(
                    { id: "symbols:record:" + order, priority: 0, tier: navigationTier, order },
                    execute,
                  ),
                onClosed: () => {
                  symbolRootLease.releaseMemory(modeledBytes);
                  symbolCounters.symbolRecordWorkerReleasedBytes =
                    recordWorkers * NAVIGATION_RECORD_WORKER_BYTES;
                  symbolCounters.symbolRecordWorkerRetiredAtMs = performance.now();
                },
              };
            if (retainedBytes < symbolRootMemoryBytes) symbolRootLease.releaseMemory(retainedBytes);
            symbolCounters.symbolRecordPlannerMembers = members;
            symbolCounters.symbolRecordPlannerEdges = edges;
            symbolCounters.symbolRecordPlannerMaxPayloadBytes = maxPayloadBytes;
            symbolCounters.symbolRecordPlannerModeledBytes = modeledBytes;
            symbolCounters.symbolRecordWorkerReservedBytes = recordWorkers * NAVIGATION_RECORD_WORKER_BYTES;
          }
          symbolRootLease.allowDocumentBackfill();
          symbolCounters.symbolRecordPlannerCpuSlots = 1;
          symbolCounters.symbolRecordPlannerRetainedBytes = retainedBytes;
          symbolCounters.symbolRecordPlannerReleasedBytes = symbolRootMemoryBytes - retainedBytes;
          symbolCounters.symbolRecordPlannerTransitionAtMs = performance.now();
        }
      },
    });
    for (const { collection: c, symbolRuntime } of symbolPreparations) {
      const prepareRoot = async () => {
        try {
          const outputs = await symbolDelivery.prepare(
            c,
            symbolRuntime,
            symbolClosures.get("runtime:monaco"),
          );
          nativeBodyClosure?.navigationReady(c, outputs);
          return outputs;
        } catch (error) {
          nativeBodyClosure?.fail(error);
          throw error;
        }
      };
      if (setupOverlap && hasNavigationRecords) {
        const gate = Promise.withResolvers();
        gate.promise.catch(() => {});
        symbolRoots.set(c.id, gate.promise);
        symbolTasks.push(async () => {
          try {
            const value = await prepareRoot();
            gate.resolve(value);
            return value;
          } catch (error) {
            gate.reject(error);
            throw error;
          }
        });
      } else next.collections[c.id].symbolRootOutputs = await prepareRoot();
    }
    // Start the longest estimated document paths first. Result indices still
    // belong to this job array; published document order remains corpus order.
    if (!collectionFrontier)
      for (let index = 0; index < jobs.length; index++) jobs[index].diagnosticOrder = index;
    if (!collectionFrontier && (taskGraph || !retainedWorkers?.reservedBytes))
      jobs.sort((a, b) => b.memoryBytes - a.memoryBytes);
    if (setupOverlap && hasNavigationRecords)
      symbolCompletion = buildTaskGraph.graph.run(
        {
          id: "symbols:roots",
          cpu: navigationDynamicCpu ? 1 : navigationGraph.lanes,
          memoryBytes: symbolRootMemoryBytes,
          priority: 10000,
          order: -1,
        },
        async (lease) => {
          symbolRootLease = lease;
          let symbolFailure;
          try {
            // Keep the complete NAV memory owner while worker compute windows
            // enter ordinary CPU admission independently of filesystem waits.
            lease.allowDocumentBackfill();
            await settledResults(symbolTasks.map((run) => run()));
          } catch (error) {
            symbolFailure = error;
            buildTaskGraph.graph.stop(error);
            throw error;
          } finally {
            try {
              await finishWithCleanup(symbolFailure, [() => navigationGraph.releaseRecordSource()]);
            } finally {
              symbolRootLease = undefined;
            }
          }
        },
      );
    else await navigationGraph.close();
    symbolCounters.symbolClosureWorkers = navigationGraph.stats.workersStarted;
    symbolCounters.symbolClosureWorkerMessages = navigationGraph.stats.workerMessages;
    symbolCounters.symbolClosureWorkerElapsedMs = navigationGraph.stats.workerElapsedMs;
    symbolCounters.symbolClosurePeakReservedBytes = navigationGraph.stats.peakReservedBytes;
    const producePortal = async () => {
      let outputs;
      let portalKey = previous?.root?.portalKey ?? null;
      let portalBuilt = 0;
      if (portalChanged) {
        for (const system of projectConfig.site.portal.systems) {
          const collection = next.collections[system.collection];
          if (collection && !collection.docs[system.entry.replace(/\.md$/, "")])
            throw Error(
              `portal entry missing from committed collection: ${system.collection}/${system.entry}`,
            );
        }
        const systems = projectConfig.site.portal.systems
          .filter((s) => next.collections[s.collection])
          .map((s) => ({
            ...s,
            entryId: s.entry.replace(/\.md$/, ""),
            entryUrl: `./${s.collection}/${s.entry.replace(/\.md$/, ".html")}`,
            documents: Object.entries(next.collections[s.collection].docs)
              .map(([id, d]) => ({
                id,
                title: d.title,
                url: `./${s.collection}/${id}.html`,
              }))
              .sort((a, b) => a.id.localeCompare(b.id, "zh-Hans-CN", { numeric: true })),
          }));
        const intro = introConfig
          ? {
              id: introConfig.output.replace(/\.html$/, ""),
              title: introConfig.title,
              url: `./${introConfig.output}`,
            }
          : undefined;
        /* 门户树只认挂载集合里的文档：先把要出树的那几份大纲读齐，投影缺一篇就是
           构建期的漏配。 */
        const retainedCollections = new Set(
          systems
            .map((system) => system.collection)
            // A selected collection previously missing from the PRE portal
            // can supply its outline from the captured source in this build.
            .filter((id) => !(previewScope?.has(id) && !previousPortalEntries.has(id)))
            .filter((id) => retainedPublications.has(id) || !pending.some((c) => c.id === id)),
        );
        const retainedProjection = retainedCollections.size ? await previousPortalProjection() : undefined;
        await portalOutlines.prepare(systems, {
          retainedCollections,
          retainedProjection,
        });
        // The portal consumes titles, entry URLs, the chapter structure behind its
        // tree, and its own source/toolchain — not every paragraph in a system
        // collection. Stop propagation when that projection is unchanged, while
        // keeping the committed HTML byte.
        portalKey = keyOf(
          "portal-output/v2",
          systems,
          intro,
          projectConfig.site.portal.version,
          keys.portal,
          /* 与 portalNeedsRender 同源的判据：章节结构变了，门户输出就不是同一份。 */
          systems.map((system) => next.collections[system.collection].portalOutline),
        );
        const portalMustRender =
          rootPlan.changes.portal ||
          previous?.root?.portalKey !== portalKey ||
          !previous?.root?.outputs?.[projectConfig.site.portal.output];
        if (portalMustRender && !portalNeedsRender)
          throw Error("portal projection changed after client preflight");
        if (portalMustRender) {
          portalBuilt++;
          outputs = await publishPortal({
            site,
            store,
            artifacts,
            renderPortal,
            systems,
            treeProjection: portalTreeProjection(systems, (collection, id) =>
              portalOutlines.outlineFor(collection, id),
            ),
            intro,
            version: projectConfig.site.portal.version,
            output: projectConfig.site.portal.output,
          });
        }
      }
      return { key: portalKey, built: portalBuilt, outputs };
    };
    // All inputs of these root producers are closed by setup. They do not
    // depend on page rendering or collection search. The same graph reserves
    // their actual work; smaller execution plans execute at the later join.
    const rootSpans = [];
    const submitRootProducers = [];
    const rootProducer = (name, needed, memoryBytes, produce) => {
      const span = { producer: name, readyAtMs: performance.now() - start };
      const execute = async () => {
        signal?.throwIfAborted();
        span.startedAtMs = performance.now() - start;
        span.startedStage = diagnostic.stage;
        try {
          return await produce();
        } finally {
          span.finishedAtMs = performance.now() - start;
        }
      };
      const graph = needed && buildTaskGraph?.graph;
      const early = graph && memoryBytes <= graph.memoryBytes;
      if (needed) rootSpans.push(span);
      let result = null;
      if (early)
        submitRootProducers.push(
          () => (result ??= graph.run({ id: "root:" + name, cpu: 1, memoryBytes, order: -1 }, execute)),
        );
      return () => (result ??= execute());
    };
    const takeRootPortal = rootProducer("portal", portalChanged, 512 * 2 ** 20, producePortal);
    await releaseDisk.check();
    // Serial NAV preparation can retain coordinator data after the original
    // production quote. Re-measure that residency before partitioning render
    // and index budgets; the already-selected execution policy stays fixed.
    let serialRenderMinimum = 0;
    if (!taskGraph && jobs.length) {
      serialRenderMinimum = retainedWorkers
        ? retainedWorkers.minimumBytesFor(jobs, { baseBytes: 512 * 2 ** 20 })
        : artifactMinimumBytes([], jobs, { baseBytes: 512 * 2 ** 20 });
      memoryCounters.hostMemoryRenderMinimumBytes = serialRenderMinimum;
      memoryCounters.hostMemoryRenderBudgetBeforeRefreshBytes = plan.memoryBytes;
      if (serialRenderMinimum > plan.memoryBytes) {
        const started = performance.now();
        await retainedHostMemory.resize(
          Math.min(
            requestedPlan.memoryBytes,
            Math.max(
              retainedHostMemory.bytes,
              serialRenderMinimum,
              productionWorkloadBudget(requestedPlan, productionDocuments, {
                minimumBytes: captureMinimum,
                retainedBytes: retainedWorkers?.reservedBytes ?? 0,
                workerCache: retainedWorkers,
              }),
            ),
          ),
          {
            minimum: Math.min(requestedPlan.memoryBytes, serialRenderMinimum),
            signal,
          },
        );
        // Only increase the memory envelope. In particular, do not re-select
        // taskGraph/passes, CPU lanes or document quotes after NAV has run.
        plan = { ...plan, memoryBytes: retainedHostMemory.bytes };
        setPhaseBudget();
        memoryCounters.hostMemoryProductionBytes = retainedHostMemory.bytes;
        diagnostic.execution.grantedMemoryBytes = plan.memoryBytes;
        timings["render.hostMemoryAdmission"] =
          (timings["render.hostMemoryAdmission"] ?? 0) + performance.now() - started;
      }
    }
    detail("setup.jobs");
    phase("setup");
    currentPhase.update({
      total: jobs.length,
      completed: renderedCount,
      highlighted,
      reusedCode,
      unit: "文档",
    });
    diagnostic.stage = "render";
    // In speed mode, reserve one bounded lane for collection indexing while
    // other collections are still rendering. The two plans partition the same
    // machine budget; scheduling never changes the semantic cache keys.
    const candidateIndexMemory = Math.min(16 * 2 ** 30, Math.floor(plan.memoryBytes / 4));
    const overlapIndex =
      !taskGraph &&
      pending.length > 1 &&
      plan.workers >= 8 &&
      plan.memoryBytes >= 32 * 2 ** 30 &&
      plan.memoryBytes - candidateIndexMemory >= serialRenderMinimum;
    const indexCpu = overlapIndex ? Math.min(6, Math.floor(plan.workers / 3)) : 0;
    const indexMemory = overlapIndex ? candidateIndexMemory : 0;
    const renderPlan = overlapIndex
      ? {
          ...plan,
          workers: plan.workers - indexCpu,
          memoryBytes: plan.memoryBytes - indexMemory,
        }
      : plan;
    const indexPlan = overlapIndex
      ? {
          ...plan,
          workers: indexCpu,
          memoryBytes: indexMemory,
          compression: Math.min(plan.compression, indexCpu),
          searchTextOverlap: false,
        }
      : plan;
    const pipelineAbort = new AbortController();
    const pipelineSignal =
      overlapIndex || (taskGraph && passes.indexWorkers)
        ? AbortSignal.any([pipelineAbort.signal, ...(signal ? [signal] : [])])
        : signal;
    const isolatedSearch = buildTaskGraph && passes.indexWorkers && buildTaskGraph.graph.workers >= 4;
    const searchSlots = Math.min(
      buildTaskGraph?.graph.workers ?? plan.workers,
      Math.max(2, Math.floor((plan.workers - 1) / 2)),
    );
    const searchMemory = Math.min(
      16 * 2 ** 30,
      Math.floor(plan.memoryBytes / 4),
      buildTaskGraph?.graph.memoryBytes ?? plan.memoryBytes,
    );
    if (isolatedSearch) {
      const { SearchBuildPool } = await import("./search/workers/search-build-pool.mjs");
      searchBuildPool = new SearchBuildPool(
        {
          ...plan,
          workers: searchSlots - 1,
          compression: Math.min(plan.compression, searchSlots - 1),
          io: Math.max(1, Math.floor(plan.io / 2)),
          memoryBytes: searchMemory,
          searchTextOverlap: false,
        },
        passes.elasticIndex ? { limit: plan.workers - 1, retainIdle: false } : {},
      );
    }
    // Only a missing collection receipt guarantees the full producer. Hot
    // overlays do not pay for speculative tokenization they cannot consume.
    if (isolatedSearch && passes.elasticIndex) {
      const eligible = pending.filter(
        (c) => !previous?.collections?.[c.id] && !retainedPublications.has(c.id),
      );
      if (eligible.length) {
        const { SearchDocumentPreparation } =
          await import("./search/workers/search-document-preparation.mjs");
        searchDocumentPreparation = new SearchDocumentPreparation({
          graph: buildTaskGraph.graph,
          leaves: buildTaskGraph.leaves,
          cacheRoot: cache,
          algorithmKey: keys.search,
          plan,
          collections: eligible.map((c) => c.id),
          signal: pipelineSignal,
        });
      }
    }
    const runSearch = (input) => {
      if (!isolatedSearch) return buildSearchWithOverlays(input);
      const {
        signal: searchSignal,
        recoverProjection,
        resolveVersions,
        compressionCache: _cache,
        ...transfer
      } = input;
      const resources = passes.elasticIndex
        ? collectionSearchResources(plan, input.pageRefs, buildTaskGraph.graph)
        : { cpu: searchSlots, memoryBytes: searchMemory };
      const records = input.pageRefs.reduce((sum, ref) => sum + (ref.blockCount ?? 0), 0);
      const preparedAdmission = searchDocumentPreparation?.admission(
        input.collection,
        input.pageRefs,
        resources.memoryBytes,
      );
      return buildTaskGraph.graph.run(
        {
          id: "search:" + input.collection,
          cpu: passes.phaseIndex ? 1 : resources.cpu,
          memoryBytes: preparedAdmission ? 1 : resources.memoryBytes,
          ...(preparedAdmission ? { admission: preparedAdmission } : {}),
          priority: passes.elasticIndex ? Math.log2(1 + records) : 0,
          order: pending.findIndex((c) => c.id === input.collection),
        },
        async (lease) => {
          const prepared = lease.admission;
          try {
            return await searchBuildPool.run(
              {
                ...transfer,
                ...(prepared ? { preparedDocuments: prepared.values } : {}),
              },
              {
                signal: searchSignal,
                recoverProjection,
                resolveVersions,
                resourcePlan: resources.plan,
                changeCpu: passes.phaseIndex ? (cpu) => lease.resizeCpu(cpu) : undefined,
                onFailure: (error) => buildTaskGraph.graph.stop(error),
              },
            );
          } finally {
            prepared?.release();
          }
        },
      );
    };
    const searchCounters = { searchBodiesBuilt: 0, searchBodiesReused: 0 };
    const searchDeltaHints = new Map();
    const rememberSearchDelta = (job, result) => {
      if (!job.collection || !result.searchDelta) return;
      if (!searchDeltaHints.has(job.collection)) searchDeltaHints.set(job.collection, new Map());
      searchDeltaHints.get(job.collection).set(job.id, result.searchDelta);
    };
    let renderFinished = false;
    const indexSpans = [];
    const indexCollection = (c) =>
      inDiagnosticContext({ stage: "index", collection: c.id }, () => indexCollectionCore(c));
    const indexCollectionCore = async (c) => {
      pipelineSignal?.throwIfAborted();
      if (retainedPublications.has(c.id))
        return {
          id: c.id,
          outputs: next.collections[c.id].outputs,
          counts: { collectionPublicationsReused: 1 },
        };
      const span = { collection: c.id, startedAtMs: performance.now() - start };
      indexSpans.push(span);
      if (!renderFinished)
        searchCounters.indexCollectionsStartedDuringRender =
          (searchCounters.indexCollectionsStartedDuringRender ?? 0) + 1;
      const directory = path.join(stage, c.id);
      await mkdir(directory, { recursive: true });
      const trusted = !options.force && options.verify !== "full";
      const delivered = (async () => {
        if (setupOverlap && hasNavigationRecords)
          next.collections[c.id].symbolRootOutputs = await symbolRoots.get(c.id);
        if (c.symbolDelivery) next.collections[c.id].symbolDelivery = c.symbolDelivery;
        const excerptSource = new NavigationGraph(symbolCache).store;
        await mapPool(c.docs, Math.min(ioConcurrency(), 4), async (document) => {
          const doc = next.collections[c.id].docs[document.id];
          const symbols = documentSymbolInput(c.symbols, document.id + ".md");
          const roots = Object.values(symbols?.projects ?? {}).map((project) => ({
            index: project.ref,
            location: c.symbolDelivery?.roots[project.ref.hash],
          }));
          if (roots.some((root) => !root.location))
            throw Error("missing navigation record root: " + c.id + "/" + document.id);
          const extras = closedNavigationExtras.has(doc.navigationExtras)
            ? { state: doc.navigationExtras, work: {} }
            : await prepareDocumentNavigationRecords({
                store,
                source: excerptSource,
                logicalOutputs: doc.symbolOutputs,
                externalRoots: roots,
                previous: previous?.collections?.[c.id]?.docs?.[document.id]?.navigationExtras,
                signal,
              });
          doc.navigationExtras = extras.state;
          for (const [key, value] of Object.entries(extras.work))
            symbolCounters[key] = (symbolCounters[key] ?? 0) + value;
          const deliveredRoots = [...roots, ...extras.state.roots];
          const contextKey = keyOf("navigation-record-page/1", navigationRecordRoots(deliveredRoots));
          const relative = c.id + "/" + document.id + ".html";
          if (doc.navigationPackContextsKey !== contextKey) {
            const result = await attachPageNavigationRecords({
              store,
              relative,
              outputs: doc.outputs,
              search: doc.search,
              roots: deliveredRoots,
            });
            doc.outputs = Object.freeze(result.outputs);
            doc.search = result.search;
            doc.navigationPackContextsKey = contextKey;
            for (const key of [
              "navigationPackPagesChanged",
              "navigationPackPagesReused",
              "navigationPackPageBytes",
            ])
              symbolCounters[key] = (symbolCounters[key] ?? 0) + (result[key] ?? 0);
          }
          await publicationPipeline?.ready({
            collection: c.id,
            outputs: doc.outputs,
            pageCurrent: relative + ".current.json",
          });
          // Preparation and publication own the same final HTML, including
          // public excerpt capabilities and its resulting version stamp.
          if (nativeCollectionPages.has(relative))
            await offerBody(relative, doc.outputs[relative], doc.outputs, [
              next.collections[c.id].symbolRootOutputs ?? {},
              doc.navigationExtras?.outputs ?? {},
            ]);
        });
      })();
      const prepareSymbols = async () => {
        await delivered;
        const symbolOutputs = await finalizeSymbolOutputs(
          c,
          next.collections[c.id],
          store,
          symbolCounters,
          trusted ? (previous?.collections?.[c.id]?.outputs ?? {}) : {},
          trusted,
          preparedSymbolRoots,
          signal,
          taskGraph,
          assets.symbolCommentsFile,
        );
        span.symbolsFinishedAtMs = performance.now() - start;
        return symbolOutputs;
      };
      const prepareSearch = async () => {
        // Existing authenticated body references are independent of NAV roots
        // and page freshness. Legacy projection recovery still reads the final
        // owned page, after its delivery writer has drained.
        if (c.docs.some((d) => !next.collections[c.id].docs[d.id].search)) await delivered;
        const pageRefs = [];
        for (const d of c.docs) {
          const doc = next.collections[c.id].docs[d.id];
          if (!doc.search) {
            // Migrate older receipts from their verified page/seed output, never
            // mistake a missing projection for an empty document.
            await stagedDocuments.materialize(doc.outputs);
            const page = processSearchFile(path.join(directory, d.id + ".html"), directory);
            doc.search = await saveSearchProjection(store, page, d.id);
            delete doc.searchProjection;
          }
          pageRefs.push(doc.search);
        }
        // The overlapping lane is serial, and the previous collection has
        // drained all compressors before this call. Reclaim idle render capacity
        // only at this boundary; never resize an active compression pool.
        if (overlapIndex && renderFinished) {
          setPhaseBudget();
          process.env.AIRI_COMPILER_RESOURCES = JSON.stringify({
            ...JSON.parse(process.env.AIRI_COMPILER_RESOURCES),
            searchTextOverlap: true,
          });
          searchCounters.indexCollectionsBorrowingIdleRenderBudget =
            (searchCounters.indexCollectionsBorrowingIdleRenderBudget ?? 0) + 1;
        }
        await searchDocumentPreparation?.seal(c.id, pageRefs);
        const result = await runSearch({
          collection: c.id,
          directory,
          indexFile: metadataFiles.indexFile,
          // Exact document batches give each generation its own public address.
          // Load the accepted search base through its old address, then emit
          // the overlay root and file mirror at the current one.
          previousIndexFile: previous?.publication?.documentBatch?.indexFile ?? metadataFiles.indexFile,
          pageRefs,
          deltaHints: searchDeltaHints.get(c.id),
          previous: previous?.collections?.[c.id],
          signal: pipelineSignal,
          recoverProjection: async (reference) => {
            if (!c.docs.some((doc) => doc.id === reference.relative))
              throw Error("unknown search projection document");
            await delivered;
            pipelineSignal?.throwIfAborted();
            await stagedDocuments.materialize(next.collections[c.id].docs[reference.relative].outputs);
            return processSearchFile(path.join(directory, reference.relative + ".html"), directory);
          },
          resolveVersions: async () => {
            await delivered;
            pipelineSignal?.throwIfAborted();
            return c.docs.map((d) => [d.id, next.collections[c.id].docs[d.id].search.version]);
          },
          cacheRoot: cache,
          algorithmKey: keys.search,
          force: options.force,
          compressionCache: retainedSearchCompression,
        });
        span.searchFinishedAtMs = performance.now() - start;
        return result;
      };
      let symbolOutputs, searchResult;
      if (taskGraph) {
        const settled = await settledResults([prepareSymbols(), prepareSearch()]);
        // Both producers have drained before any stage can be removed. Error
        // precedence follows dependency order, never completion order.
        symbolOutputs = settled[0];
        searchResult = settled[1];
      } else {
        symbolOutputs = await prepareSymbols();
        searchResult = await prepareSearch();
      }
      const { outputs: searchOutputs, counts, references } = searchResult;
      const placedSearchOutputs = placeOutputManifest(searchOutputs, `${c.id}/${metadataFiles.indexFile}`);
      await publicationPipeline?.ready({
        collection: c.id,
        outputs: { ...symbolOutputs, ...placedSearchOutputs },
      });
      for (const reference of references) next.collections[c.id].docs[reference.relative].search = reference;
      // The root symbol closure dominates a collection's outputs and is the
      // same frozen object across resident builds; the merge copies it first
      // and the generation key reuses each unchanged part's key.
      const parts = [
        next.collections[c.id].symbolRootOutputs ?? {},
        sharedResources.outputs,
        ...Object.values(next.collections[c.id].docs).map((doc) => doc.outputs),
        ...Object.values(next.collections[c.id].docs).map(
          (doc) => doc.navigationExtras?.outputs ?? doc.symbolOutputs ?? {},
        ),
        symbolOutputs,
        placedSearchOutputs,
      ];
      const version = keyOf("collection-output-parts/v1", parts.map(outputsKey));
      let outputsIdentity = version;
      if (!documentScope) {
        const versionFile = `${c.id}/${metadataFiles.releaseFile}`;
        const releaseDigest = await store.put(
          JSON.stringify({
            version: projectConfig.site.portal.version,
            release: projectConfig.site.portal.release,
            contentDigest: version,
          }) + "\n",
        );
        parts.push({ [versionFile]: releaseDigest });
        outputsIdentity = keyOf(version, versionFile, releaseDigest);
      }
      const outputs = composeOutputManifests(...parts);
      outputKeys.set(outputs, outputsIdentity);
      span.finishedAtMs = performance.now() - start;
      return { id: c.id, counts, outputs };
    };
    // Store the precise dependency recipe on the very first compilation. This
    // avoids a second page rebuild solely to migrate from the conservative key.
    const rememberImageDependencies = (job, result) => {
      const doc = next.collections[job.collection].docs[job.id];
      job.frontKey = result.frontendKey ?? job.frontKey ?? keys.front;
      if (result.frontendDependencies) doc.frontendDependencies = result.frontendDependencies;
      const evidence = imageDependencyEvidence(job, job.frontKey, result.imageDependencies);
      if (!evidence) return;
      doc.imageDependencies = evidence;
      const images = documentResourceIdentity(
        job,
        documentImageKey(job, evidence, {
          frontKey: job.frontKey,
          hashes: imageHashMap,
          fallback: imageKey,
        }),
      );
      doc.taskInput = documentTaskIdentity({
        ...job,
        scope: job.taskScope,
        imageKey: images,
      });
      doc.key = documentDeliveryKey(doc.taskInput, job.browserBindings);
      doc.bodyInputKey = bodySchedulingKey(job, job.pipeline, job.symbolKey ?? null, images);
    };
    const remaining = new Map(pending.map((c) => [c.id, 0]));
    for (const job of jobs)
      if (job.collection) remaining.set(job.collection, remaining.get(job.collection) + 1);
    const earlyIndex = overlapIndex || Boolean(isolatedSearch);
    const ready = earlyIndex ? new Map(pending.map((c) => [c.id, Promise.withResolvers()])) : null;
    // Logical collection admission bounds projection/manifest buffers, not CPU.
    // Actual search CPU is leased independently from the shared task graph.
    const indexBudget = earlyIndex
      ? new WorkBudget({
          workers: overlapIndex ? 1 : passes.elasticIndex ? Math.max(1, pending.length) : 2,
          memoryBytes: overlapIndex ? indexMemory : passes.elasticIndex ? Math.max(1, pending.length) : 2,
        })
      : null;
    let indexFailure;
    const indexTasks = earlyIndex
      ? pending.map((c) =>
          ready
            .get(c.id)
            .promise.then(() => indexBudget.run(overlapIndex ? indexMemory : 1, () => indexCollection(c)))
            .catch((error) => {
              indexFailure ??= error;
              throw error;
            }),
        )
      : null;
    // Attach rejection handlers before a fast index can fail during rendering.
    const indexSettled = indexTasks && Promise.allSettled(indexTasks);
    if (ready) {
      for (const [id, count] of remaining) if (count === 0) ready.get(id).resolve();
      if (overlapIndex) process.env.AIRI_COMPILER_RESOURCES = JSON.stringify(indexPlan);
    }
    let rendered, poolCounters;
    const renderedContextKey = (job) =>
      job.symbolRecordRoots === undefined
        ? undefined
        : keyOf("navigation-record-page/1", navigationRecordRoots(job.symbolRecordRoots));
    const publishReady = async (jobIndex, result) => {
      if (!publicationPipeline) return;
      const job = jobs[jobIndex];
      let outputs = result.outputs;
      if (job.collection) {
        // The final excerpt capabilities can replace the HTML recovery snapshot
        // and its descriptor. Stream stable article chunks now; their exact
        // final recovery objects become ready at the delivery boundary above.
        const current = outputs[path.posix.basename(job.relative) + ".current.json"];
        if (current) {
          const control = JSON.parse(await store.get(current)),
            descriptor = JSON.parse(await store.get(control.delivery.digest));
          const deferred = new Set([control.delivery.file, descriptor.snapshot.file]);
          outputs = Object.fromEntries(Object.entries(outputs).filter(([name]) => !deferred.has(name)));
        }
      }
      await publicationPipeline.ready({
        collection: job.collection,
        outputs: placeOutputManifest(outputs, job.relative),
      });
    };
    const renderPool = taskGraph
      ? (await import("./execution/workers/graph-artifact-pool.mjs")).runGraphArtifactPool
      : runArtifactPool;
    try {
      // The graph adapter synchronously submits the entire sorted document
      // batch before its first await. Register independent root work afterwards
      // so it cannot consume memory before the largest document competes.
      const renderOptions = {
        signal: pipelineSignal,
        ...(buildTaskGraph ? { executor: buildTaskGraph } : {}),
        ...(searchDocumentPreparation
          ? {
              onSearchProjectionReady: (job, reference) =>
                searchDocumentPreparation.offer(job.collection, reference),
            }
          : {}),
        ...(!taskGraph
          ? {
              expandMemory: async (minimumRenderBytes) => {
                const minimum = minimumRenderBytes + indexMemory;
                if (minimum > requestedPlan.memoryBytes)
                  throw Error(
                    `artifact pool needs ${minimum} bytes including index workers; configured plan allows ${requestedPlan.memoryBytes} bytes`,
                  );
                const granted = await retainedHostMemory.resize(requestedPlan.memoryBytes, {
                  minimum,
                  signal: pipelineSignal,
                });
                plan = { ...plan, memoryBytes: granted };
                memoryCounters.hostMemoryProductionBytes = granted;
                diagnostic.execution.grantedMemoryBytes = granted;
                return granted - indexMemory;
              },
            }
          : {}),
        ...(retainedWorkers && !taskGraph
          ? { reuse: { cache: retainedWorkers, key: keys.workerRuntime } }
          : {}),
        ...{
          onResult: async (index, result) => {
            renderProgress(result);
            searchDocumentPreparation?.offer(jobs[index].collection, result.search);
            await nativeReady(jobs[index], result);
            await publishReady(index, result);
          },
        },
        ...(ready
          ? {
              onResult: async (jobIndex, result) => {
                renderProgress(result);
                searchDocumentPreparation?.offer(jobs[jobIndex].collection, result.search);
                await nativeReady(jobs[jobIndex], result);
                await publishReady(jobIndex, result);
                const job = jobs[jobIndex];
                if (!job.collection) return;
                const doc = next.collections[job.collection].docs[job.id];
                doc.outputs = Object.freeze(placeOutputManifest(result.outputs, job.relative));
                doc.symbolOutputs = Object.freeze(result.symbolOutputs);
                doc.search = result.search;
                doc.documentArtifact = result.documentArtifact;
                doc.documentModelKey = result.documentModelKey;
                doc.articleDelivery = result.articleDelivery;
                doc.pageTemplate = result.pageTemplate;
                doc.articleSearch = result.articleSearch;
                doc.sourceStatus = result.sourceStatus;
                if (result.navigationExtras) doc.navigationExtras = result.navigationExtras;
                doc.navigationPackContextsKey = result.navigationPackContextsKey ?? renderedContextKey(job);
                rememberImageDependencies(job, result);
                rememberSearchDelta(job, result);
                const left = remaining.get(job.collection) - 1;
                remaining.set(job.collection, left);
                if (left === 0) ready.get(job.collection).resolve();
              },
            }
          : {}),
      };
      const rendering = earlyBodySession
        ? earlyBodySession.finish().then(async (result) => {
            for (const [index, value] of result.results.entries()) {
              await nativeBodyClosure?.result(value);
              await renderOptions.onResult(index, value);
            }
            await nativeBodyClosure?.finish();
            return result;
          })
        : renderPool(
            documentWorkerUrl,
            jobs,
            renderPlan,
            bodyShared(renderPlan, incrementalSyntax),
            coordinator,
            renderOptions,
          );
      try {
        for (const submit of submitRootProducers) submit();
      } catch (error) {
        // A submission failure must not leave the already submitted document
        // group running while the enclosing build starts error cleanup.
        buildTaskGraph?.graph.stop(error);
        await Promise.allSettled([rendering]);
        throw error;
      }
      ({ results: rendered, counters: poolCounters } = await rendering);
    } catch (error) {
      if (ready) {
        for (const gate of ready.values()) gate.reject(error);
        await indexSettled;
      }
      const additional = ((await indexSettled) ?? [])
        .filter((item) => item.status === "rejected")
        .map((item) => item.reason)
        .filter((reason) => reason !== error);
      if (symbolCompletion) {
        try {
          await symbolCompletion;
        } catch (reason) {
          additional.push(reason);
        }
      }
      if (additional.length)
        throw new AggregateError([error, ...additional], error.message, {
          cause: error,
        });
      throw error;
    }
    if (symbolCompletion) {
      await symbolCompletion;
      symbolCounters.symbolClosureWorkers = navigationGraph.stats.workersStarted;
      symbolCounters.symbolClosureWorkerMessages = navigationGraph.stats.workerMessages;
      symbolCounters.symbolClosureWorkerElapsedMs = navigationGraph.stats.workerElapsedMs;
      symbolCounters.symbolClosurePeakReservedBytes = navigationGraph.stats.peakReservedBytes;
    }
    next.navigationDelivery = await symbolDelivery.state();
    for (const collection of pending)
      if (collection.symbolDelivery)
        next.collections[collection.id].symbolDelivery = collection.symbolDelivery;
    if (buildTaskGraph) await buildTaskGraph.leaves.close();
    renderFinished = true;
    if (options.developmentDemand) {
      const { captureDevelopmentDocument, captureDevelopmentBaseline } =
        await import("./development/development-documents.mjs");
      for (const [index, job] of jobs.entries()) {
        const assetBytes = {};
        for (const name of rendered[index].imageDependencies ?? []) {
          const file = path.resolve(path.dirname(job.sourcePath), name);
          const expected = imageHashMap.get(file);
          if (!expected) throw Error("undeclared development image dependency: " + file);
          const image = await snapshot.capture(file, true);
          if (image.hash !== expected) throw Error("development image changed during build: " + file);
          assetBytes[file] = image.bytes.toString("base64");
        }
        const reference = await captureDevelopmentDocument(store, {
          task: {
            ...job,
            assetBytes,
            symbolRecordRoots: Object.values(job.symbols?.projects ?? {}).map((project) => ({
              index: project.ref,
              location: next.collections[job.collection]?.symbolDelivery?.roots[project.ref.hash],
            })),
          },
          ...documentInputs,
        });
        if (reference)
          next.developmentDocuments[job.sourcePath] = await captureDevelopmentBaseline(
            store,
            reference,
            rendered[index].documentArtifact,
            rendered[index].articleDelivery,
            rendered[index].syntaxReference,
            rendered[index].pageTemplate,
          );
      }
    }
    await releaseDisk.check();
    phase("render");
    diagnostic.stage = "index";
    if (!ready) signal?.throwIfAborted();
    if (!ready)
      for (const [jobIndex, job] of jobs.entries()) {
        if (!job.collection) continue;
        next.collections[job.collection].docs[job.id].outputs = Object.freeze(
          placeOutputManifest(rendered[jobIndex].outputs, job.relative),
        );
        next.collections[job.collection].docs[job.id].symbolOutputs = Object.freeze(
          rendered[jobIndex].symbolOutputs,
        );
        next.collections[job.collection].docs[job.id].search = rendered[jobIndex].search;
        next.collections[job.collection].docs[job.id].documentArtifact = rendered[jobIndex].documentArtifact;
        next.collections[job.collection].docs[job.id].documentModelKey = rendered[jobIndex].documentModelKey;
        next.collections[job.collection].docs[job.id].articleDelivery = rendered[jobIndex].articleDelivery;
        next.collections[job.collection].docs[job.id].pageTemplate = rendered[jobIndex].pageTemplate;
        next.collections[job.collection].docs[job.id].articleSearch = rendered[jobIndex].articleSearch;
        next.collections[job.collection].docs[job.id].sourceStatus = rendered[jobIndex].sourceStatus;
        if (rendered[jobIndex].navigationExtras)
          next.collections[job.collection].docs[job.id].navigationExtras =
            rendered[jobIndex].navigationExtras;
        next.collections[job.collection].docs[job.id].navigationPackContextsKey =
          rendered[jobIndex].navigationPackContextsKey ?? renderedContextKey(job);
        rememberImageDependencies(job, rendered[jobIndex]);
        rememberSearchDelta(job, rendered[jobIndex]);
      }
    // Collections have disjoint index inputs and output paths. Speed mode can
    // overlap their projection reads, JS assembly and native compression while
    // the shared compression budget still caps admitted zlib work. Results are
    // collected in pending order, independent of task completion order.
    const indexWorkers = plan.memoryBytes >= 16 * 2 ** 30 && pending.length > 1 ? 2 : 1;
    if (!ready) {
      setPhaseBudget();
      process.env.AIRI_COMPILER_RESOURCES = JSON.stringify({
        ...JSON.parse(process.env.AIRI_COMPILER_RESOURCES),
        searchTextOverlap: pending.length === 1,
      });
    }
    const searchResults = ready
      ? await currentPhase.waiting(
          "等待集合索引任务结算",
          pending.map((c) => c.id).join(",") || "集合索引",
          () => settledResults(indexTasks),
        )
      : await schedule(
          pending.map((collection) => ({
            collection,
            memoryBytes: Math.floor(plan.memoryBytes / indexWorkers),
          })),
          { workers: indexWorkers, memoryBytes: plan.memoryBytes },
          ({ collection }) => indexCollection(collection),
        );
    await searchDocumentPreparation?.close();
    if (searchDocumentPreparation) Object.assign(searchCounters, searchDocumentPreparation.counters());
    if (buildTaskGraph) {
      await buildTaskGraph.close();
      poolCounters.taskGraphPeakCpu = buildTaskGraph.graph.peakCpu;
      poolCounters.taskGraphPeakQueued = buildTaskGraph.graph.peakQueued;
      poolCounters.taskGraphScheduleMs = Number(buildTaskGraph.graph.scheduleNs) / 1e6;
      poolCounters.taskGraphPeakTaskReservedBytes = buildTaskGraph.graph.peakMemory;
      poolCounters.taskGraphMemoryCapacityBytes = buildTaskGraph.graph.memoryBytes;
      poolCounters.taskGraphMemoryExpansionAttempts = buildTaskGraph.graph.memoryExpansionAttempts;
      poolCounters.taskGraphMemoryExpansionGrowths = buildTaskGraph.graph.memoryExpansionGrowths;
      poolCounters.taskGraphMemoryExpansionBytes = buildTaskGraph.graph.memoryExpansionBytes;
      Object.assign(poolCounters, buildTaskGraph.leaves.counters());
      poolCounters.peakReservedBytes =
        buildTaskGraph.graph.peakMemory +
        buildTaskGraph.coordinatorBytes +
        buildTaskGraph.leafHeapBytes +
        buildTaskGraph.resultBytes;
    }
    await searchBuildPool?.close();
    setPhaseBudget();
    for (const result of searchResults) {
      for (const [key, value] of Object.entries(result.counts))
        searchCounters[key] = (searchCounters[key] ?? 0) + value;
      next.collections[result.id].outputs = result.outputs;
    }
    await releaseDisk.check();
    phase("index");
    diagnostic.stage = "root";
    signal?.throwIfAborted();
    const catalog = [];
    for (const [id, c] of Object.entries(next.collections).sort(([a], [b]) => a.localeCompare(b))) {
      if (!c.includeInSite || (previewScope && !previewScope.has(id))) continue;
      const index = await store.get(c.outputs[`${id}/${metadataFiles.indexFile}`]);
      if (!index) throw Error(`missing collection index: ${id}`);
      catalog.push({
        name: id,
        file: `${id}/${metadataFiles.indexFile}`,
        version: JSON.parse(index).version,
      });
    }
    const catalogBytes = JSON.stringify({
      v: 5,
      collection: "site",
      collections: catalog,
    });
    const portalDelivery = await takeRootPortal();
    const portalKey = portalDelivery.key,
      portalBuilt = portalDelivery.built;
    if (portalDelivery.outputs) rootProducers.portal = portalDelivery.outputs;
    for (const [index, job] of jobs.entries())
      if (!job.collection)
        rootProducers.intro = composeOutputManifests(
          sharedResources.outputs,
          placeOutputManifest(rendered[index].outputs, job.relative),
        );
    const releaseBytes = `${JSON.stringify({
      version: projectConfig.site.portal.version,
      release: projectConfig.site.portal.release,
    })}\n`;
    const rootMetadata = {
      [metadataFiles.indexFile]: await store.put(catalogBytes),
      [metadataFiles.releaseFile]: await store.put(releaseBytes),
    };
    Object.assign(
      rootMetadata,
      await searchFileMirrors(
        { [metadataFiles.indexFile]: rootMetadata[metadataFiles.indexFile] },
        metadataFiles.indexFile,
        cache,
        signal,
      ),
    );
    for (const c of captured) {
      const collection = next.collections[c.id];
      collection.gates = collectionGates(c, collection.docs);
    }
    next.publication.gatePolicy = GATE_POLICY;
    next.publication.gates = Object.fromEntries(
      Object.entries(next.collections).map(([id, collection]) => [id, collection.gates]),
    );
    rootMetadata[".publication.json"] = await store.put(canonical(next.publication));
    if (process.env.AIRI_COMMAND_INPUT_MANIFEST && process.env.AIRI_COMMAND_ORIGIN) {
      next.commandInputs = {
        origin: process.env.AIRI_COMMAND_ORIGIN,
        output: dist,
        snapshot: process.env.AIRI_COMMAND_INPUT_SNAPSHOT,
        manifest: process.env.AIRI_COMMAND_INPUT_MANIFEST,
      };
      rootMetadata[".input-retention.json"] = await store.put(canonical(next.commandInputs));
    }
    const minimapOwners = {
      intro: {
        outputs: rootProducers.intro ?? {},
        mapDelivery: needIntro ? mapDelivery : previous?.root?.mapDelivery,
      },
      ...next.collections,
    };
    const previousFragmentProducts = Object.fromEntries(
      Object.entries(previous?.minimapFragmentPreviousProducts ?? {}).filter(
        ([, hint]) => hint?.version === 1 && /^[a-f0-9]{64}$/u.test(hint.product?.fragmentPackState ?? ""),
      ),
    );
    for (const [page, row] of Object.entries(previous?.minimap ?? {}))
      if (row.product?.fragmentPackState)
        previousFragmentProducts[page] = { version: 1, product: row.product };
    const retainedPageHashes = minimapPageHashes(
      { ...previousFragmentProducts, ...previous?.minimap },
      minimapOwners,
    );
    const minimapPageKeys = {},
      nativeMinimapPages = new Set(),
      publicMinimapPageHashes = { ...retainedPageHashes };
    // A live page keeps the completed private product as a reuse hint, but
    // does not own an unadvertised atlas or require its public resource closure.
    for (const owner of Object.values(minimapOwners))
      if (owner.mapDelivery === "live")
        for (const page of Object.keys(retainedPageHashes))
          if (Object.hasOwn(owner.outputs, page)) {
            delete publicMinimapPageHashes[page];
            nativeMinimapPages.add(page);
          }
    for (const [page, record] of Object.entries({
      ...previousFragmentProducts,
      ...previous?.minimap,
    })) {
      const hash = retainedPageHashes[page];
      if (hash && hash !== record.pageHash) {
        const bytes = await store.get(hash);
        if (bytes) {
          const locator = minimapLocator(bytes.toString("utf8"));
          if (locator?.loader !== false) minimapPageKeys[page] = locator?.key;
          if (locator?.format === "native/1") nativeMinimapPages.add(page);
        }
      }
    }
    const minimapRetention = retainMinimapOutputs(
      {},
      previous?.minimap,
      minimapOwners,
      minimapPageKeys,
      publicMinimapPageHashes,
    );
    next.minimap = minimapRetention.records;
    // A private previous product can help the next native producer, but owns
    // no current public file and cannot authorize reuse of the accepted body.
    next.minimapFragmentPreviousProducts = {};
    for (const [page, hint] of Object.entries(previousFragmentProducts))
      if (!next.minimap[page] && retainedPageHashes[page] && nativeMinimapPages.has(page))
        next.minimapFragmentPreviousProducts[page] = hint;
    rootProducers.minimap = composeOutputManifests(...Object.values(next.minimap).map((row) => row.outputs));
    for (const c of pending)
      next.collections[c.id] = await retirePagePointers(
        store,
        previous?.collections?.[c.id],
        next.collections[c.id],
        { pageMoves: c.config.pageMoves },
      );
    // A removed collection has no current owner. Its tiny gone pointers move
    // to the root closure during the complete build which removed it.
    const abandoned = { ...previous?.root?.pageTombstones };
    for (const id of removed) {
      const owner = await retirePagePointers(store, previous.collections[id], {
        outputs: {},
      });
      Object.assign(abandoned, owner.pageTombstones);
    }
    const collectionOwns = (name) =>
      Object.values(next.collections).some((c) => Object.hasOwn(c.outputs, name));
    for (const name of Object.keys(abandoned)) if (collectionOwns(name)) delete abandoned[name];
    rootProducers.readerStyles = retainReaderStyles(
      rootProducers.readerStyles,
      sharedResources.readerStyles,
      next.collections,
    );
    if (!Object.keys(rootProducers.readerStyles).length) delete rootProducers.readerStyles;
    let rootOutputs = rootResourceClosure(rootProducers, next.collections, previous?.root?.outputs, {
      ...rootMetadata,
      ...abandoned,
    });
    const rootPages = await retirePagePointers(
      store,
      previous?.root,
      { outputs: rootOutputs, pageTombstones: abandoned },
      { otherOwns: collectionOwns },
    );
    rootOutputs = rootPages.outputs;
    const rootProducerInputs = {
      ...rootPlan.inputs,
      ...(needIntro ? { intro: rootDeliveryInputs(rootDeliveryKeys, introHash).intro } : {}),
      ...(portalChanged ? { portal: rootPlan.inputs.portal } : {}),
    };
    const hasIntro = Boolean(rootProducers.intro);
    next.root = {
      mapDelivery: hasIntro ? (needIntro ? mapDelivery : previous?.root?.mapDelivery) : undefined,
      input: documentScope ? rootInput : keyOf("root-delivery/1", rootProducerInputs),
      toolchainKey: partial ? previous?.root?.toolchainKey : keys.all,
      introInput: hasIntro ? (needIntro ? introInput : previous?.root?.introInput) : null,
      // Scoped artifacts have no authored root/intro page; all selected prose
      // went through the strict document gate. Do not inherit an unrelated intro.
      commentPolicy:
        needIntro || documentScope
          ? commentPolicy
          : hasIntro
            ? (previous?.root?.commentPolicy ?? null)
            : null,
      quality: hasIntro ? previous?.root?.quality : null,
      contextCoverageBypass:
        hasIntro && (needIntro ? contextCoverageBypass : (previous?.root?.contextCoverageBypass ?? false)),
      introSourceHash: hasIntro ? previous?.root?.introSourceHash : null,
      introSourceStatus: !hasIntro
        ? null
        : needIntro
          ? rendered[jobs.findIndex((job) => !job.collection)]?.sourceStatus
          : previous?.root?.introSourceStatus,
      outputs: rootOutputs,
      pageTombstones: rootPages.pageTombstones,
      producerOutputs: rootProducers,
      producerInputs: rootProducerInputs,
      portalKey,
      portalToolchainKey: portalChanged ? keys.portal : (previous?.root?.portalToolchainKey ?? null),
      searchProtocol: SEARCH_PROTOCOL,
    };
    Object.assign(
      next,
      currentReceiptQuality(
        next,
        captured,
        commentPolicy,
        options.commentReview,
        introAudit,
        keys.authoredCode,
      ),
    );
    Object.assign(next, publicationReceiptIdentities(next, previous));
    await releaseDisk.check();
    phase("root");
    diagnostic.stage = "commit";
    detailLast = performance.now();
    signal?.throwIfAborted();
    // Standalone internal callers still use the live-input defensive check.
    // Public commands render a physical copied tree. Re-scanning the live
    // workspace at commit would reject unrelated next-command changes.
    if (!(await frozenCommandOrigin(root))) {
      // Check the read snapshot before touching the committed output tree.
      if (
        (
          await toolchainKeys(
            snapshot,
            clientTargets,
            options.allowMissingContext,
            null,
            sectionContextExclusions,
          )
        ).all !== keys.all
      )
        throw Error("compiler inputs changed while building; retry");
      detail("commit.toolchain");
      const finalIndexReads = new Map();
      const finalSources = sourcePhase();
      await mapPool(captured, Math.min(ioConcurrency(), 4), async (c) => {
        // Re-observe the current names and bytes; reusing initial titleInputs
        // would miss edits/deletions before this live-input commit boundary.
        const directory = path.join(source, c.id);
        const documentInputs = await captureDocumentTitles(
          directory,
          selectedDocumentNames(
            documentScope,
            c.id,
            catalogDocuments(directory, c.config, {
              audience: options.audience,
              explicit: (options.documents ?? [])
                .filter((name) => path.posix.dirname(name) === c.id)
                .map((name) => path.posix.basename(name)),
            }).map((item) => item.name),
          ),
          {
            snapshot,
            algorithm: keys.titles,
            previous: previous?.collections?.[c.id],
            pipeline: c.config.pipeline,
            allowMissingContext: options.allowMissingContext,
            requireSectionContext: sectionContextRequired(c.config),
            signal,
          },
        );
        const originalInputs = new Map(c.docs.map((document) => [document.id, document]));
        for (const document of documentInputs) {
          const old = originalInputs.get(document.id);
          if (old?.hash === document.input.hash) {
            document.authoredAudit = old.authoredAudit;
            document.qualityAlgorithm = old.qualityAlgorithm;
          }
        }
        const current = await captureCollection(c.id, {
          keys,
          assetBytes: imageKey,
          snapshot,
          symbolOverride: options.symbols,
          indexReads: finalIndexReads,
          verifySources: finalSources,
          sourceMetadataStore: store,
          evidenceFull: options.force || options.verify === "full" || Boolean(options.repairMissingIndexes),
          documentInputs,
          semanticAdmission: options.semanticAdmission,
          candidateSymbolLock: options.candidateSymbolLock,
          audience: options.audience,
        });
        // Scoped delivery contributes to the initial identity as well. Compare
        // the same inputs; otherwise an unchanged direct scoped build fails.
        if (batchResources) current.input = keyOf(current.input, batchResources);
        if (current.input !== c.input) {
          const oldDocs = new Map(c.docs.map((doc) => [doc.sourcePath, doc.hash]));
          const newDocs = new Map(current.docs.map((doc) => [doc.sourcePath, doc.hash]));
          const changed = [...new Set([...oldDocs.keys(), ...newDocs.keys()])].filter(
            (file) => oldDocs.get(file) !== newDocs.get(file),
          );
          throw Error(
            `source changed while building: ${changed.join(", ") || `${c.id} configuration`}; retry`,
          );
        }
      });
      detail("commit.collections");
      const currentImages = [];
      for (const file of collectImages()) currentImages.push([file, await snapshot.hash(file)]);
      if (imageInventoryKey(root, currentImages) !== imageKey)
        throw Error("image inputs changed while building; retry");
      detail("commit.images");
      if (
        !partial &&
        keyOf(
          "root-delivery/1",
          rootDeliveryInputs(
            rootDeliveryKeys,
            introConfig ? await snapshot.hash(path.join(source, introConfig.source)) : undefined,
          ),
        ) !== rootInput
      )
        throw Error("intro changed while building; retry");
      if (needIntro && (await snapshot.hash(path.join(source, introConfig.source))) !== introHash)
        throw Error("intro changed while building; retry");
    }
    const oldOutputs = allOutputs(previous);
    const trustCommittedOutputs = Boolean(previous) && options.verify !== "full" && !options.force;
    const expected = allOutputs(next);
    const updates = {};
    let retired,
      outputDeltaEntriesVisited = 0,
      trustedChecksSkipped = 0;
    if (trustCommittedOutputs) {
      // Immutable shared parts already proved their paths and bytes. Inspect
      // only changed owners, then resolve against the complete generation so
      // removing one owner never deletes a resource still owned by another.
      const candidates = new Set();
      const compare = (before, after) => {
        const delta = diffOutputManifests(before, after);
        outputDeltaEntriesVisited += delta.visited;
        for (const name of Object.keys(delta.set)) candidates.add(name);
        for (const name of delta.removed) candidates.add(name);
      };
      compare(previous?.root?.outputs, rootOutputs);
      for (const c of pending)
        compare(previous?.collections?.[c.id]?.outputs, next.collections[c.id].outputs);
      for (const id of removed) compare(previous.collections[id]?.outputs, {});
      retired = [];
      for (const name of candidates) {
        if (!Object.hasOwn(expected, name)) {
          if (Object.hasOwn(oldOutputs, name)) retired.push(name);
        } else if (oldOutputs[name] !== expected[name]) setOutput(updates, name, expected[name]);
      }
      const changedNames = Object.keys(updates);
      const size =
        outputCount(oldOutputs) +
        changedNames.filter((name) => !Object.hasOwn(oldOutputs, name)).length -
        retired.length;
      outputCounts.set(expected, size);
      trustedChecksSkipped = size - changedNames.length;
    } else {
      // Explicit audits and forced repair check every possibly reused file.
      const possiblyUnchanged = [],
        owned = new Set();
      for (const outputs of [rootOutputs, ...pending.map((c) => next.collections[c.id].outputs)].reverse())
        for (const file of Object.keys(outputManifestRecord(outputs))) {
          if (owned.has(file)) continue;
          owned.add(file);
          if (Object.hasOwn(oldOutputs, file) && oldOutputs[file] === outputs[file])
            possiblyUnchanged.push([file, outputs[file]]);
          else setOutput(updates, file, outputs[file]);
        }
      const unchanged = await outputsValidEach(dist, possiblyUnchanged, previous?.stats);
      for (const [index, valid] of unchanged.entries())
        if (!valid) setOutput(updates, ...possiblyUnchanged[index]);
      retired = Object.keys(oldOutputs).filter((file) => !Object.hasOwn(expected, file));
    }
    detail("commit.updates");
    await readerStyles.ensureOutputs(updates, {
      full: options.verify === "full",
      signal,
    });
    const deletions = retired.filter((file) => !deferOutputRetirement(file));
    next.generation = keyOf(
      ABI,
      Object.fromEntries(
        Object.entries(next.collections).map(([id, c]) => [id, [c.input, outputsKey(c.outputs)]]),
      ),
      next.root.input,
      outputsKey(next.root.outputs),
    );
    next.inputs = { ...carriedInputs, ...snapshot.records };
    next.dependencyGraph = snapshot.dependencies.state;
    if (options.developmentDemand) {
      next.developmentSearch = await captureDevelopmentSearch(
        store,
        next.collections,
        metadataFiles.indexFile,
      );
      next.developmentInputs = await store.put(JSON.stringify(snapshot.records));
    }
    if (next.commandInputs) {
      await pinTransactionCommandInputs({
        root: next.commandInputs.origin,
        directory: path.dirname(path.dirname(next.commandInputs.manifest)),
        receipt: { ...next.commandInputs, generation: next.generation },
      });
    }
    next.outputCount = outputCount(expected);
    const publicationCounters = await commitOutputs({
      outputReceipt: true,
      verifyRollback: options.verify === "full" || Boolean(options.verifyOnly),
      publicationPlan: {
        workers: plan.workers,
        memoryBytes: Math.max(0, plan.memoryBytes - (retainedWorkers?.reservedBytes ?? 0)),
      },
      onTiming: (phase, ms) => {
        timings["commit.transaction." + phase] = ms;
        currentPhase.current(phase, "完成事务提交检查点");
      },
      root: dist,
      stateFile,
      store,
      previous,
      previousOutputs: oldOutputs,
      next,
      updates,
      deletions,
      liveOutputs: expected,
      retiredOutputs: retired,
      signal,
      resident: Boolean(retainedWorkers),
    });
    committedGeneration = next.generation;
    options.onCommitted?.();
    await nativePipeline?.finish();
    publicationTransfer = await publicationPipeline?.closed({
      generation: next.generation,
    });
    if (retainedWorkers) committedOutputs.set(next, expected);
    const outputGcStarted = performance.now();
    const outputGc = await gcCommittedOutputs(next, previous, {
      before: oldOutputs,
      after: expected,
      retired,
      producerLock,
      workspace: resourceOwner,
    }).catch(async (error) => {
      await deferMaintenance(cache, "output-cleanup", error, {
        generation: next.generation,
      });
      return { files: 0, bytes: 0, pending: -1, rollback: 0, needsScan: true };
    });
    timings["commit.outputGc"] = performance.now() - outputGcStarted;
    const cacheGcStarted = performance.now();
    // Shared-cache maintenance runs after releasing the reader lease.
    timings["commit.cacheGc"] = performance.now() - cacheGcStarted;
    trustedOutputGeneration =
      retainedWorkers && (trustedOutputGeneration === previous?.generation || !previous)
        ? next.generation
        : null;
    detail("commit.transaction");
    const commentBypasses = rendered.flatMap((result, index) =>
      (result.commentBypasses ?? []).map((item) => ({
        ...item,
        file: jobs[index].sourcePath,
      })),
    );
    const counters = {
      ...memoryCounters,
      paragraphTitlesReused,
      sharedTitleAdmissionsReused,
      ...rendered.reduce((sum, result) => {
        for (const [name, value] of Object.entries(result.syntax ?? {})) sum[name] = (sum[name] ?? 0) + value;
        return sum;
      }, {}),
      ...snapshot.counters,
      acceptedInputDelta: Number(Boolean(frozen.delta)),
      acceptedInputChanges: frozen.delta?.changes.length ?? 0,
      ...readerStyles.counters,
      ...navigationCounters,
      ...portalOutlines.counters,
      ...symbolCounters,
      dependencyModulesParsed: snapshot.dependencies.counters.parsed,
      dependencyModulesReused: snapshot.dependencies.counters.reused,
      ...searchCounters,
      trustedOutputChecksSkipped: trustedChecksSkipped,
      outputDeltaEntriesVisited,
      rendered: jobs.length,
      outputGcFiles: outputGc.files,
      outputGcBytes: outputGc.bytes,
      outputGcPending: outputGc.pending,
      outputGcRollback: outputGc.rollback,
      outputGcNeedsScan: outputGc.needsScan,
      nodeHits: rendered.reduce((n, r) => n + r.counters.hits, 0),
      nodeMisses: rendered.reduce((n, r) => n + r.counters.misses, 0),
      highlighted: rendered.reduce((n, r) => n + r.code.highlighted, 0),
      reusedCode: rendered.reduce((n, r) => n + r.code.reused, 0),
      workerInputReads: rendered.reduce((n, r) => n + r.workerInputReads, 0),
      workerInputBytes: rendered.reduce((n, r) => n + r.workerInputBytes, 0),
      documentBodyReads: rendered.reduce((n, r) => n + r.documentBodyReads, 0),
      documentBodyBytes: rendered.reduce((n, r) => n + r.documentBodyBytes, 0),
      documentBodyRepairs: rendered.reduce((n, r) => n + r.documentBodyRepairs, 0),
      ...publicationCounters,
      ...poolCounters,
      workersRetiredBetweenBuilds: retiredBetweenBuilds,
      ...stagedDocuments.counters,
      pageTemplatesBuilt: rendered.reduce((n, r) => n + r.pageTemplatesBuilt, 0),
      pageTemplatesReused: rendered.reduce((n, r) => n + r.pageTemplatesReused, 0),
      pageOutputMaterializations: rendered.reduce((n, r) => n + r.pageOutputMaterializations, 0),
      sharedCode: coordinator.counters.shared,
      uniqueCode: coordinator.counters.elected,
      clientArtifactsBuilt: clientCounters.built.length,
      clientArtifactsReused: clientCounters.reused.length,
      clientArtifactsMemoryHits: clientCounters.memoryHits,
      portalBuilt,
      commentCheckBypasses: commentBypasses.length,
    };
    await releaseDisk.check().catch((error) =>
      deferMaintenance(cache, "postcommit-disk-observation", error, {
        generation: next.generation,
      }),
    );
    phase("validateAndCommit");
    timings.total = performance.now() - start;
    taskLog(`[compiler] OK ${(timings.total / 1000).toFixed(2)}s ${JSON.stringify(counters)}`);
    for (const item of commentBypasses)
      taskDiagnostic(item.reason, {
        level: "warning",
        code: "COMMENT_SKIP",
        backend: item.language,
        location: `${item.file}:${item.line}`,
      });
    return {
      generation: next.generation,
      ...(publicationTransfer ? { publicationTransfer } : {}),
      committed: true,
      gates: Object.fromEntries(Object.entries(next.collections).map(([id, c]) => [id, c.gates ?? null])),
      gateSummary: summarizeGates(
        Object.fromEntries(Object.entries(next.collections).map(([id, c]) => [id, c.gates ?? null])),
        { outputGcPending: outputGc.pending },
      ),
      base: siteBase(),
      receipt: next.transaction,
      collections: selected,
      outputs: expected,
      outputCount: next.outputCount,
      // A resident host's parent already holds the previous receipt's map.
      outputsDelta:
        retainedWorkers && previous?.transaction
          ? {
              from: previous.transaction,
              set: Object.fromEntries(
                Object.keys(updates)
                  .filter((file) => Object.hasOwn(expected, file))
                  .map((file) => [file, expected[file]]),
              ),
              removed: retired,
            }
          : undefined,
      diagnostics: [],
      watchFiles: [...new Set([...Object.keys(snapshot.records), ...snapshot.dependencies.files])],
      sourceRoot: source,
      developmentDocuments: options.developmentDemand ? next.developmentDocuments : undefined,
      developmentSearch: options.developmentDemand ? next.developmentSearch : undefined,
      developmentInputs: options.developmentDemand ? next.developmentInputs : undefined,
      artifactRoot: cache,
      maintenancePending: Boolean(outputGc.eligible),
      qualityPending: Boolean(
        previewAudit &&
        (sourceVerification.deferredMetrics.pending ||
          sourceVerification.deferredMetrics.dropped ||
          sourceVerification.deferredMetrics.coalesced ||
          sourceVerification.deferredMetrics.unretained),
      ),
      invalidation,
      rootInvalidation,
      counters,
      timings,
      indexSpans,
      rootSpans,
      clockOrigin,
      resources: {
        profile: plan.profile,
        executionPasses: passes,
        execution,
        workers: plan.workers,
        memoryBytes: plan.memoryBytes,
        ...(buildTaskGraph
          ? {
              hostMemoryBytes: retainedHostMemory.bytes,
              graphMemoryBytes: buildTaskGraph.graph.memoryBytes,
            }
          : {}),
        io: plan.io,
        compression: plan.compression,
        sourceVerification: {
          ...sourceVerification.budget.stats,
          ...sourceVerification.metrics,
          ...(previewAudit ? { deferred: { ...sourceVerification.deferredMetrics } } : {}),
        },
      },
      documents: jobs.map((job, index) => ({
        collection: job.collection,
        id: job.id,
        pipeline: job.pipeline,
        sourceBytes: job.bytes ?? Buffer.byteLength(job.md ?? ""),
        ...rendered[index].code,
        admittedSyntaxRestored: rendered[index].syntax?.admittedSyntaxRestored ?? 0,
        syntaxCacheFullParses: rendered[index].syntax?.syntaxCacheFullParses ?? 0,
        ...Object.fromEntries(
          Object.entries(rendered[index].syntax ?? {}).filter(
            ([name]) =>
              name.startsWith("frontend") ||
              name.startsWith("readerRaw") ||
              name.startsWith("semantic") ||
              name.startsWith("pageBlock") ||
              name.startsWith("searchSeed") ||
              name.startsWith("searchPlan"),
          ),
        ),
        ...rendered[index].documentTimings,
        ...rendered[index].pageTimings,
      })),
    };
  } catch (error) {
    // Native work can stop the shared graph before the foreground observes
    // that failure. Preserve its cause alongside secondary body errors before
    // cancellation makes every owner's failure look like the same shutdown.
    const nativeFailure = nativePipeline?.failure,
      failure =
        nativeFailure && nativeFailure !== error
          ? new AggregateError([nativeFailure, error], nativeFailure.message)
          : error;
    nativeBodyClosure?.fail(failure);
    nativePipeline?.cancel(failure);
    buildTaskGraph?.graph.stop(failure);
    primaryFailure = withDiagnosticContext(failure, diagnostic);
    throw primaryFailure;
  } finally {
    admittedSyntax?.clear();
    captureBudgetOpen = false;
    // Every expansion is awaited by a foreground caller; that caller keeps
    // error authority. Join it before shrinking/releasing the build lease.
    await Promise.allSettled(captureBudgetExpansion ? [captureBudgetExpansion] : []);
    // Foreground source jobs are not in the deferred audit queue. Join every
    // prefetch, including an unconsumed one after author failure/cancellation,
    // before releasing the captured inputs, cache readers or host memory.
    await Promise.allSettled([
      ...sourcePrefetches.values(),
      ...(setupPreparation ? [setupPreparation] : []),
      ...(captureWave ? [captureWave] : []),
    ]);
    sourcePrefetches.clear();
    currentPhase.end(primaryFailure ? (signal?.aborted ? "cancelled" : "failed") : "success");
    const closeObserved = (actionId, action, object, operation) =>
      withTask(
        {
          actionId,
          action,
          object,
          capability: "opaque",
          reason: "资源关闭与原生目录清理没有逐项完成回调",
        },
        operation,
      );
    await finishWithCleanup(
      primaryFailure,
      [
        () => nativeBodyClosure?.close(primaryFailure),
        () => nativePipeline?.close(primaryFailure),
        () => publicationPipeline?.abort(),
        // Errors/cancellation still release this build's wave after source
        // prefetch joins above; other concurrent owners and calls stay alive.
        releaseReaderCodePool,
        () => captureScheduler?.close(),
        () => earlyBodySession?.close(primaryFailure),
        () =>
          buildTaskGraph
            ? closeObserved("compiler.close-graph", "排空编译任务图", "本轮编译图", () =>
                buildTaskGraph.close(primaryFailure, {
                  onTaskFailure: (failure) => {
                    // A drained task repeats the known missing-input failure;
                    // this is not a worker/resource close failure. Unrelated
                    // task failures still block automatic recovery.
                    if (!navigationInputUnavailable(primaryFailure) || !navigationInputUnavailable(failure))
                      throw failure;
                  },
                }),
              )
            : undefined,
        () => searchDocumentPreparation?.close(),
        () =>
          searchBuildPool
            ? closeObserved("compiler.close-search", "关闭搜索 worker", "集合索引 worker", () =>
                searchBuildPool.close(),
              )
            : undefined,

        () =>
          navigationGraph
            ? closeObserved("compiler.close-navigation", "关闭导航任务图", "源码导航图", () =>
                navigationGraph.releaseRecordSource(),
              )
            : undefined,
        () => releaseNavigationRecovery?.(),
        () =>
          signal?.aborted && retainedWorkers
            ? closeObserved("compiler.close-retained", "排空取消任务的 worker", "本轮保留 worker", () =>
                retainedWorkers.clear(),
              )
            : undefined,
        () => {
          if (previousBudget === undefined) delete process.env.AIRI_COMPILER_RESOURCES;
          else process.env.AIRI_COMPILER_RESOURCES = previousBudget;
        },
        () =>
          stage
            ? closeObserved("compiler.remove-stage", "清理本轮隔离暂存目录", stage, () =>
                rm(stage, { recursive: true, force: true }),
              )
            : undefined,
        () =>
          releaseDisk
            ? closeObserved("compiler.release-disk", "释放磁盘预留", cache, () => releaseDisk())
            : undefined,
        async () => {
          if (!retainedHostMemory) return;
          if (retainedWorkers) {
            const retained = Math.min(
              plan.memoryBytes,
              Math.max(retainedWorkers.reservedBytes + 256 * 2 ** 20, process.memoryUsage().rss),
            );
            await retainedHostMemory.resize(retained, { minimum: 0 });
          } else {
            await retainedHostMemory.release();
            retainedHostMemory = null;
          }
        },
        () =>
          finishOutputObservation?.({
            committed: Boolean(committedGeneration),
          }),
        () => closeObserved("compiler.release-lock", "释放构建锁", cache, () => release()),
        async () => {
          await requestResourceMaintenance(resourceOwner, {
            currentOutputs: true,
          }).catch((error) => compilerWarning("[resources] maintenance request deferred: " + error.message));
        },
      ],
      {
        onFailure: committedGeneration
          ? (error) =>
              deferMaintenance(cache, "postcommit-release", error, {
                generation: committedGeneration,
              })
          : undefined,
      },
    );
  }
}

export async function mainBuild(argv = process.argv.slice(2)) {
  const options = await inDiagnosticContext({ stage: "arguments" }, () => parseBuildOptions(argv));
  const result = await buildProject(options);
  await inDiagnosticContext({ stage: "report", file: process.env.AIRI_COMPILER_REPORT }, async () => {
    if (process.env.AIRI_COMPILER_REPORT)
      await atomicWrite(
        process.env.AIRI_COMPILER_REPORT,
        JSON.stringify({
          generation: result.generation,
          committed: result.committed,
          gates: result.gates,
          gateSummary: result.gateSummary,
          base: result.base,
          counters: result.counters,
          timings: result.timings,
          collections: result.collections,
          documents: result.documents,
          indexSpans: result.indexSpans,
          rootSpans: result.rootSpans,
          clockOrigin: result.clockOrigin,
          resources: result.resources,
          outputCount: result.outputCount ?? outputCount(result.outputs ?? {}),
          verification: result.verification,
          invalidation: result.invalidation,
          publicationTransfer: result.publicationTransfer,
          rootInvalidation: result.rootInvalidation,
          nodeResourceUsage: process.resourceUsage(),
        }),
      );
  }).catch((error) =>
    deferMaintenance(cache, "performance-report", error, {
      generation: result.generation,
    }),
  );
  return result;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCompilerCli(async () => {
    await ensureProgress(import.meta.url, "构建");
    const { runOneShotBuild } = await import("./command/host/one-shot-build.mjs");
    return runOneShotBuild(mainBuild, closeCompiler, process.argv.slice(2));
  });
}
