import { storedParagraphPageEdit } from "../../article/regions/stored-paragraph-page-edit.mjs";
import { currentObservation } from "../../../platform/task-progress.mjs";
import { pathToFileURL } from "node:url";
import { ContentStore } from "../../storage/storage-access.mjs";
import { PreparedUnitReader } from "../../article/units/prepared-unit-reader.mjs";
import { renderCachedPage } from "./page-template.mjs";
import { UnitArticleState } from "../../article/units/unit-article-state.mjs";
import { documentPageContent } from "./document-page-input.mjs";
import { documentTaskLocation } from "../document-task-location.mjs";
import { articleDeliveryPlanOf } from "../../article/article-delivery-plan.mjs";
import { saveAcceptedArticleSearch } from "../../article/search/article-search-store.mjs";
import { currentTaskResources } from "../../execution/resources/task-resources.mjs";

export async function primeDocumentPage(data, state) {
  if (state.primedSemanticArticle) throw Error("semantic consumer already owns an article");
  const { prepareSemanticArticleStream } = await import("../../semantic/article/semantic-article-stream.mjs");
  const work = {};
  const result = await prepareSemanticArticleStream(data.primeSemanticArticle, {
    cacheRoot: data.cacheRoot,
    unitDelivery: true,
    analysisKey: data.analysisKey,
    onWork: (value) => Object.assign(work, value),
  });
  state.primedSemanticArticle = { ...result, work };
  return { primed: true };
}

/** Page projection boundary: task scheduling and frontend retention live in the
 * worker. Every successful page transform, including deferred semantic adapters,
 * lives here and participates in the page artifact recipe. */
