/** Frozen source/provider collection, independent of navigation packing.
 * This entry's complete module closure is the merged-input producer identity.
 * Semantic evidence, partial-unit rollback and source checks remain here. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/store.mjs";
import { serializeError } from "../../execution/diagnostics.mjs";
import { cpuWorkers, compilerResources } from "../../execution/execution-access.mjs";
import { runCapture } from "../../execution/workers/capture-task-scheduler.mjs";
import { relativePath } from "../symbols-contract.mjs";
import { isTestSource } from "../symbols-scope.mjs";
import { materializeSnapshot, auditSnapshot } from "../symbols-snapshot.mjs";
import { runNativeProvider, nativeLanguages, lspBuildIdentity } from "../providers/symbols-native.mjs";
import { cachedNativeProvider } from "../providers/symbols-provider-cache.mjs";
import { runClangdPartial, CLANGD_QUERY_ABI } from "../clangd/symbols-clangd.mjs";
import { compactClangdProjection } from "../clangd/clangd-projection.mjs";
import { validateSemanticOutput, semanticFailures } from "../symbols-validation.mjs";
import { fatalPreparationFailure, transientIndexFailure } from "../../authoring/comments/gate-policy.mjs";
import { SourceUnitTransaction } from "../../authoring/maintenance/source-unit-transaction.mjs";
import {
  mergeDeliveredFile,
  admitPartialCapability,
  admitPartialAnswerUnit,
  mergePartialAnswers,
  sourceDeliveryOmissions,
  hasCompleteSemanticCoverage,
  normalizeCapabilities,
  persistMonolithicProjection,
  decodeMonolithicProjection,
} from "./symbols-prebuild-policy.mjs";

export class SourceProviderCacheMiss extends Error {}

export async function collectSourceWindows({
  cache,
  id,
  project,
  snapshot,
  request,
  scopeImplementation,
  collectionTask,
  sharedWorkspace,
  tolerateFailures = false,
  sourceOnlyFallback = false,
  refreshAdapters = false,
  semanticOnly = false,
  reuseOnly = false,
}) {
  const selected = project.configuration.sourceFiles,
    partialProviders = project.configuration.partialProviders ?? [];
  if (
    !Array.isArray(selected) ||
    (!selected.length && !(semanticOnly && partialProviders.length)) ||
    new Set(selected).size !== selected.length ||
    !Array.isArray(partialProviders)
  )
    throw Error(id + ": invalid frozen source collection configuration");
  const journal = new SourceUnitTransaction(),
    store = new ContentStore(cache),
    files = journal.object(),
    semantic = journal.object(),
    providers = journal.object(),
    coverage = journal.object(),
    partialUnits = journal.object(),
    symbols = journal.map(),
    guides = journal.map(),
    seedOwners = journal.map(),
    occurrences = [],
    hovers = [],
    evidence = [];
  const scopedReports = [],
    readerCollections = [],
    partialAnswers = [];
  const failedUnits = [],
    unreadableSources = [];
  // The cache reader authenticates captures before reaching this live fallback.
  async function collectMissing(backend, collect) {
    if (reuseOnly) throw new SourceProviderCacheMiss(`${id}: ${backend} needs native collection`);
    return collect();
  }
  async function runUnit(provider, configuration, collect) {
    // A unit is adopted atomically. Validation after a native response must
    // never leave its unverified symbols/files in an otherwise valid graph.
    const lists = [occurrences, hovers, evidence, scopedReports, readerCollections, partialAnswers];
    for (let attempt = 0; ; attempt++) {
      const transaction = journal.begin(lists);
      try {
        const result = await collect();
        transaction.commit();
        return result;
      } catch (error) {
        transaction.rollback();
        if (error instanceof SourceProviderCacheMiss || !tolerateFailures || fatalPreparationFailure(error))
          throw error;
        if (attempt < 2 && transientIndexFailure(error)) continue;
        failedUnits.push({
          provider,
          context: keyOf(configuration),
          reason: error.message,
          evidence: serializeError(error),
        });
        console.warn(`[symbols:degraded] ${id}/${provider}: ${error.message}`);
        return;
      }
    }
  }
  for (const name of semanticOnly ? [] : selected) {
    if (!sourceOnlyFallback && isTestSource(name, snapshot.files[name]))
      throw Error(`${id}: selected source is an excluded test: ${name}`);
    relativePath(name, "source-only indexed file");
    const entry = snapshot.files[name];
    if (!entry) throw Error(`${id}: missing frozen source file ${name}`);
    const bytes = await store.get(entry.hash);
    if (!bytes) throw Error(`${id}: missing or corrupt frozen source object ${name}`);
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch (error) {
      if (!sourceOnlyFallback || error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
      unreadableSources.push({ file: name, reason: "not-utf8", hash: entry.hash });
      continue;
    }
    files[name] = { text, hash: entry.hash };
  }
  async function collectClangd(withGoOverlap) {
    await runUnit("clangd", project.configuration.clangd, async () => {
      const projectionKey = keyOf(
        "required-diagnostics/1",
        CLANGD_QUERY_ABI,
        scopeImplementation,
        request,
        snapshot.digest,
      );
      const projectionFile = path.join(cache, "projections", projectionKey + ".json");
      let output;
      try {
        const saved = JSON.parse(await readFile(projectionFile, "utf8"));
        if (saved.key === projectionKey && saved.snapshot === snapshot.digest) {
          const bytes = await new ContentStore(cache).get(saved.digest);
          if (bytes) {
            const candidate = decodeMonolithicProjection(bytes, saved.recordEncoding);
            if (
              candidate.backend === "clangd" &&
              semanticFailures(candidate).length === 0 &&
              candidate.toolVersion?.includes(`clangd version ${project.configuration.clangd.toolVersion}`) &&
              Array.isArray(candidate.symbols) &&
              Array.isArray(candidate.occurrences)
            )
              output = compactClangdProjection(candidate);
          }
        }
      } catch {
        /* Missing or damaged projection: ask the frozen project database again. */
      }
      if (!output) {
        output = await cachedNativeProvider(
          cache,
          snapshot,
          { backend: "clangd", ...project.configuration.clangd },
          () =>
            collectMissing("clangd", () =>
              withGoOverlap(() =>
                runClangdPartial({
                  cache,
                  snapshot,
                  selected,
                  config: project.configuration.clangd,
                  onProgress: (progress) =>
                    collectionTask.update({
                      label: `clangd ${id} · ${progress.file}`,
                      completed: progress.symbols,
                      unit: "符号",
                    }),
                }),
              ),
            ),
        );
        output = compactClangdProjection(output);
        await persistMonolithicProjection(cache, projectionFile, projectionKey, snapshot, output, id);
      }
      for (const [name, file] of Object.entries(output.files)) {
        const generated = output.generatedFiles?.[name];
        const verifiedGenerated =
          generated?.hash === file.hash &&
          snapshot.files[generated.source]?.hash === generated.sourceHash &&
          generated.generator === project.configuration.clangd.protocVersion;
        if (
          (!verifiedGenerated && snapshot.files[name]?.hash !== file.hash) ||
          (files[name] && files[name].hash !== file.hash)
        )
          throw Error(`${id}: clangd returned source outside the frozen snapshot: ${name}`);
        files[name] = file;
      }
      evidence.push(await validateSemanticOutput(cache, output, { snapshot: snapshot.digest, request }));
      if (output.readerFeatures) readerCollections.push(output.readerFeatures);
      if (output.closure) scopedReports.push(output.closure);
      for (const symbol of output.symbols) symbols.set(symbol.id, symbol);
      for (const occurrence of output.occurrences) occurrences.push(occurrence);
      for (const hover of output.hovers) hovers.push(hover);
      for (const name of output.compiled)
        journal.add((semantic[snapshot.files[name]?.language ?? "cpp"] ??= new Set()), name);
      for (const language of new Set(
        output.compiled.map((name) => snapshot.files[name]?.language ?? "cpp"),
      )) {
        if (!output.capabilities[language]) throw Error(`${id}: clangd omitted ${language} capability`);
        coverage[language] = {
          status: "partial",
          files: 0,
          actions: output.capabilities[language],
          details: {
            definition: "compiler-proven subset; unresolved targets are omitted",
            references: "compiler-proven subset; unresolved targets are omitted",
          },
        };
        providers[language] = keyOf(output.backend, output.toolDigest, project.configuration.clangd);
      }
    });
  }
  if (project.configuration.clangd || partialProviders.length) {
    let workspacePromise = sharedWorkspace ? Promise.resolve(sharedWorkspace) : null;
    const workspaceFor = () => (workspacePromise ??= materializeSnapshot(snapshot, cache));
    const collectPartial = (config) =>
      cachedNativeProvider(cache, snapshot, config, () =>
        collectMissing(config.backend, async () =>
          runNativeProvider(await workspaceFor(), snapshot, config, { refreshAdapter: refreshAdapters }),
        ),
      );
    // Each context owns its compiler process, build state and cache identity.
    // Run those processes concurrently; adoption below stays in declared order
    // so rollback, seed ownership and capability admission are unchanged.
    const valid = partialProviders.filter((config) => config && nativeLanguages[config.backend]);
    const providerBytes = 4 * 2 ** 30;
    const lanes = cpuWorkers({ perWorkerBytes: providerBytes, items: valid.length });
    const prefetched = new Map();
    let active = 0;
    const waiting = [];
    const slot = async (work) => {
      if (active >= lanes) await new Promise((resolve) => waiting.push(resolve));
      active++;
      try {
        return await work();
      } finally {
        active--;
        waiting.shift()?.();
      }
    };
    // Contexts that resolve to the same derived build state share its
    // analysis workspace; keep those in order behind one another.
    const chains = new Map();

    const schedule = (config, resources) => {
      if (prefetched.has(config)) return;
      const state = lspBuildIdentity(snapshot, config),
        previous = chains.get(state) ?? Promise.resolve();
      const pending = previous
        .catch(() => {})
        .then(() =>
          slot(() =>
            resources
              ? runCapture({ exclusive: true, resources }, () => collectPartial(config))
              : collectPartial(config),
          ),
        );
      pending.catch(() => {});
      chains.set(state, pending);
      prefetched.set(config, pending);
    };
    // Only an actual clangd miss benefits from overlapping cold compiler work.
    // Keep eight C++ sessions when starting multiple independent Go servers.
    // A smaller lease can overlap one server with four isolated clangd sessions
    // and their issuer. Both cases charge two CPUs and one provider share per Go server.
    const withGoOverlap = async (run) => {
      const plan = compilerResources();
      if (
        ["indexJobs", "fileLanes", "queryLanes", "serverLanes"].some(
          (name) => project.configuration.clangd[name] !== undefined,
        )
      )
        return run();
      const wide = Math.min(
        Math.floor((plan.workers - 8) / 2),
        Math.floor((plan.memoryBytes - 16 * 2 ** 30) / providerBytes),
      );
      const single =
        project.configuration.clangd.queryBarrierPolicy === "synchronous-native-index/1" &&
        plan.workers >= 7 &&
        plan.memoryBytes >= 8 * 2 ** 30 + providerBytes
          ? 1
          : 0;
      const max = Math.min(
        Math.max(wide, single),
        Math.floor(plan.workers / 4),
        plan.io - 1,
        plan.compression - 1,
      );
      if (max < 1) return run();
      // Do not jump over another consumer of the same derived build state.
      const first = new Map();
      for (const config of valid) {
        const state = lspBuildIdentity(snapshot, config);
        if (!first.has(state)) first.set(state, config);
      }
      // Use frozen source sizes as a proxy for the number of positions.
      // Whole-module configurations omit seeds, so use their selected files.
      const goSourceBytes = (config) => {
        if (config.backend !== "go" || !config.server) return 0;
        let names = config.scope?.seeds;
        if (!names?.length) {
          if (!config.frozenGoModule || !config.module || config.scope?.deliveryPolicy !== "frozen-targets")
            return 0;
          const prefix = config.module + "/";
          names = selected.filter((name) => name.startsWith(prefix) && name.endsWith(".go"));
        }
        return names.reduce((sum, name) => sum + (snapshot.files[name]?.bytes ?? 1), 0);
      };
      const queue = [...first.values()]
        .map((config) => ({ config, bytes: goSourceBytes(config) }))
        .filter(({ bytes }) => bytes > 0)
        .sort((a, b) => b.bytes - a.bytes)
        .map(({ config }) => config);
      const slots = Math.min(max, queue.length);
      if (!slots) return run();
      await workspaceFor();
      // Reuse the same Go share while clangd is still busy. Leave unstarted
      // contexts for the ordinary pool as soon as the C++ lease ends.
      const share = { ...plan, workers: 2, memoryBytes: providerBytes, io: 1, compression: 1 };
      const startNext = () => {
        const config = queue.shift();
        if (!config) return;
        schedule(config, share);
        prefetched.get(config).then(startNext, () => {});
      };
      for (let i = 0; i < slots; i++) startNext();
      const resources = {
        ...plan,
        workers: plan.workers - 2 * slots,
        memoryBytes: plan.memoryBytes - providerBytes * slots,
        io: plan.io - slots,
        compression: plan.compression - slots,
      };
      try {
        return await runCapture({ exclusive: true, resources }, run);
      } finally {
        queue.length = 0;
      }
    };
    const takeOutput = (config) => {
      const pending = prefetched.get(config);
      prefetched.delete(config);
      return pending ?? collectPartial(config);
    };
    try {
      if (project.configuration.clangd) await collectClangd(withGoOverlap);
      if (lanes > 1) for (const config of valid) schedule(config);
      for (const config of partialProviders) {
        await runUnit(config?.backend ?? "unknown", config, async () => {
          if (!config || !nativeLanguages[config.backend])
            throw Error(`${id}: unsupported partial semantic provider`);
          const output = await takeOutput(config);
          if (output.readerFeatures) readerCollections.push(output.readerFeatures);
          evidence.push(
            await validateSemanticOutput(cache, output, {
              snapshot: snapshot.digest,
              request,
              buildContext: keyOf(config),
            }),
          );
          if (output.closure) scopedReports.push(output.closure);
          const unresolved =
            typeof output.unresolved === "number" ? output.unresolved : (output.unresolved?.length ?? 0);
          if (
            !Array.isArray(output.compiled) ||
            !output.compiled.length ||
            unresolved ||
            output.diagnostics?.length ||
            output.invalid?.length
          )
            throw Error(`${id}: ${config.backend} did not verify its selected historical syntax`);
          for (const name of output.compiled) {
            if (!snapshot.files[name] || snapshot.files[name].role === "dependency")
              throw Error(`${id}: ${config.backend} compiled an untracked project file: ${name}`);
            // A unit compiles (opens) navigation targets beyond its seeds; only
            // seeds are exclusive, enforced in mergePartialAnswers.
            journal.add((semantic[snapshot.files[name].language] ??= new Set()), name);
          }
          for (const [name, file] of Object.entries(output.files)) {
            // runNativeProvider has authenticated frozen external declarations and
            // toolchain inputs. Do not discard those proven targets in the partial
            // path used by mixed-language historical projects.
            if (
              (snapshot.files[name]
                ? snapshot.files[name].hash !== file.hash
                : !name.startsWith("@dependencies/")) ||
              (files[name] && files[name].hash !== file.hash)
            )
              throw Error(`${id}: ${config.backend} returned a source outside the frozen snapshot: ${name}`);
            files[name] = mergeDeliveredFile(files[name], file);
          }
          for (const symbol of output.symbols) {
            if (symbols.has(symbol.id) && canonical(symbols.get(symbol.id)) !== canonical(symbol))
              throw Error(`${id}: conflicting partial symbol ${symbol.id}`);
            symbols.set(symbol.id, symbol);
          }
          for (const guide of output.guides ?? []) {
            if (guides.has(guide.id) && canonical(guides.get(guide.id)) !== canonical(guide))
              throw Error(`${id}: conflicting partial guide ${guide.id}`);
            guides.set(guide.id, guide);
          }
          const answers = {
            seeds: config.scope?.seeds ?? output.closure?.seeds ?? output.compiled,
            occurrences: output.occurrences,
            hovers: output.hovers ?? [],
          };
          try {
            admitPartialAnswerUnit(answers, seedOwners, partialAnswers.length);
          } catch (error) {
            throw Error(`${id}: ${config.backend} ${error.message}`, { cause: error });
          }
          partialAnswers.push(answers);
          for (const [language, raw] of Object.entries(output.capabilities ?? {})) {
            if (!nativeLanguages[config.backend].includes(language))
              throw Error(`${id}: ${config.backend} claimed unrelated language ${language}`);
            const normalized = normalizeCapabilities(config.backend, raw, output.closure);
            admitPartialCapability(
              { coverage, providers, units: partialUnits },
              id,
              language,
              keyOf(output.backend, output.toolDigest ?? null, config),
              normalized,
            );
          }
        });
      }
    } finally {
      // A failed adoption must not leave sibling compiler processes running.
      await Promise.allSettled(prefetched.values());
    }
    const workspace = workspacePromise && (await workspacePromise.catch(() => null));
    if (workspace && !sharedWorkspace) await auditSnapshot(snapshot, workspace);
  }
  {
    const merged = mergePartialAnswers(partialAnswers);
    for (const occurrence of merged.occurrences) occurrences.push(occurrence);
    for (const hover of merged.hovers) hovers.push(hover);
    for (const symbol of merged.dropped) symbols.delete(symbol);
  }
  const byLanguage = Object.create(null);
  for (const name of Object.keys(files)) {
    const language = snapshot.files[name]?.language ?? files[name].language ?? "source";
    (byLanguage[language] ??= new Set()).add(name);
  }
  for (const [language, names] of Object.entries(byLanguage)) {
    if (coverage[language]) {
      const expected = Object.entries(snapshot.files)
        .filter(([, file]) => file.role !== "dependency" && file.language === language)
        .map(([name]) => name);
      coverage[language].status = hasCompleteSemanticCoverage(
        coverage[language].actions,
        expected,
        semantic[language],
      )
        ? "complete"
        : "partial";
      coverage[language].files = names.size;
      continue;
    }
    coverage[language] = {
      status: "source-only",
      files: names.size,
      actions: { definition: "not-applicable", references: "not-applicable" },
    };
    providers[language] = keyOf("frozen-source-windows/1", snapshot.digest, selected, language);
  }
  for (const language of Object.keys(semantic))
    if (!coverage[language] || coverage[language].status === "source-only")
      throw Error(`${id}: partial semantic provider omitted capability for ${language}`);
  return {
    facts: {
      files: journal.unwrap(files),
      occurrences,
      ...(project.configuration.clangd || hovers.length ? { hovers } : {}),
      symbols: [...symbols.values()],
      guides: [...guides.values()],
    },
    evidence,
    readerCollections,
    coverage: journal.unwrap(coverage),
    providers: journal.unwrap(providers),
    scopedReports,
    failedUnits,
    unreadableSources,
    transactionWork: { ...journal.work },
    variantCompiled: [...(semantic.go ?? [])].sort(),
    counts: {
      sourceFiles: Object.keys(files).length,
      symbols: symbols.size,
      guides: guides.size,
      occurrences: occurrences.length,
    },
    sourceOmissions: sourceDeliveryOmissions(snapshot.files, files),
  };
}
