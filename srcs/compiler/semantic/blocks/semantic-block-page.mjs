import { validateUnitSelection } from "../../kernel/unit-demand-runtime.mjs";
import { semanticContributions } from "../article/semantic-contributions.mjs";
import { ContentStore } from "../../storage/storage-access.mjs";
import { renderBlockRegions } from "../../article/blocks/block-render-pool.mjs";
import { OrderedWebArticle, prepareLiteralWebUnit } from "../../article/ordered-web-article.mjs";
import {
  SemanticPageState,
  preparedArticleUnits,
  preparedArticleRoot,
} from "../article/semantic-page-state.mjs";
import { reserveCodePaletteRule } from "../../../render/code/code-palette.mjs";
import { createStructuredProseReader } from "../../document/domain/structured-prose-group.mjs";
import { UnitDeliveryReader } from "../../article/units/unit-delivery-reader.mjs";
import { paletteOf } from "../../article/units/web-fragment.mjs";
import { readSemanticPageUnit as readPreparedSemanticPageUnit } from "../article/semantic-page-unit.mjs";
import { articleDeliveryPlanOf } from "../../article/article-delivery-plan.mjs";
import { bindArticleOrigin, documentOriginOf } from "../../document/input/document-origin.mjs";

export { prepareSemanticBlock } from "./semantic-block-preparation.mjs";

/** Batch and streaming consumers use the same authenticated read/repair
 * boundary. Only missing/corrupt CAS bytes are recomputed; malformed coordinate
 * contracts remain failures instead of being hidden by a second algorithm.
 * Lazy palette input is evaluated only when that producer must run again. */
export async function readSemanticPageUnit(block, reference, { workers = 1, inline = false, ...options }) {
  return readPreparedSemanticPageUnit(block, reference, {
    ...options,
    repairReference: async ({ kind, ordinal, block: body, ...shared }) =>
      (await renderBlockRegions([{ kind, ordinal, block: body }], { ...shared, workers, inline }))[0],
  });
}

