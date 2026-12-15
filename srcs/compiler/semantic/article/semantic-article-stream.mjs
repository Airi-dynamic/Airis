import { currentObservation } from "../../../platform/task-progress.mjs";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { ContentStore } from "../../storage/storage-access.mjs";
import { currentTaskResources } from "../../execution/resources/task-resources.mjs";
import { OrderedWebArticle } from "../../article/ordered-web-article.mjs";
import { readSemanticPageUnit } from "../blocks/semantic-block-page.mjs";
import { createStructuredProseReader } from "../../document/domain/structured-prose-group.mjs";
import { consumeBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { UnitDeliveryReader } from "../../article/units/unit-delivery-reader.mjs";
import { UnitArticleState } from "../../article/units/unit-article-state.mjs";
import { preparedArticleRoot } from "./semantic-page-state.mjs";
import { articleDeliveryPlanOf } from "../../article/article-delivery-plan.mjs";
import { paletteOf } from "../../article/units/web-fragment.mjs";

/** Consume stable block references as their producers finish. Only this
 * consumer owns the decoded projection; no whole-document DOM crosses ports. */
export async function prepareSemanticArticleStream(
  parts,
  { cacheRoot, onWork, signal, unitDelivery = false, analysisKey },
) {
  const observation = currentObservation();
  const meter = observation?.meter("semanticUnits", { unit: "语义单元", total: parts.length });
  observation?.current("语义正文流", "装配正文语义单元");
  const resources = currentTaskResources();
  if (!resources?.nextBlock) throw Error("semantic consumer requires a result stream");
  const store = new ContentStore(cacheRoot),
    articleState = new UnitArticleState(),
    article = new OrderedWebArticle({
      partCount: parts.length,
      onWork,
      signal,
      articleState,
      proseReader: createStructuredProseReader(store),
    }),
    resolved = [],
    values = [];
  const deliveryReader = unitDelivery ? new UnitDeliveryReader(store) : null;
  const began = performance.now();
  let ordinal = 0,
    waitingMs = 0,
    decodeMs = 0,
    bytesRead = 0;
  let preparedReused = 0,
    inherited = 0;
  // The producer already parallelizes blocks and applies stream backpressure.
  // This consumer admits one ordered reference at a time into the common
  // bounded handoff, without introducing a second producer reorder queue.
  const handoff = await consumeBoundedIO(
    parts,
    1,
    async (part) => {
      if (part.kind === "literal") {
        article.reservePalette(part);
        return { part, unit: article.prepareLiteralPart(part) };
      }
      if (part.kind === "ready") {
        if (!part.block || !part.semanticPage) throw Error("invalid inherited stream reference");
        article.reservePalette(part.block);
        const unit = await readSemanticPageUnit(part.block, part.semanticPage, {
          cacheRoot,
          store,
          signal,
          getPalette: () => article.paletteEntries(),
          analysisKey,
          deliveryReader,
        });
        decodeMs += unit.work.decodeMs;
        bytesRead += unit.work.bytesRead;
        inherited++;
        return { part: part.block, unit };
      }
      const start = performance.now();
      const item = await resources.nextBlock();
      waitingMs += performance.now() - start;
      if (
        part.kind !== "slot" ||
        !item ||
        item.done ||
        item.value?.ordinal !== ordinal ||
        part.ordinal !== ordinal++
      )
        throw Error("semantic result stream lost its stable order");
      const { block, semanticPage: ready } = item.value;
      preparedReused += ready?.cacheReused ?? 0;
      if (!ready) throw Error("semantic result stream has no page analysis");
      article.reservePalette(block);
      const unit = await readSemanticPageUnit(block, ready, {
        cacheRoot,
        store,
        signal,
        getPalette: () => article.paletteEntries(),
        analysisKey,
        deliveryReader,
      });
      decodeMs += unit.work.decodeMs;
      bytesRead += unit.work.bytesRead;
      return { part: block, unit };
    },
    ({ part, unit }, at) => {
      resolved.push(part);
      values[at] = {
        unit,
        palette: part.kind === "literal" ? paletteOf(part.text) : part.palette,
        block: part,
      };
      meter?.add();
    },
    { signal },
  );
  signal?.throwIfAborted();
  if (!(await resources.nextBlock()).done) throw Error("excess semantic block results");
  const plan = { version: 2, parts: resolved };
  // The stream certifies immutable products before the frontend publishes its
  // actual native author occurrence tree. Do not assign public IDs from this
  // temporary position-only plan. Bind the same admitted products once that
  // current producer root arrives; no unit/resource is read a second time.
  const planDigest = digest(canonical(plan));
  onWork?.({
    semanticStreamBlocks: ordinal,
    semanticStreamInherited: inherited,
    semanticLoadWindowPeak: handoff.peakPending,
    semanticPreparedBlocksReused: preparedReused,
    semanticStreamWaitMs: waitingMs,
    semanticStreamDecodeMs: decodeMs,
    semanticStreamReadBytes: bytesRead,
    semanticStreamTotalMs: performance.now() - began,
  });
  let completed = false;
  return {
    planDigest,
    async complete(document, { acceptedSearch, force, signal: completionSignal = signal } = {}) {
      if (completed) throw Error("streamed semantic products already consumed");
      completed = true;
      completionSignal?.throwIfAborted();
      if (digest(canonical(document)) !== planDigest)
        throw Error("streamed article differs from accepted contribution root");
      const binding = articleState.preparation.begin(document, {
        identity: JSON.stringify([cacheRoot, analysisKey ?? null, unitDelivery]),
        requiredCapability: "page",
        consumer: deliveryReader ?? store,
        maxBytes: deliveryReader?.maxBytes ?? 0,
      });
      if (binding.pending.length !== values.length)
        throw Error("streamed semantic product occurrence count differs");
      const candidate = binding.finish(binding.pending.map(({ ordinal: at }) => values[at]));
      values.length = 0;
      article.reservePaletteRules(candidate.palette);
      article.acceptPrepared(candidate);
      if (acceptedSearch)
        await articleState.restoreAcceptedSearch(preparedArticleRoot(candidate), store, acceptedSearch, {
          signal: completionSignal,
          force,
          onWork,
        });
      const compiledArticle = await article.finish();
      completionSignal?.throwIfAborted();
      if (compiledArticle) candidate.commit();
      onWork?.({
        ...binding.work,
        semanticStreamNativeArticles: Number(Boolean(articleDeliveryPlanOf(compiledArticle))),
        semanticStreamTotalMs: performance.now() - began,
      });
      return compiledArticle;
    },
  };
}
