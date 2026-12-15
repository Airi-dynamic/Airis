/** Full native provider collection, independently retained from delivery. */
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/store.mjs";
import { serializeError } from "../../execution/diagnostics.mjs";
import { projectRequestKey } from "../symbols-contract.mjs";
import { isTestSource } from "../symbols-scope.mjs";
import { materializeSnapshot, auditSnapshot } from "../symbols-snapshot.mjs";
import { nativeLanguages, nativeSourceNames } from "../providers/symbols-native.mjs";
import { collectNativeUnit } from "./symbols-native-unit-collection.mjs";
import { withSourceCollection } from "../../source/verification/source-collection-checkpoint.mjs";
import {
  withNavigationInput,
  captureNavigationInput,
} from "../../navigation/inputs/navigation-input-capture.mjs";
import { mergeNativeInputs } from "./native-merge-generation.mjs";
import { bindCollectionEvidence } from "../../source/verification/source-collection-evidence-binding.mjs";
import { fatalPreparationFailure } from "../../authoring/comments/gate-policy.mjs";
import { mergeCapabilityDetails, semanticCoverageStatus } from "./symbols-prebuild-policy.mjs";

export async function collectNativeProject({
  cache,
  id,
  project,
  snapshot,
  variantRun,
  sharedOutputs,
  sharedWorkspace,
  sharedWorkspaceProvider,
  requestOverride,
  tolerateFailures = false,
  refreshAdapters = false,
  materializeFacts = true,
}) {
  const configuration = project.configuration;
  const supported = new Set(configuration.providers.flatMap((p) => nativeLanguages[p.backend] ?? []));
  const missing = new Set(),
    unclassified = [];
  const expected = new Map();
  for (const [name, file] of Object.entries(snapshot.files)) {
    if (file.role === "dependency" || isTestSource(name, file)) continue;
    if (file.language) {
      if (!supported.has(file.language)) missing.add(file.language);
      const names = expected.get(file.language) ?? [];
      const units = configuration.providers.filter((unit) =>
        nativeLanguages[unit.backend]?.includes(file.language),
      );
      if (units.some((unit) => !Array.isArray(unit.scope?.seeds) || unit.scope.seeds.includes(name)))
        names.push(name);
      expected.set(file.language, names);
    } else if (file.kind === "unclassified" && typeof configuration.dataFiles?.[name] !== "string")
      unclassified.push(name);
  }
  for (const [name, reason] of Object.entries(configuration.dataFiles ?? {}))
    if (!reason.trim() || snapshot.files[name]?.kind !== "unclassified")
      throw Error(`data audit must name an unclassified frozen path with a reason: ${name}`);
  if (!tolerateFailures && (missing.size || unclassified.length))
    throw Error(
      `${id}: semantic prebuild is incomplete; unsupported languages=[${[...missing].sort()}]; unaudited paths=[${unclassified.join(", ")}]`,
    );
  let workspace,
    workspaceAcquisitions = 0;
  const prepareWorkspace = async () => {
    if (!workspace) {
      workspace = await (sharedWorkspaceProvider
        ? sharedWorkspaceProvider()
        : materializeSnapshot(snapshot, cache));
      if (sharedWorkspace && workspace !== sharedWorkspace)
        throw Error("shared native workspace identity changed");
      workspaceAcquisitions++;
    }
    return workspace;
  };
  const compiled = new Set(),
    providers = {},
    inputs = [];
  const diagnostics = [];
  const evidence = [];
  const semanticScopes = [],
    readerSources = [],
    readerCollections = [],
    nativeUnitWork = [];
  const capabilities = {},
    capabilityDetails = {};
  const failedUnits = [];
  // One native unit at a time: no nested pool oversubscription or per-token subprocesses.
  const providerSlots = new Map();
  for (const config of configuration.providers) {
    // Stable within a backend's declared order; a changed configuration still
    // has a different authenticated capture and is never treated as unchanged.
    const ordinal = providerSlots.get(config.backend) ?? 0;
    providerSlots.set(config.backend, ordinal + 1);
    const unitKey = config.backend + ":" + ordinal;
    // The expected inventory above already excludes tests and dependencies.
    // A configured test-only language has no production capability to attest;
    // do not invoke its adapter or manufacture a completion receipt for it.
    if (!nativeSourceNames(snapshot, config.backend).length) continue;
    let output, unitEvidence;
    try {
      // The unit request excludes siblings and the final delivery alias, but
      // retains the complete config, frozen inventory and validation context.
      const unitId = "native-unit:" + config.backend,
        unitRequest = keyOf("NativeUnit/1", snapshot.digest, config, variantRun ?? null);
      const unitProject = { configuration: { providers: [config] } };
      await withSourceCollection(
        {
          cache,
          id: unitId,
          project: unitProject,
          snapshot,
          request: unitRequest,
          mode: "native-unit",
          variantRun,
          refreshAdapters,
        },
        () =>
          collectNativeUnit({
            cache,
            id,
            snapshot,
            config,
            request: unitRequest,
            variantRun,
            prepareWorkspace,
            sharedOutputs,
            refreshAdapters,
          }),
        async (unit) => {
          output = unit.nativeUnit;
          unitEvidence = await bindCollectionEvidence(new ContentStore(cache), unit, {
            snapshot: snapshot.digest,
            request: requestOverride ?? projectRequestKey(id, project),
          });
          if (unit.collectionCheckpoint) readerSources.push(unit.collectionCheckpoint);
          else if (refreshAdapters) readerCollections.push(...(await unit.loadReaders()));
          else throw Error("native unit lacks a completed checkpoint");
          nativeUnitWork.push({
            config: keyOf(config),
            ...unit.collectionWork,
            mergeInput: { materializations: 0, inputPagesRead: 0, inputBytesRead: 0 },
          });
          inputs.push({ backend: config.backend, unitKey, input: unit.normalizedInput });
        },
      );
    } catch (error) {
      if (!tolerateFailures || fatalPreparationFailure(error)) throw error;
      failedUnits.push({
        provider: config.backend,
        context: keyOf(config),
        reason: error.message,
        code: error.code ?? null,
        evidence: serializeError(error),
      });
      continue;
    }
    if (output.closure) semanticScopes.push(output.closure);
    evidence.push(...unitEvidence);
    const unresolved =
      typeof output.unresolved === "number" ? output.unresolved : (output.unresolved?.length ?? 0);
    for (const name of output.compiled) compiled.add(name);
    for (const [language, normalized] of Object.entries(output.capabilities)) {
      if (capabilities[language] && canonical(capabilities[language]) !== canonical(normalized.actions))
        throw Error(`${id}: conflicting semantic capability: ${language}`);
      capabilities[language] = normalized.actions;
      if (normalized.details)
        capabilityDetails[language] = mergeCapabilityDetails(capabilityDetails[language], normalized.details);
    }
    const identity = keyOf(output.backend, output.toolDigest ?? null, config);
    for (const language of nativeLanguages[config.backend]) {
      if (!expected.has(language)) continue;
      const values = providers[language] ?? [];
      values.push(identity);
      providers[language] = values;
    }
    diagnostics.push({
      backend: output.backend,
      unresolved,
      dynamic: output.dynamicCount,
      invalid: output.invalid ?? [],
      reportedDiagnostics: output.reportedDiagnosticsCount,
    });
  }
  return mergeNativeInputs(
    { cache, family: keyOf("native-family", id, snapshot.digest, variantRun ?? null), inputs },
    async (generation) => {
      const coverage = {};
      for (const [language, names] of expected) {
        const candidates = names.length ? [] : [...new Set(semanticScopes.flatMap((scope) => scope.files))];
        const summaries = await generation.fileSummaries(candidates);
        const imported = candidates
          .filter((name) => summaries.get(name)?.language === language && summaries.get(name)?.queried)
          .sort();
        if (!names.length && !imported.length) continue;
        const absent = names.filter((name) => !compiled.has(name));
        if (absent.length && !tolerateFailures && !(variantRun && language === "go"))
          throw Error(
            `${id}: ${language} source files outside all configured semantic units: ${absent.join(", ")}`,
          );
        coverage[language] = {
          status: !capabilities[language]
            ? "source-only"
            : variantRun && language === "go"
              ? "variant-partial"
              : semanticCoverageStatus(capabilities[language] ?? {}, absent.length === 0),
          files: names.length || imported.length,
          ...(imported.length ? { sourceScope: "imported-library-ranges" } : {}),
          actions: capabilities[language] ?? { definition: "not-applicable", references: "not-applicable" },
          ...(capabilityDetails[language] ? { details: capabilityDetails[language] } : {}),
        };
        providers[language] = keyOf([...(providers[language] ?? [])].sort());
      }
      let normalizedInput = generation.normalizedInput,
        counts = generation.counts;
      if (tolerateFailures) {
        const facts = await withNavigationInput(cache, normalizedInput, (input) => input.load()),
          files = facts.files;
        const store = new ContentStore(cache);
        for (const [name, entry] of Object.entries(snapshot.files)) {
          if (files[name] || entry.role === "dependency") continue;
          const bytes = await store.get(entry.hash);
          if (!bytes) throw Error(`missing frozen source: ${name}`);
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          files[name] = {
            text,
            hash: entry.hash,
            semanticScope: { status: "source-only", ranges: [], reason: "provider-unavailable" },
          };
          const language = entry.language ?? "source";
          if (!coverage[language]) {
            coverage[language] = {
              status: "source-only",
              files: 0,
              actions: { definition: "not-applicable", references: "not-applicable" },
            };
            providers[language] = keyOf("source-only", snapshot.digest, language);
          }
        }
        for (const [language, scope] of Object.entries(coverage))
          scope.files =
            Object.keys(files).filter((name) => (snapshot.files[name]?.language ?? "source") === language)
              .length || scope.files;
        normalizedInput = await captureNavigationInput(cache, facts);
        counts = { ...counts, sourceFiles: Object.keys(files).length };
      }
      // Verify compiler output against Git once again, not against mutable worktree contents.
      // A child checkpoint may outlive a failed parent variant assembly. Verify
      // its complete input inventory before that child can become reusable.
      if (workspace) await auditSnapshot(snapshot, workspace);
      // Each accepted unit already checked its source bytes; merging rejects
      // conflicting hashes. Do not repeat a full source sweep at this boundary.
      return {
        ...(materializeFacts
          ? { facts: await withNavigationInput(cache, normalizedInput, (input) => input.loadRetained()) }
          : { normalizedInput }),
        evidence,
        readerSources,
        readerCollections,
        coverage,
        providers,
        semanticScopes,
        diagnostics,
        failedUnits,
        nativeUnitWork,
        variantCompiled: [...compiled].filter((name) => snapshot.files[name]?.language === "go").sort(),
        workspaceAcquisitions,
        counts,
        indexDelta: generation.delta,
        indexGeneration: generation.identity,
        mergeWork: generation.work,
      };
    },
  );
}