export async function prepareSemanticArticle(
  plan,
  {
    cacheRoot,
    workers,
    inline = false,
    onWork,
    preparedBlocks,
    analysisKey,
    force,
    signal,
    unitReader,
    unitDelivery = false,
    articleState,
    purpose = "page",
    trustedPayloads,

    selectedUnits,
    acceptedSearch,
    sourceDocument,
  },
) {
  // Only a source-producing consumer takes this lease. Ordinary prepared page
  // caches must not retain a complete author plan/syntax index with each body.
  const origin = sourceDocument === undefined ? null : documentOriginOf(sourceDocument, plan);
  if (purpose === "units") selectedUnits = validateUnitSelection(selectedUnits);
  const readPurpose = purpose === "units" || purpose === "plan" ? "search" : purpose;
  const started = performance.now(),
    stages = {};
  const store = new ContentStore(cacheRoot),
    proseReader = createStructuredProseReader(store);
  const deliveryReader = unitDelivery ? (unitReader?.deliveryReader ?? new UnitDeliveryReader(store)) : null;
  const preparation = articleState?.preparation ?? new SemanticPageState();
  const trial = preparation.begin(plan, {
    identity: JSON.stringify([cacheRoot, analysisKey ?? null, unitDelivery]),
    // Inherited subtrees bypass the reader. Recheck their actual retained
    // resource dependencies against this request, including partial revocation.
    canReuse: (root) => {
      for (const unit of preparedArticleUnits(root))
        if (unit.retainedResourcesAvailable && !unit.retainedResourcesAvailable(trustedPayloads))
          return false;
      return true;
    },
    requiredCapability: readPurpose,
    consumer: unitReader ?? deliveryReader ?? store,
    force,
    maxBytes: deliveryReader?.maxBytes ?? unitReader?.maxBytes ?? 0,
  });
  const article = new OrderedWebArticle({
    partCount: trial.count,
    workers,
    inline,
    signal,
    onWork,
    articleState,
    purpose,
    selectedUnits,

    proseReader,
  });
  // Palette names are content-defined. A changed product only reads its own
  // rules; the ordered union is summarized by the persistent preparation tree.
  const pending = trial.pending.map((job) => {
    const rules = job.part.kind === "literal" ? paletteOf(job.part.text) : job.part.palette;
    if (!Array.isArray(rules) || rules.some((rule) => typeof rule !== "string"))
      throw Error("invalid ordered Web article palette");
    return { ...job, rules };
  });
  const palette = new Map();
  for (const job of pending) for (const rule of job.rules) reserveCodePaletteRule(palette, rule);
  const paletteEntries = [...palette];
  stages.semanticPaletteMs = performance.now() - started;
  const prepared = new Map();
  let missing = [];
  for (const [index, job] of pending.entries()) {
    if (job.part.kind !== "block") continue;
    const ready = preparedBlocks?.get(job.part.body, job.part, job.ordinal);
    if (ready && ready.analysisKey === analysisKey) prepared.set(index, ready);
    else missing.push({ index, block: job.part });
  }
  // Native/Map providers stay synchronous. A cold stored cursor can resolve
  // only the actual missing occurrences, after fresh invocation candidates.
  if (missing.length && typeof preparedBlocks?.demand === "function") {
    signal?.throwIfAborted();
    await preparedBlocks.demand(
      missing.map(({ index, block }) => ({
        body: block.body,
        part: block,
        partIndex: pending[index].ordinal,
      })),
      { signal },
    );
    signal?.throwIfAborted();
    missing = missing.filter(({ index, block }) => {
      const ready = preparedBlocks.get(block.body, block, pending[index].ordinal);
      if (!ready || ready.analysisKey !== analysisKey) return true;
      prepared.set(index, ready);
      return false;
    });
  }
  stages.semanticPreparedTasks = missing.length;
  if (missing.length) {
    const results = await renderBlockRegions(
      missing.map(({ block }, ordinal) => ({ kind: "semantic-page", ordinal, block })),
      { workers, inline, signal, cacheRoot, palette: paletteEntries, analysisKey, force },
    );
    for (let index = 0; index < missing.length; index++) prepared.set(missing[index].index, results[index]);
  }
  const loadStarted = performance.now();
  stages.semanticPrepareWaitMs = loadStarted - started - stages.semanticPaletteMs;
  stages.semanticPreparedBlocksReused = [...prepared.values()].reduce(
    (sum, value) => sum + (value.cacheReused ?? 0),
    0,
  );
  let ioMs = 0,
    decodeMs = 0,
    literalMs = 0,
    analysisBytes = 0,
    residentUnits = 0,
    projectionCopies = 0,
    deliveryBytes = 0,
    deliveryResident = 0,
    retainedResources = 0,
    retainedBytes = 0;
  const values = new Array(pending.length);
  const readPending = async ({ part, rules, index }, retained = trustedPayloads) => {
    if (part.kind === "literal") {
      const start = performance.now();
      const unit = prepareLiteralWebUnit(part, palette);
      literalMs += performance.now() - start;
      return { unit, palette: rules };
    }
    const unit = await readSemanticPageUnit(part, prepared.get(index), {
      cacheRoot,
      store,
      unitReader,
      signal,
      workers,
      inline,
      palette: paletteEntries,
      analysisKey,
      deliveryReader,
      purpose: readPurpose,
      trustedPayloads: retained,
      repair: false,
    });
    if (unit.work.unitDeliveryReadBytes !== undefined) onWork?.(unit.work);
    deliveryBytes += unit.work.unitDeliveryReadBytes ?? 0;
    deliveryResident += unit.work.unitDeliveryResident ?? 0;
    retainedResources += unit.work.unitDeliveryRetainedResources ?? 0;
    retainedBytes += unit.work.unitDeliveryRetainedBytes ?? 0;
    ioMs += unit.work.readMs;
    decodeMs += unit.work.decodeMs;
    analysisBytes += unit.work.analysisBytes;
    residentUnits += unit.work.residentReused ?? 0;
    projectionCopies += unit.work.projectionCopies ?? 0;
    return { unit, palette: rules, block: part };
  };
  // A graph lease belongs to the whole page isolate, not each concurrent IO.
  // Drain the read window before delegating repairs so no sibling read/decode
  // keeps running on the CPU released by the single repair batch.
  const windowSize = 8;
  for (let from = 0; from < pending.length; from += windowSize) {
    signal?.throwIfAborted();
    const window = pending.slice(from, from + windowSize).map((job, at) => ({
      ...job,
      index: from + at,
    }));
    const reads = await Promise.allSettled(window.map((job) => readPending(job)));
    signal?.throwIfAborted();
    const repairs = [];
    for (const [at, result] of reads.entries()) {
      if (result.status === "fulfilled") {
        values[window[at].index] = result.value;
        continue;
      }
      if (
        window[at].part.kind !== "block" ||
        result.reason.code !== "PREPARED_WEB_UNIT_INVALID" ||
        result.reason.stage !== "read"
      )
        throw result.reason;
      repairs.push(window[at]);
    }
    if (!repairs.length) continue;
    const repaired = await renderBlockRegions(
      repairs.map(({ part: block }, ordinal) => ({ kind: "semantic-page", ordinal, block })),
      { workers, inline, signal, cacheRoot, palette: paletteEntries, analysisKey, force: true },
    );
    signal?.throwIfAborted();
    for (const [at, job] of repairs.entries()) prepared.set(job.index, repaired[at]);
    const restored = await Promise.allSettled(repairs.map((job) => readPending(job, null)));
    signal?.throwIfAborted();
    for (const [at, result] of restored.entries()) {
      if (result.status === "rejected") throw result.reason;
      values[repairs[at].index] = result.value;
    }
  }
  stages.semanticLoadWindowPeak = Math.min(windowSize, pending.length);
  stages.semanticReadWaitSumMs = ioMs;
  stages.semanticDecodeMs = decodeMs;
  stages.semanticLiteralMs = literalMs;
  stages.semanticAnalysisBytes = analysisBytes;
  stages.semanticResidentUnits = residentUnits;
  stages.semanticProjectionCopies = projectionCopies;
  stages.semanticDeliveryReadBytes = deliveryBytes;
  stages.semanticDeliveryResidentUnits = deliveryResident;
  stages.semanticDeliveryRetainedResources = retainedResources;
  stages.semanticDeliveryRetainedBytes = retainedBytes;
  stages.semanticLoadMs = performance.now() - loadStarted;
  const assemblyStarted = performance.now();
  const candidate = trial.finish(values);
  article.reservePaletteRules(candidate.palette);
  article.acceptPrepared(candidate);
  if (acceptedSearch && articleState)
    await articleState.restoreAcceptedSearch(preparedArticleRoot(candidate), store, acceptedSearch, {
      signal,
      force,
      onWork,
    });
  const result = await article.finish();
  bindArticleOrigin(articleDeliveryPlanOf(result), origin);
  if (purpose === "units") {
    // Search authentication grants no resource authority. Promote only the
    // explicitly requested units, then discard private reference descriptors.
    const payloads = new Map(),
      selectedWork = { unitDemandPromotions: 0, unitDemandCaptureBytes: 0, unitDemandResourceReads: 0 };
    for (const row of result.selectedUnits) {
      signal?.throwIfAborted();
      const block = semanticContributions(plan, row.ordinal, row.ordinal + 1).next().value?.part;
      const authenticated = await readSemanticPageUnit(block, row.reference, {
        cacheRoot,
        store,
        unitReader,
        signal,
        workers,
        inline,
        analysisKey,
        palette: article.paletteEntries(),
        deliveryReader,
        purpose: "page",
      });
      if (
        authenticated?.reference?.delivery !== row.reference.delivery ||
        authenticated.reference.digest !== row.reference.digest
      )
        throw Error("selected unit repair changed its certified placement");
      selectedWork.unitDemandPromotions++;
      selectedWork.unitDemandCaptureBytes += authenticated.work.unitDeliveryReadBytes ?? 0;
      selectedWork.unitDemandResourceReads += authenticated.work.unitDeliveryResourceReads ?? 0;
      for (const resource of row.resources)
        payloads.set(resource.file, authenticated.resource(resource.body));
    }
    onWork?.(selectedWork);
    result.payloads = payloads;
    result.selectedUnits = result.selectedUnits.map(({ reference: _reference, ...row }) => row);
  }
  signal?.throwIfAborted();
  if (result) candidate.commit();
  stages.semanticAssemblyMs = performance.now() - assemblyStarted;
  onWork?.({ ...stages, ...trial.work });
  return result;
}
