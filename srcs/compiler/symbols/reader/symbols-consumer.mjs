import { captureDocumentCommentTable } from "../../authoring/comments/source-document-comments.mjs";
import { withDiagnosticContext } from "../../execution/diagnostics.mjs";
import { taskDiagnostic, withTask } from "../../../platform/task-progress.mjs";
/** Consume checked graphs for fixed source/configuration requests. Configured
 * builds can reconstruct missing graphs; explicit locked builds remain read-only. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  NavigationGraph,
  NAV_ABI,
  NAV_HOVER_ABI,
  NAV_SCOPE_ABI,
  NAV_FEATURE_ABI,
  readerAttachmentRefs,
  NAV_LEGACY_HOVER_ABI,
  NAV_VARIANT_ABI,
  NAV_PACK_VERSION,
  validateRef,
} from "../symbols-graph.mjs";
import {
  projectRequestKey,
  hash,
  record,
  bindingProjects,
  collectionIndexesProject,
  SYMBOL_ACTIONS,
} from "../symbols-contract.mjs";
import { readSymbolLock, inspectProject } from "../symbols-projects.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { validateHistoricalBinding, validateHistoricalContextProjects } from "../symbols-history.mjs";
import { CODE_DISPLAY_KEY } from "../../renderer/code/code-display.mjs";
import { verifyResidentSemanticEvidence } from "../../semantic/evidence/semantic-evidence-cache.mjs";
import { refreshNavigationDisplay } from "../../navigation/recovery/navigation-display-refresh.mjs";
import { refreshReaderHierarchyNavigation } from "../../navigation/records/reader-hierarchy-navigation-refresh.mjs";
import {
  documentSourceFiles,
  deliverFrozenSources,
} from "../../navigation/inputs/navigation-source-delivery.mjs";
import { requirePromotedRoot } from "../symbols-root-contract.mjs";
import { prepareIndex } from "../../index/index-preparation.mjs";
import { captureRepositoryBrowser } from "../../source/inputs/repository-browser.mjs";
import { fatalPreparationFailure, GATE_POLICY } from "../../authoring/comments/gate-policy.mjs";
import {
  independentContextValidation,
  assertIndependentChild,
} from "../../navigation/navigation-context-contract.mjs";
import { navigationLookupGraph } from "../../navigation/navigation-lookup-graph.mjs";

/** Feature and variant routes can return an actual nested source index. Keep
 * their explanation binding explicit instead of treating hashes as aliases. */
async function commentIndexFamily(cache, indexes) {
  const graph = navigationLookupGraph(cache),
    known = new Map(),
    pending = [...indexes];
  while (pending.length) {
    const { ref, value } = pending.pop();
    const previous = known.get(ref.hash);
    if (previous) {
      if (previous.data !== ref.data || previous.bytes !== ref.bytes)
        throw Error("conflicting reader explanation source identity");
      continue;
    }
    known.set(ref.hash, ref);
    const children = [
      ...Object.entries(value.variants ?? {}),
      ...(value.readerFeatures ? [[null, value.readerFeatures.index]] : []),
    ];
    for (const [variant, child] of children) {
      const retained = known.get(child.hash);
      if (retained) {
        if (retained.data !== child.data || retained.bytes !== child.bytes)
          throw Error("conflicting reader explanation source identity");
        continue;
      }
      const nested = await graph.read(child);
      if (variant !== null && value.contextRequests) assertIndependentChild(value, variant, nested);
      else if (
        nested.kind !== "index" ||
        ["project", "request", "snapshot", "inventory"].some((field) => nested[field] !== value[field])
      )
        throw Error("reader explanation source context mismatch");
      pending.push({ ref: child, value: nested });
    }
  }
  return [...known.values()].sort((a, b) => a.hash.localeCompare(b.hash));
}
import { loadSourceSafety } from "../../source/verification/source-safety.mjs";
import {
  projectNavigationSourceSafety,
  publicClosureCapture,
} from "../../navigation/inputs/navigation-source-safety.mjs";
import { compilerResources, cpuWorkers } from "../../execution/execution-access.mjs";
import { runWorkerTask } from "../../execution/workers/run-worker-task.mjs";