export async function renderDocumentPage({
  data,
  session,
  compiled,
  syntax,
  preparedSemanticBlocks,
  documentUnitState,
  state,
  signal,
  nativePageMemoryHandoff,
  contentTransport,
}) {
  signal?.throwIfAborted();
  const { task, kit, cacheRoot, pageKey, assets } = data;
  // One retained page domain per slot. Switching documents releases old
  // occurrence/search trees; a same-document edit keeps its accepted objects.
  const documentPath = documentTaskLocation(task, { includeImages: false }).sourcePath;
  if (state.document !== documentPath) {
    state.unitArticle?.clear();
    state.unitArticle = undefined;
    state.unitReader = undefined;
    state.document = documentPath;
  }
  const observation = currentObservation();
  const articleKey = data.articleKey ?? pageKey,
    acceptedSearchIdentity = { document: documentPath, page: articleKey, analysis: data.analysisKey },
    articleDeliveryIdentity = {
      document: documentPath,
      sourceDigest: compiled.value.metadata.inputDigest ?? task.hash,
      implementation: articleKey,
      analysisKey: data.analysisKey,
      artifact: compiled.digest,
    };
  // Hosts may supply execution eligibility. Older adapters retain their
  // explicit threshold behavior without importing host policy into this recipe.
  const retainPage = data.retainPage ?? Boolean(data.incrementalSyntax);
  const retainSearchProjection =
    data.retainSearchProjection ??
    Boolean(data.incrementalSyntax && task.pipeline === "document" && task.collection);
  let currentSearchProjection, currentArticleDeliveryPlan;
  let page;
  try {
    page = await renderCachedPage({
      contentTransport,
      sourcePreparationInputs: data.sourcePreparationInputs,
      session,
      signal,
      input: {
        navigation: task.navigation,
        id: task.id,
        collection: task.collection,
        chapters: task.chapters,
        // 源码身份随集合而定。集合交付版本由客户端读取清单，文档版本由最终 HTML 计算。
        identity: task.identity,
        searchIncludeInSite: task.searchIncludeInSite,
        sourceManifest: compiled.value.metadata.sourceManifest,
        sourceDigest: compiled.value.metadata.sourceManifest.sha256,
        showRightPane: task.pipeline !== "review" && Boolean(task.collection),
        minimap: task.minimap !== false,
      },
      compiled,
      materializeCompiled: compiled.consumeReferences ?? compiled.materialize,
      visibleDocument: documentPageContent,
      assets,
      sharedResources: data.sharedResources,
      pageRelative: task.relative,
      minimapImplementation: data.minimapImplementation,
      minimapDelivery: task.minimap !== false,
      mapDelivery: task.mapDelivery,
      algorithmKey: pageKey,
      articleKey,
      payloadKey: data.payloadKey ?? pageKey,
      output: task.output,
      trustedPayloads: task.trustedPayloads,
      committedOutputRoot: data.committedOutputRoot ?? null,
      articleDeliveryIdentity,
      getArticleDeliveryPlan:
        data.captureDevelopmentBaseline || (task.pipeline === "document" && task.collection)
          ? () => currentArticleDeliveryPlan
          : undefined,
      previousPage: task.previousPage,
      paragraphEdit: storedParagraphPageEdit(documentUnitState, task),
      analysisKey: data.analysisKey,
      render: async (
        input,
        document,
        renderAssets,
        onTiming,
        onArticle,
        onSearchProjection,
        trustedPayloads,
      ) => {
        const renderer = await import(pathToFileURL(kit));
        let compiledArticle = null;
        if (document.semanticDocument && task.pipeline === "review") {
          // Review's existing row-window pass runs after page search and changes
          // its markup. Until that pass participates in native delivery, feed
          // it the normal complete HTML adapter, never opaque payload markers
          // whose owning native plan would be invalidated by the rewrite.
          const { materializeSemanticDocument } = await import("../../semantic/blocks/semantic-block-ir.mjs");
          document.html = await materializeSemanticDocument(session.store, document.semanticDocument);
          state.primedSemanticArticle = null;
          syntax.semanticReviewPageCompatibility = 1;
        } else if (document.semanticDocument && state.primedSemanticArticle) {
          const primed = state.primedSemanticArticle;
          state.primedSemanticArticle = null;
          compiledArticle = await primed.complete(document.semanticDocument, {
            acceptedSearch: { reference: task.previousArticleSearch, identity: acceptedSearchIdentity },
            force: data.force,
            signal,
          });
          Object.assign(syntax, primed.work);
          if (compiledArticle) document.html = compiledArticle.sourceHtml;
          else {
            const { materializeSemanticDocument } =
              await import("../../semantic/blocks/semantic-block-ir.mjs");
            document.html = await materializeSemanticDocument(session.store, document.semanticDocument);
            syntax.semanticPageCompatibilityFallback = 1;
          }
        } else if (document.semanticDocument) {
          const { prepareSemanticArticle } = await import("../../semantic/blocks/semantic-block-page.mjs");
          // A chapter-scale page scans every unit delivery (ch12: 294 MB). The
          // 64 MiB default would evict each one before the next edit reuses it.
          if (retainPage && state.unitReader?.store.root !== cacheRoot)
            state.unitReader = new PreparedUnitReader(new ContentStore(cacheRoot), {
              deliveryBytes: Math.min(
                1536 * 2 ** 20,
                Math.floor(data.resourcePlan.retainedLargeWorkerBytes / 4),
              ),
            });
          compiledArticle = await prepareSemanticArticle(document.semanticDocument, {
            cacheRoot,
            signal,
            workers: task.blockWorkers || 1,
            inline: !task.blockWorkers,
            preparedBlocks:
              documentUnitState?.preparedBlocks(
                document.semanticDocument,
                data.analysisKey,
                preparedSemanticBlocks,
              ) ?? preparedSemanticBlocks,
            unitDelivery: true,
            unitReader: retainPage ? state.unitReader : undefined,
            articleState: retainPage
              ? (state.unitArticle ??= new UnitArticleState())
              : new UnitArticleState(),
            analysisKey: data.analysisKey,
            acceptedSearch: { reference: task.previousArticleSearch, identity: acceptedSearchIdentity },
            force: data.force,
            trustedPayloads: !data.force && data.materializeOutput === false ? trustedPayloads : undefined,
            onWork: (value) => Object.assign(syntax, value),
          });
          if (compiledArticle) document.html = compiledArticle.sourceHtml;
          else {
            // Generated DSL can require HTML5 repair across the planned regions.
            // Preserve the proven whole-page adapter until that shape is modeled.
            const { materializeSemanticDocument } =
              await import("../../semantic/blocks/semantic-block-ir.mjs");
            document.html = await materializeSemanticDocument(session.store, document.semanticDocument);
            syntax.semanticPageCompatibilityFallback = 1;
          }
        } else if (
          task.blockWorkers &&
          syntax.frontendRegionTasks > 0 &&
          data.executionPasses?.blockPage !== false &&
          task.pipeline !== "review" &&
          !data.incrementalSyntax
        ) {
          const { prepareBlockArticle } = await import("../../article/blocks/block-page.mjs");
          compiledArticle = await prepareBlockArticle(document.html, {
            workers: task.blockWorkers,
            onWork: (value) => Object.assign(syntax, value),
          });
        }
        currentArticleDeliveryPlan = articleDeliveryPlanOf(compiledArticle);
        // Only a successfully composed native article establishes this phase.
        // Cache hits and HTML5 compatibility fallbacks keep their original
        // lease; the graph owner confirms frontend retirement before release.
        const resources =
          nativePageMemoryHandoff?.() && currentArticleDeliveryPlan ? currentTaskResources() : null;
        if (resources) {
          const { releasedBytes } = await resources.nativePageReady();
          if (releasedBytes > 0) {
            syntax.semanticNativePageMemoryReleases = (syntax.semanticNativePageMemoryReleases ?? 0) + 1;
            syntax.semanticNativePageMemoryReleasedBytes =
              (syntax.semanticNativePageMemoryReleasedBytes ?? 0) + releasedBytes;
          }
        }
        // The accepted native article already owns its HTML, disclosure
        // controls, owner placement and coarse payloads. Deliver that product
        // directly instead of rebuilding a second logical reader tree.
        return renderer.renderDocument(input, document, {
          compiledArticle,
          ...renderAssets,
          onTiming: (name, value) => {
            // Preserve the existing timing callback and result. These are real
            // completed substeps, not a timer or a synthesized page percentage.
            onTiming(name, value);
            if (!name.endsWith("Ms")) return;
            const label =
              {
                pageReactShellMs: "阅读外壳",
                pageSearchPreparationMs: "正文与搜索投影",
                pageReviewWindowsMs: "源码窗口",
                pageVersionStampMs: "页面版本",
              }[name] ??
              (/reading|map/i.test(name) ? "阅读形态投影" : /search/i.test(name) ? "搜索投影" : "页面子步骤");
            observation?.current(task.sourcePath, "页面投影 · 已完成" + label);
            observation?.update({ checkpoint: name });
          },
          onArticle,
          onSearchProjection,
          deferSearchSeed: true,
          deferPageVersion: true,
          reuseParsedArticle: retainPage,
          reuseRenderedShell: retainPage && process.env.AIRI_COMPILER_SHELL_REUSE !== "0",
        });
      },
      review: task.pipeline === "review",
      materialize: data.materializeOutput !== false,
      navigationRuntime: task.symbolRuntime ?? null,
      navigationTransport: task.symbolTransport ?? null,
      navigationStyles: task.symbolStyles ?? null,
      navigationContexts: task.symbolPackContexts ?? null,
      navigationRecords: task.symbolRecordRoots ?? null,
      onSearchProjectionReady: data.offerSearchProjection
        ? currentTaskResources()?.searchProjectionReady
        : undefined,
      onSearchProjection: retainSearchProjection
        ? (projection, reference) => {
            currentSearchProjection = {
              relative: task.relative,
              algorithmKey: pageKey,
              body: reference.body,
              projection,
            };
          }
        : null,
    });
  } catch (error) {
    // A changed/missing emitted resource invalidates retained preparation.
    // The next request re-enters the ordinary authenticated repair producer.
    state.unitArticle?.clear();
    state.primedSemanticArticle = null;
    throw error;
  }
  signal?.throwIfAborted();
  page.articleSearch = currentArticleDeliveryPlan
    ? await saveAcceptedArticleSearch(
        session.store,
        currentArticleDeliveryPlan.projection,
        acceptedSearchIdentity,
        { signal, work: syntax },
      )
    : (task.previousArticleSearch ?? null);
  state.primedSemanticArticle = null;
  return { page, currentSearchProjection, currentArticleDeliveryPlan };
}
