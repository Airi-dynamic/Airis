/** Native adapter admission boundary. Its completed facts/readers remain valid
 * independently of sibling adapters and final document/delivery identities. */
import { keyOf, digest } from "../../storage/content-identity.mjs";
import { runNativeProvider, nativeLanguages } from "../providers/symbols-native.mjs";
import { cachedNativeProvider } from "../providers/symbols-provider-cache.mjs";
import { auditSnapshot } from "../symbols-snapshot.mjs";
import { validateSemanticOutput } from "../symbols-validation.mjs";
import { transientIndexFailure } from "../../authoring/comments/gate-policy.mjs";
import { normalizeCapabilities } from "./symbols-prebuild-policy.mjs";

export async function collectNativeUnit({
  cache,
  id,
  snapshot,
  config,
  request,
  variantRun,
  prepareWorkspace,
  sharedOutputs,
  refreshAdapters = false,
}) {
  const outputKey = keyOf(snapshot.digest, config);
  let workspaceAcquisitions = 0;
  const collect = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await cachedNativeProvider(cache, snapshot, config, async () => {
          const directory = await prepareWorkspace();
          workspaceAcquisitions++;
          const value = await runNativeProvider(directory, snapshot, config, {
            refreshAdapter: refreshAdapters,
          });
          // A provider checkpoint cannot bless bytes changed by the service or a
          // concurrent writer, even if an outer project merge later fails.
          await auditSnapshot(snapshot, directory);
          return value;
        });
      } catch (error) {
        if (attempt >= 2 || !transientIndexFailure(error)) throw error;
      }
    }
  };
  // Platform variants can reach a common non-Go adapter at the same time.
  // Share only the producer. Each variant still owns its evidence and clone.
  let pending = sharedOutputs?.get(outputKey);
  if (!pending) {
    pending = collect();
    sharedOutputs?.set(outputKey, pending);
  }
  let output;
  try {
    output = await pending;
  } catch (error) {
    if (sharedOutputs?.get(outputKey) === pending) sharedOutputs.delete(outputKey);
    throw error;
  }
  if (sharedOutputs) output = structuredClone(output);
  const proof = await validateSemanticOutput(cache, output, {
    snapshot: snapshot.digest,
    request,
    buildContext: variantRun ?? keyOf(config),
  });
  const unresolved =
    typeof output.unresolved === "number" ? output.unresolved : (output.unresolved?.length ?? 0);
  if (!Number.isSafeInteger(unresolved) || unresolved < 0)
    throw Error(`${id}: invalid unresolved semantic role count from ${output.backend}`);
  if (unresolved)
    throw Error(
      `${id}: ${output.backend} left ${unresolved} source roles without a verified target or specific dynamic-resolution reason`,
    );
  if (output.diagnostics?.length)
    throw Error(`${id}: ${output.backend} reported semantic diagnostics: ${output.diagnostics.join("; ")}`);
  if (output.dynamic !== undefined && !Array.isArray(output.dynamic))
    throw Error(`${id}: invalid dynamic role diagnostics from ${output.backend}`);
  for (const item of output.dynamic ?? []) {
    const file = output.files?.[item.file];
    if (
      !file ||
      !Number.isSafeInteger(item.start) ||
      item.start < 0 ||
      item.start >= Buffer.byteLength(file.text) ||
      typeof item.reason !== "string" ||
      !item.reason.trim()
    )
      throw Error(`${id}: dynamic role lacks a frozen source location or specific reason`);
  }
  if (output.invalid !== undefined && !Array.isArray(output.invalid))
    throw Error(`${id}: invalid source-error diagnostics from ${output.backend}`);
  for (const item of output.invalid ?? []) {
    const file = output.files?.[item.file];
    if (
      !file ||
      !Number.isSafeInteger(item.start) ||
      !Number.isSafeInteger(item.end) ||
      item.start < 0 ||
      item.end <= item.start ||
      item.end > Buffer.byteLength(file.text) ||
      typeof item.reason !== "string" ||
      !item.reason.trim()
    )
      throw Error(`${id}: invalid historical source error lacks an exact token and reason`);
  }
  for (const [name, file] of Object.entries(output.files))
    if (digest(file.text) !== file.hash || (snapshot.files[name] && snapshot.files[name].hash !== file.hash))
      throw Error(`frozen source mismatch: ${name}`);
  const capabilities = {};
  for (const [language, actions] of Object.entries(output.capabilities ?? {})) {
    if (!nativeLanguages[config.backend].includes(language))
      throw Error(`${id}: ${config.backend} claimed an unrelated language: ${language}`);
    capabilities[language] = normalizeCapabilities(config.backend, actions, output.closure);
  }
  return {
    facts: {
      files: output.files,
      symbols: output.symbols,
      occurrences: output.occurrences,
      ...(output.hovers !== undefined ? { hovers: output.hovers } : {}),
      guides: output.guides ?? [],
    },
    readerCollections: output.readerFeatures ? [output.readerFeatures] : [],
    evidence: [proof],
    failedUnits: [],
    coverage: {},
    counts: {
      sourceFiles: Object.keys(output.files).length,
      symbols: output.symbols.length,
      occurrences: output.occurrences.length,
      guides: output.guides?.length ?? 0,
    },
    nativeUnit: {
      backend: output.backend,
      toolDigest: output.toolDigest ?? null,
      compiled: output.compiled,
      capabilities,
      closure: output.closure ?? null,
      unresolved,
      dynamicCount: output.dynamic?.length ?? 0,
      invalid: output.invalid ?? [],
      reportedDiagnosticsCount: (output.reportedDiagnostics ?? []).reduce(
        (n, item) => n + (item.diagnostics?.length ?? 0),
        0,
      ),
    },
    workspaceAcquisitions,
  };
}