const sourceSafetyWorker = new URL(
  "../../navigation/inputs/navigation-source-safety-worker.mjs",
  import.meta.url,
);

export function validateNavigationIndex(value, { id, request, display = true }) {
  if (
    value.kind !== "index" ||
    ![NAV_ABI, NAV_VARIANT_ABI, NAV_LEGACY_HOVER_ABI, NAV_HOVER_ABI, NAV_SCOPE_ABI, NAV_FEATURE_ABI].includes(
      value.abi,
    )
  )
    throw Error("incompatible navigation protocol");
  if (display && value.displayKey !== CODE_DISPLAY_KEY)
    throw Error("prebuilt code display is stale; rebuild its display projection");
  if (value.packVersion !== NAV_PACK_VERSION)
    throw Error("prebuilt navigation packing is stale; repack cached semantic facts");
  if (value.project !== id || value.request !== request)
    throw Error("prebuilt navigation does not match locked revision/configuration");
  hash(value.snapshot);
  hash(value.inventory);
  let roots;
  if (value.abi === NAV_VARIANT_ABI) {
    record(value.variants, "navigation variants");
    const names = Object.keys(value.variants);
    if (names.length < 2 || names.some((name) => !/^[a-z][a-z0-9-]*$/.test(name)))
      throw Error("invalid navigation variant selection");
    independentContextValidation(value);
    roots = [
      value.files,
      ...(value.fileVariants ? [value.fileVariants] : []),
      ...names.map((name) => value.variants[name]),
    ].map(validateRef);
  } else roots = [value.files, value.symbols, value.guides, ...readerAttachmentRefs(value)].map(validateRef);
  if (value.docComments) roots.push(validateRef(value.docComments));
  if (!Array.isArray(value.refs)) throw Error("navigation root has no typed dependencies");
  const actual = [...new Set(value.refs.map((ref) => keyOf(validateRef(ref))))].sort();
  const declared = [...new Set(roots.map((ref) => keyOf(ref)))].sort();
  if (actual.length !== declared.length || actual.some((item, index) => item !== declared[index]))
    throw Error("navigation root dependency closure is incomplete");
  record(value.providers, "providers");
  record(value.coverage, "coverage");
  if (!Object.keys(value.coverage).length) throw Error("empty semantic coverage");
  for (const [language, c] of Object.entries(value.coverage)) {
    hash(value.providers[language]);
    record(c.actions, `${language} actions`);
    for (const [action, state] of Object.entries(c.actions))
      if (!SYMBOL_ACTIONS.includes(action) || !["complete", "dynamic", "not-applicable"].includes(state))
        throw Error(`invalid semantic capability: ${language}.${action}`);
    if (c.details !== undefined) {
      record(c.details, `${language} details`);
      for (const [action, scope] of Object.entries(c.details))
        if (
          !SYMBOL_ACTIONS.includes(action) ||
          typeof scope !== "string" ||
          !scope.trim() ||
          !Object.hasOwn(c.actions, action)
        )
          throw Error(`invalid scoped semantic capability: ${language}.${action}`);
    }
    const sourceOnly =
      c.status === "source-only" &&
      c.actions.definition === "not-applicable" &&
      c.actions.references === "not-applicable" &&
      Object.keys(c.actions).length === 2;
    if (
      !Number.isSafeInteger(c.files) ||
      c.files < 1 ||
      (!sourceOnly &&
        (!["complete", "partial"].includes(c.status) ||
          !(
            (c.actions?.definition === "complete" && c.actions?.references === "complete") ||
            c.actions?.explain === "complete" ||
            (c.status === "partial" &&
              c.actions?.definition === "dynamic" &&
              c.actions?.references === "dynamic" &&
              c.details?.definition &&
              c.details?.references)
          )))
    )
      throw Error(`incomplete semantic coverage: ${language}`);
  }
  return value;
}

