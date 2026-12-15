/** Rebuild only the reader layer of an independently unchanged provider base. */
import { offlineReaderAdapter } from "../lsp/symbols-lsp-cache-identity.mjs";
import path from "node:path";
import { readSemanticCheckpoint as readFile } from "../../semantic/article/semantic-checkpoint-transaction.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/storage-access.mjs";
import { readRawQueryObject } from "../../storage/query/raw-query-codec.mjs";
import { normalizeOfflineReader } from "../reader/symbols-reader-offline-normalize.mjs";
import { attachLspReaderDelivery } from "../lsp/reader/symbols-lsp-reader-native.mjs";
import { capturedWorkspaceSymbolPlan } from "../workspace/captured-workspace-symbol-plan.mjs";

export async function offlineReaderRecipe(cache, identity, { configuration, normalization }) {
  if (!offlineReaderAdapter(configuration)) return null;
  const receipt = JSON.parse(await readFile(path.join(cache, "complete-raw-readers", identity + ".json")));
  if (receipt.identity !== identity || receipt.completed !== true)
    throw Error("reader recipe has no complete raw receipt");
  const raw = await readRawQueryObject(new ContentStore(cache), receipt.capture);
  if (raw.identity !== identity || raw.schema !== "CompleteRawLspReader/1" || raw.sourceStorage !== "cas/1")
    return null;
  const workspace = await capturedWorkspaceSymbolPlan(
    configuration,
    raw.raw,
    normalization.workspaceSymbolStrategy,
  );
  return {
    schema: "OfflineReaderRecipe/1",
    identity,
    reference: receipt.capture,
    configuration: {
      backend: configuration.backend,
      language: configuration.language,
      ...(configuration.language === "go" ? { protocol: "lsp" } : {}),
      server: {
        command: configuration.server.command,
        version: configuration.server.version,
        sha256: configuration.server.sha256,
        ...(configuration.server.sourceBuild ? { sourceBuild: configuration.server.sourceBuild } : {}),
      },
    },
    normalization: { ...normalization, workspaceSymbolStrategy: workspace.strategy },
  };
}

export async function rebuildProviderReader(
  store,
  output,
  { baseImplementation, readerConversion, configuration },
) {
  const recipe = output.readerFeatures?.offlineNormalization;
  if (recipe?.schema !== "OfflineReaderRecipe/1")
    throw Error("provider has no offline reader reconstruction recipe");
  const { schema, ...input } = recipe;
  const recorded = input.configuration.server;
  const installed = configuration.server;
  // Older recipes omitted source-build evidence. The verified provider base
  // can recover it only from the same frozen executable and version.
  const replayConfiguration =
    !recorded.sourceBuild &&
    installed?.sourceBuild &&
    installed.version === recorded.version &&
    installed.sha256 === recorded.sha256
      ? { ...input.configuration, server: { ...recorded, sourceBuild: installed.sourceBuild } }
      : input.configuration;
  const normalization = {
    ...input.normalization,
    context: keyOf(
      "offline-provider-reader-context/1",
      recipe.identity,
      baseImplementation,
      readerConversion,
      recipe.normalization,
    ),
    toolDigest: keyOf(recipe.configuration.server.sha256, readerConversion),
  };
  const rebuilt = await normalizeOfflineReader({
    ...input,
    configuration: replayConfiguration,
    normalization,
    store,
  });
  const result = structuredClone(output),
    oldReader = result.readerFeatures;
  for (const name of oldReader.delivery?.sourceOnly ?? []) {
    const file = result.files[name];
    if (!file || file.semanticScope?.reason !== "reader-feature-target")
      throw Error("reader-only source ownership differs");
    result.closure.totals.sourceBytes -= Buffer.byteLength(file.text);
    delete result.files[name];
  }
  if (!Number.isSafeInteger(result.closure?.totals?.sourceBytes) || result.closure.totals.sourceBytes < 0)
    throw Error("invalid provider base source accounting");
  const updatedRecipe = {
    ...recipe,
    configuration: {
      ...replayConfiguration,
      ...(recipe.configuration.backend === "go" ? { protocol: "lsp" } : {}),
    },
    normalization: {
      ...recipe.normalization,
      workspaceSymbolStrategy: rebuilt.provenance.workspaceSymbolStrategy,
    },
  };
  const answers = {
    ...rebuilt.features,
    offlineNormalization: updatedRecipe,
    ...(oldReader.upstream ? { upstream: oldReader.upstream } : {}),
    rawReplay: rebuilt.metrics,
  };
  return attachLspReaderDelivery(result, answers, rebuilt.sources);
}
