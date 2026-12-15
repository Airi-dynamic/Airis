import path from "node:path";
import { InputSnapshot } from "../storage/dependencies/inputs.mjs";
import { digest } from "../storage/content-identity.mjs";
import { DocumentCompilerSession } from "../document/document-session.mjs";
import { prepareSemanticArticle } from "../semantic/blocks/semantic-block-page.mjs";
import { UnitArticleState } from "../article/units/unit-article-state.mjs";
import { articleDeliveryPlanOf } from "../article/article-delivery-plan.mjs";
import { LogicalOutputCatalog } from "../logical/storage/logical-output-catalog.mjs";
import { compositionBoundary } from "../article/units/native-composition-unit-reader.mjs";
import { withLogicalDocumentSource } from "../logical/source/logical-document-source.mjs";
import { captureSourcePreparedReferences } from "../source/bindings/source-prepared-references.mjs";

/** The normal host supplies each source's admission, bindings and producer
 * recipes. Accepted source products are relocated without re-entering their
 * frontend; a host without accepted products retains the ordinary compiler
 * adapter. Both paths preserve the original source structure. */
export async function* prepareDslInspectionSourcePlans(options) {
  const { inventory, signal, projectionForSource } = options;
  if (!projectionForSource) {
    yield* preparedSourcePlans(options);
    return;
  }
  let completed = 0;
  for await (const source of options.sources ?? inventory.sources(signal)) {
    signal?.throwIfAborted();
    // The caller consumes the whole source while the generator is suspended.
    options.onProgress?.({ source: source.identity, completed });
    const projection = await projectionForSource?.(source, signal);
    // Expose the frozen input before opening syntax or contribution sessions.
    // A completed placed product does not need to replay this source at all.
    yield {
      key: source.identity,
      digest: source.digest,
      projection,
      prepare: async (operation) => {
        for await (const prepared of preparedSourcePlans({
          ...options,
          sources: [source],
          onProgress: undefined,
        }))
          return await operation(prepared);
      },
    };
    completed++;
  }
}

async function* preparedSourcePlans({
  root,
  inventory,
  sources,
  store,
  optionsForSource,
  acceptedSourceFor,
  pageRelative,
  signal,
  onProgress,
  onCompiled,
  onWork,
}) {
  let compiler,
    transientReferences,
    count = 0,
    productsReused = 0;
  try {
    for await (const source of sources ?? inventory.sources(signal)) {
      signal?.throwIfAborted();
      // This inventory never edits the previous source again. Retire its
      // syntax/unit session before capturing the next source, rather than
      // evicting it only after the next full frontend has already run.
      await transientReferences?.dispose();
      transientReferences = null;
      await compiler?.close();
      compiler = null;
      onProgress?.({ source: source.identity, completed: count });
      const sourcePath = path.join(root, source.identity),
        snapshot = new InputSnapshot(source.capture ? { [sourcePath]: JSON.parse(source.capture) } : {}),
        input = await snapshot.capture(sourcePath, true);
      if (input.hash !== source.digest) throw Error("DSL input changed after capture: " + source.identity);
      const accepted = await acceptedSourceFor?.({ source, pageRelative, signal });
      let compiled = accepted?.compiled;
      let options = accepted ? { blockRegions: { analysisKey: accepted.analysisKey } } : null;
      if (!accepted) {
        const raw = input.bytes.toString("utf8");
        options = await optionsForSource({ source, sourcePath, raw, pageRelative, signal });
        compiler = new DocumentCompilerSession({ maxEntries: 1 });
        ({ result: compiled } = await compiler.compile(
          raw,
          {
            ...options,
            sourcePath: options.sourcePath ?? sourcePath,
            webNamespace: digest(source.identity),
            ...(pageRelative == null
              ? {}
              : {
                  webLocation: {
                    source:
                      options.webLocation?.source ??
                      source.identity.replace(/^docs\//u, "").replace(/\.md$/u, ".html"),
                    target: pageRelative,
                  },
                }),
            signal,
          },
          {
            onTransientPreparedBlocks: async (document, blocks) => {
              transientReferences = await captureSourcePreparedReferences(document, blocks, store, signal);
              if (transientReferences)
                onWork?.({ logicalSourceTransientPreparedReferences: transientReferences.count });
            },
          },
        ));
      } else onWork?.({ dslInspectionSourceProductsReused: ++productsReused });
      signal?.throwIfAborted();
      if (!compiled.semanticDocument) throw Object.assign(compositionBoundary(), { source: source.identity });
      const preparedBlocks =
        transientReferences ??
        compiler?.preparedBlocks(compiled.semanticDocument, options.blockRegions.analysisKey);
      const legacy = async () => {
        const article = await prepareSemanticArticle(compiled.semanticDocument, {
            cacheRoot: store.root,
            analysisKey: options.blockRegions.analysisKey,
            preparedBlocks,
            inline: true,
            unitDelivery: true,
            purpose: "plan",
            sourceDocument: compiled,
            articleState: new UnitArticleState(),
            signal,
            onWork,
          }),
          plan = articleDeliveryPlanOf(article);
        if (!plan) throw Object.assign(compositionBoundary(), { source: source.identity });
        return plan;
      };
      const outputs = await LogicalOutputCatalog.open(store, signal);
      try {
        // Keep source-relative references to demo packages and standalone media
        // alongside the inspection source's other delivery resources.
        for (const [file, encoded] of Object.entries({
          ...compiled.inlineAppPayloads,
          ...compiled.mediaPayloads,
        })) {
          signal?.throwIfAborted();
          outputs.includeOutput(file, await store.put(Buffer.from(encoded, "base64")));
        }
        await onCompiled?.({ source, compiled, signal });
        yield {
          key: source.identity,
          digest: source.digest,
          withSource: async (operation, { contributionProducts, nativeSource } = {}) => {
            let entered = false;
            const consume = async (value) => {
              entered = true;
              const result = await operation(value);
              onWork?.({ dslInspectionSourcesPrepared: ++count });
              return result;
            };
            try {
              return await withLogicalDocumentSource(
                compiled,
                {
                  store,
                  analysisKey: options.blockRegions.analysisKey,
                  preparedBlocks,
                  placeContribution: accepted?.placeContribution,
                  contributionProducts,
                  nativeSource,
                  signal,
                  onWork,
                },
                consume,
              );
            } catch (error) {
              if (accepted || entered || error.code !== "LOGICAL_SOURCE_STREAM_BOUNDARY") throw error;
              onWork?.({ logicalSourceLegacyBoundary: 1 });
              return consume(await legacy());
            }
          },
          navigation: {
            headings: compiled.headings,
            metadata: { title: compiled.metadata.title, sections: compiled.metadata.sections },
          },
          applicationOutputs: compiled.symbols?.outputs ?? {},
          outputs: await outputs.finish(),
          members: inventory.members(source.identity, signal),
        };
      } finally {
        await outputs.dispose();
      }
    }
  } finally {
    try {
      await transientReferences?.dispose();
    } finally {
      await compiler?.close();
    }
  }
}