export async function loadPrebuiltProject(
  cache,
  id,
  project,
  { full = true, display = true, evidenceFull = true, development = false } = {},
) {
  const request = projectRequestKey(id, project),
    graph = new NavigationGraph(cache);
  let index = requirePromotedRoot(id, project, { development });
  if (!index) {
    let receipt;
    try {
      receipt = JSON.parse(await readFile(path.join(cache, "receipts", request + ".json"), "utf8"));
    } catch {
      throw Error(`${id}: exact prebuilt index is missing; run make symbols ACTION=index PROJECTS="${id}"`);
    }
    if (receipt.version !== 1 || receipt.project !== id || receipt.request !== request)
      throw Error(`${id}: invalid prebuild receipt`);
    index = receipt.index;
  }
  let { ref, value } = await graph.root(index);
  validateNavigationIndex(value, { id, request, display: false });
  try {
    await verifyResidentSemanticEvidence(cache, value, { full: evidenceFull });
  } catch (error) {
    // A lost validation report is audit evidence, not page content; the
    // navigation graph itself was validated above. Warn and keep building.
    if (error?.diagnostic?.code !== "SEMANTIC_EVIDENCE_MISSING") throw error;
    taskDiagnostic(`语义验证报告缺失，按已校验索引继续：${id}`, {
      level: "warning",
      backend: "semantic-evidence",
      code: "SEMANTIC_EVIDENCE_MISSING",
      details: { project: id, report: error.diagnostic.report },
    });
  }
  ({ ref, value } = await refreshReaderHierarchyNavigation(graph, ref));
  if (display && value.displayKey !== CODE_DISPLAY_KEY) {
    ref = await refreshNavigationDisplay(graph, ref);
    value = await graph.read(ref);
  }
  validateNavigationIndex(value, { id, request, display });
  const resources = full ? await graph.closure(ref) : undefined;
  return { ref, value, resources };
}

