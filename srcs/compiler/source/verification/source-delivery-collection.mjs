/** Separate the native query domain from the document's source-delivery list.
 * A completed semantic core is still snapshot/configuration-bound. Source or
 * query-domain changes never reuse it by symbol name or guessed independence. */
import { keyOf } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/store.mjs";
import { relativePath, projectRequestKey } from "../../symbols/symbols-contract.mjs";
import { clangdAuthoredDomain } from "../../symbols/clangd/clangd-authored-domain.mjs";
import { isTestSource } from "../../symbols/symbols-scope.mjs";
import { collectSourceWindows } from "../../symbols/acceptance/symbols-source-collection.mjs";
import { withSourceCollection, withPreparedSourceCollection } from "./source-collection-checkpoint.mjs";
import {
  extendNavigationSources,
  withNavigationInput,
} from "../../navigation/inputs/navigation-input-capture.mjs";
import { sourceDeliveryOmissions } from "../../symbols/acceptance/symbols-prebuild-policy.mjs";
import { bindCollectionEvidence } from "./source-collection-evidence-binding.mjs";

export function semanticCoreProject({
  project,
  snapshot,
  tolerateFailures,
  sourceOnlyFallback,
  refreshAdapters,
}) {
  const config = project.configuration;
  // Adapter refresh deliberately returns a freshly verified, non-retained
  // collection. It cannot supply the completed checkpoint required by core
  // reuse; collect delivery and semantic facts together through the normal path.
  if (
    tolerateFailures ||
    sourceOnlyFallback ||
    refreshAdapters ||
    (!config.clangd && !config.partialProviders?.length)
  )
    return null;
  if (config.partialProviders?.some((unit) => unit.variants !== undefined)) return null;
  // Legacy clangd captures did not include `selected` in their identity.
  // Explicit ranges prove the exact query domain independently of delivery.
  if (config.clangd && config.clangd.ranges === undefined) return null;
  const seeds = config.clangd
    ? clangdAuthoredDomain({
        selected: config.sourceFiles,
        config: config.clangd,
        snapshot,
      }).seeds
    : [];
  // Partial adapters consume (snapshot, config), never the document selection.
  // Keep their entire config, including seeds/platform/dependencies/budgets.
  return { ...project, configuration: { ...config, sourceFiles: seeds } };
}

export async function withPreparedSourceDelivery(options, run) {
  const project = semanticCoreProject(options);
  if (!project) return run(null);
  return withPreparedSourceCollection(
    {
      ...options,
      project,
      request: projectRequestKey(options.id, project),
      mode: "source-semantic-core",
    },
    run,
  );
}

export async function collectSourceDelivery(options, preparedCore) {
  const { cache, id, project, snapshot, request, onCollect = async () => {} } = options;
  const coreProject = semanticCoreProject(options);
  if (!coreProject) {
    await onCollect();
    return collectSourceWindows(options);
  }
  const coreRequest = projectRequestKey(id, coreProject),
    store = new ContentStore(cache);
  const execute = preparedCore
    ? (collect, consume) =>
        preparedCore.plan.decision === "reuse"
          ? preparedCore.reuse(consume)
          : preparedCore.collect(collect, consume)
    : (collect, consume) =>
        withSourceCollection(
          {
            ...options,
            project: coreProject,
            request: coreRequest,
            mode: "source-semantic-core",
          },
          collect,
          consume,
        );
  return execute(
    async () => {
      await onCollect();
      return collectSourceWindows({
        ...options,
        project: coreProject,
        request: coreRequest,
        semanticOnly: true,
      });
    },
    async (core) => {
      if (!core.collectionCheckpoint || core.failedUnits.length)
        throw Error("source delivery needs a completed semantic core");
      const fileWork = {};
      const files = Object.assign(
        Object.create(null),
        await withNavigationInput(cache, core.normalizedInput, async (input) => {
          const inventory = await input.describeFiles();
          Object.assign(fileWork, input.work);
          return inventory;
        }),
      );
      const additions = Object.create(null);
      let added = 0;
      for (const name of project.configuration.sourceFiles) {
        relativePath(name, "source-only indexed file");
        const entry = snapshot.files[name];
        if (!entry || isTestSource(name, entry))
          throw Error(`${id}: missing or excluded frozen source file ${name}`);
        if (files[name]) {
          if (files[name].hash !== entry.hash) throw Error("core delivery source differs: " + name);
          continue;
        }
        const bytes = await store.get(entry.hash);
        if (!bytes) throw Error("missing frozen delivery source: " + name);
        additions[name] = {
          text: new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(bytes),
          hash: entry.hash,
        };
        files[name] = { hash: entry.hash, language: null, scoped: false };
        added++;
      }
      const normalizedInput = added
        ? await extendNavigationSources(cache, core.normalizedInput, additions)
        : core.normalizedInput;
      const coverage = structuredClone(core.coverage),
        providers = { ...core.providers },
        byLanguage = new Map();
      for (const name of Object.keys(files)) {
        const language = snapshot.files[name]?.language ?? files[name].language ?? "source";
        byLanguage.set(language, (byLanguage.get(language) ?? 0) + 1);
      }
      for (const [language, count] of byLanguage) {
        coverage[language] ??= {
          status: "source-only",
          files: count,
          actions: {
            definition: "not-applicable",
            references: "not-applicable",
          },
        };
        coverage[language].files = count;
        if (coverage[language].status === "source-only")
          providers[language] = keyOf(
            "frozen-source-windows/1",
            snapshot.digest,
            project.configuration.sourceFiles,
            language,
          );
      }
      return {
        normalizedInput,
        readerSource: core.collectionCheckpoint,
        evidence: await bindCollectionEvidence(store, core, {
          snapshot: snapshot.digest,
          request,
        }),
        coverage,
        providers,
        scopedReports: core.scopedReports,
        failedUnits: [],
        unreadableSources: [],
        variantCompiled: core.variantCompiled,
        counts: { ...core.counts, sourceFiles: Object.keys(files).length },
        sourceOmissions: sourceDeliveryOmissions(snapshot.files, files),
        sourceDeliveryWork: {
          semanticCore: core.collectionWork,
          addedSourceFiles: added,
          fileWork,
          retainedSections: ["symbols", "occurrences", "hovers", "guides"],
          providerFactsRestored: core.collectionWork.providerCollections > 0,
          boundary:
            "Source-only additions reuse the authenticated semantic body and existing source windows. File metadata is read for coverage; unchanged source text and semantic records are not restored after inventory admission. Source/context changes still invalidate collection.",
        },
      };
    },
  );
}