export async function captureCollectionSymbols({
  root,
  cache,
  id,
  documents,
  existingDocuments = documents,
  pipeline,
  config,
  directory,
  lock: suppliedLock,
  indexReads = new Map(),
  evidenceFull = false,
  sourceMetadata,
  sourceContextTargets,
  sourceCardTargets,
  documentComments = [],
  retryIndex = false,
  semanticAdmission = "configured",
  candidatePreview = false,
  snapshot,
}) {
  if (pipeline !== "document") throw Error(`${id}: review semantic navigation is not supported`);
  if (candidatePreview && semanticAdmission !== "development")
    throw Error("candidate preview cannot enter locked publication");
  const lock = suppliedLock ?? (await readSymbolLock(root)),
    binding = lock.collections[id];
  if (!binding && (semanticAdmission !== "development" || candidatePreview))
    throw Error(`${id}: missing historical document bindings`);
  if (!binding)
    return {
      cache,
      documents: {},
      projects: {},
      gates: [
        {
          state: "degraded",
          collection: id,
          reason: "missing historical document bindings",
        },
      ],
      key: keyOf(GATE_POLICY, id, "unbound"),
    };
  const ids = new Set();
  const unindexed = new Set();
  const gates = [],
    admittedDocuments = {};
  for (const name of documents) {
    try {
      if (!binding.documents[name])
        throw withDiagnosticContext(Error(`${id}/${name}: missing exact historical binding`), {
          stage: "capture",
          collection: id,
          file: path.join(directory, name),
        });
      if (!Array.isArray(config.repositories) && binding.documents[name].kind !== "example")
        validateHistoricalContextProjects({
          config,
          document: name,
          binding: binding.documents[name],
          projects: lock.projects,
        });
      const documentProjects = bindingProjects(binding.documents[name]);
      for (const project of documentProjects) {
        validateHistoricalBinding({
          root,
          directory,
          config,
          document: name,
          project: lock.projects[project],
        });
      }
      for (const project of documentProjects)
        (collectionIndexesProject(config, lock.projects[project]) ? ids : unindexed).add(project);
      admittedDocuments[name] = binding.documents[name];
    } catch (error) {
      if (semanticAdmission !== "development" || candidatePreview || fatalPreparationFailure(error))
        throw error;
      gates.push({ state: "degraded", document: name, reason: error.message });
    }
  }
  for (const name of Object.keys(binding.documents))
    if (!existingDocuments.includes(name)) gates.push({ state: "retired-binding", document: name });
  if (!ids.size && unindexed.size) return null;
  const projects = Object.create(null);
  const { ioConcurrency, mapPool } = await import("../../../scripts/config/hardware.mjs");
  const admittedNames = Object.keys(admittedDocuments);
  const citations = new Map(),
    documentSources = new Map();
  const required = await documentSourceFiles(
    directory,
    admittedNames,
    { documents: admittedDocuments },
    sourceMetadata,
    {
      root,
      contextTargets: sourceContextTargets,
      cardTargets: sourceCardTargets,
      projects: ids,
      citations,
      documentSources,
      ...(snapshot ? { readDocument: (file) => snapshot.text(file) } : {}),
    },
  );
  // A cached graph does not certify an authored local tree. Inspect every
  // collection; a frozen command can consume its own authenticated inventory.
  const loaded = await mapPool([...ids].sort(), ioConcurrency(ids.size), async (project) => [
    project,
    await (async () => {
      // Live trees keep their byte read before every memo lookup. A native
      // command snapshot already owns those exact files and their membership.
      if (lock.projects[project].kind === "local")
        await inspectProject(root, project, lock.projects[project], {
          snapshot,
        });
      const prepared = await (() => {
        const key = keyOf(
          "canonical-project-index/1",
          GATE_POLICY,
          cache,
          project,
          lock.projects[project],
          evidenceFull,
          retryIndex,
          semanticAdmission,
          candidatePreview,
        );
        if (!indexReads.has(key)) {
          indexReads.set(
            key,
            prepareIndex({
              root,
              cache,
              id: project,
              project: lock.projects[project],
              // Shared work owns only the configured semantic base. The
              // first consumer's delivery selection must never enter it.
              required: [],
              citations: [],
              retry: retryIndex,
              evidenceFull,
              admission: semanticAdmission,
              candidatePreview,
            }),
          );
        }
        return indexReads.get(key);
      })();
      gates.push(prepared.gate);
      return prepared.ref ? prepared : null;
    })(),
  ]);
  const canonicalProjects = Object.fromEntries(loaded.filter(([, value]) => value));
  // With one document, its selection and the collection union contain the same
  // files. Both callers still report delivery failures with their own scope.
  const singleDocumentDeliveries = admittedNames.length === 1 ? new Map() : null;
  const deliver = async (project, selection, document) => {
    const prepared = canonicalProjects[project];
    if (!prepared) return null;
    try {
      let delivery = singleDocumentDeliveries?.get(project);
      if (!delivery) {
        delivery = deliverFrozenSources(cache, prepared, selection.required.get(project) ?? [], {
          citations: selection.citations.get(project) ?? [],
        });
        singleDocumentDeliveries?.set(project, delivery);
      }
      return await delivery;
    } catch (error) {
      singleDocumentDeliveries?.delete(project);
      if (semanticAdmission !== "development" || candidatePreview || fatalPreparationFailure(error))
        throw error;
      gates.push({
        state: "degraded",
        project,
        ...(document ? { document } : {}),
        reason: error.message,
        scope: "source-delivery",
      });
      return prepared;
    }
  };
  // Collection navigation retains its union, while every frontend receives
  // only its own actual source set, independently of the selected batch.
  for (const [project, value] of await mapPool(
    Object.keys(canonicalProjects),
    ioConcurrency(),
    async (project) => [project, await deliver(project, { required, citations })],
  ))
    if (value) projects[project] = value;
  const documentProjects = Object.fromEntries(
    await mapPool(admittedNames, ioConcurrency(), async (name) => [
      name,
      Object.fromEntries(
        (
          await mapPool(
            bindingProjects(admittedDocuments[name])
              .filter((id) => ids.has(id))
              .sort(),
            ioConcurrency(),
            async (project) => [project, await deliver(project, documentSources.get(name), name)],
          )
        ).filter(([, value]) => value),
      ),
    ]),
  );
  const repositories = Object.fromEntries(
    await mapPool(Object.entries(canonicalProjects), ioConcurrency(), async ([id, index]) => {
      const key = keyOf("repository-browser", cache, index.ref, evidenceFull);
      if (!indexReads.has(key))
        indexReads.set(
          key,
          captureRepositoryBrowser(cache, index, {
            root,
            project: lock.projects[id],
            full: evidenceFull,
          }),
        );
      return [id, await indexReads.get(key)];
    }),
  );
  const safety = loadSourceSafety(root, { lock });
  if (safety) {
    const projections = new Map();
    let total = 0;
    for (const project of Object.keys(projects)) {
      if (!safety.rules.some((row) => row.project === project)) continue;
      for (const delivery of [projects, ...Object.values(documentProjects), repositories]) {
        const index = delivery[project];
        if (!index) continue;
        const key = keyOf("navigation-source-safety", cache, index.ref, safety.key);
        if (!projections.has(key)) projections.set(key, { project, index, deliveries: [] });
        projections.get(key).deliveries.push(delivery);
        total++;
      }
    }
    if (total)
      await withTask(
        `检查发布源码 ${id}`,
        async (progress) => {
          const workers = cpuWorkers({ perWorkerBytes: 2 * 2 ** 30, items: projections.size });
          const plan = compilerResources();
          const env = {
            ...process.env,
            AIRI_COMPILER_RESOURCES: JSON.stringify({
              ...plan,
              memoryBytes: Math.floor(plan.memoryBytes / workers),
              io: Math.max(1, Math.floor(plan.io / workers)),
              compression: Math.max(1, Math.floor(plan.compression / workers)),
            }),
          };
          const policyProjects = Object.fromEntries(
            safety.rules.map(({ project }) => [project, lock.projects[project]]),
          );
          const capture = publicClosureCapture(cache, workers);
          let completed = 0;
          await mapPool(projections, workers, async ([key, { project, index, deliveries }]) => {
            progress.current(project, "核验并生成公开源码");
            // The same authenticated root can serve every chapter, the
            // collection and its repository browser. Share its closure proof
            // only in this capture, keeping each delivery's own metadata.
            if (!indexReads.has(key))
              indexReads.set(
                key,
                projectNavigationSourceSafety(cache, index, safety, {
                  capture,
                  // Even a single missing projection owns a dedicated reader.
                  // Its synchronous CAS reads must never block the build host.
                  compute: () =>
                    runWorkerTask(
                      sourceSafetyWorker,
                      { cache, root, ref: index.ref, project, policyProjects, policyKey: safety.key },
                      { env },
                    ),
                }),
              );
            const { ref, value, sourceSafety } = await indexReads.get(key);
            for (const delivery of deliveries)
              delivery[project] = { ...delivery[project], ref, value, sourceSafety, resources: undefined };
            progress.update({ completed: (completed += deliveries.length) });
          });
        },
        { total, unit: "索引入口" },
      );
  }
  const comments = (
    await mapPool(Object.entries(projects), ioConcurrency(), async ([id, index]) => {
      const table = await captureDocumentCommentTable(
        cache,
        documentComments.filter((file) => file.project === id),
      );
      const browser = repositories[id],
        indexes = [index, browser, ...Object.values(documentProjects).map((values) => values[id])].filter(
          Boolean,
        ),
        key = keyOf(
          "document-comment-index-family",
          cache,
          indexes.map((value) => value.ref),
        );
      if (!indexReads.has(key)) indexReads.set(key, commentIndexFamily(cache, indexes));
      return (await indexReads.get(key)).map((ref) => ({
        index: ref,
        comments: table,
      }));
    })
  ).flat();
  gates.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  // Retry clocks, repair counters and diagnostics do not change content. Keep
  // them in the receipt, outside the rendering dependency identity.
  const stableGates = gates.map(({ state, project, document, reason, code, failedUnits, root }) => ({
    state,
    project,
    document,
    reason,
    code,
    failedUnits,
    root,
  }));
  const stableProjects = Object.fromEntries(
    Object.entries(projects).map(([id, p]) => {
      const stable = { ...p };
      delete stable.gate;
      return [id, stable];
    }),
  );
  const stableDocumentProjects = Object.fromEntries(
    Object.entries(documentProjects).map(([name, values]) => [
      name,
      Object.fromEntries(
        Object.entries(values).map(([id, value]) => {
          const { gate: _gate, ...stable } = value;
          return [id, stable];
        }),
      ),
    ]),
  );
  return {
    cache,
    documents: admittedDocuments,
    projects,
    documentProjects,
    repositories,
    ...(unindexed.size ? { unindexed: [...unindexed].sort() } : {}),
    comments,
    gates,
    key: keyOf(
      GATE_POLICY,
      admittedDocuments,
      stableProjects,
      stableDocumentProjects,
      repositories,
      comments,
      stableGates,
    ),
  };
}
