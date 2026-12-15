import { articlePublicPlanOf } from "../article-delivery-plan.mjs";
import { prepareLiteralWebUnit } from "../ordered-web-article.mjs";
import { paletteOf, articlePaletteHtml } from "../units/web-fragment.mjs";
import { composeUnitArticle } from "../units/unit-article.mjs";
import { codeTokenClass } from "../../../render/code/code-palette.mjs";
import {
  SemanticPageState,
  preparedArticleRoot,
  preparedArticleUnitAt,
} from "../../semantic/article/semantic-page-state.mjs";
import { readSemanticPageUnit } from "../../semantic/blocks/semantic-block-page.mjs";
const boundary = (reason, details) =>
  Object.assign(Error("public placement requires a closed region"), {
    code: "UNIT_DELIVERY_BOUNDARY_REQUIRED",
    reason,
    details,
    statusCode: 409,
  });

/** The global public-ID closure consumes text/owner/partition facts. Pending
 * Web producers stay pending; only the explicit range consumer promotes them.
 * No independent Markdown parser, owner allocator or shard policy lives here. */
export async function projectDemandPublic(
  runtime,
  state,
  { signal, articleState, lookupReference, analysisKey } = {},
) {
  analysisKey ??= state.value.analysisKey;
  await runtime.materialize(state, { signal });
  const work = { demandPublicPlacementNodesVisited: 0 };
  const trial = (articleState?.preparation ?? new SemanticPageState()).begin(state.value, {
    family: "demand",
    identity: state.value.implementation,
    consumer: runtime,
    maxBytes: runtime.reader.deliveryReader.maxBytes,
    requiredCapability: "search",
  });
  const values = [];
  for (const { part } of trial.pending) {
    signal?.throwIfAborted();
    if (part.kind === "literal") {
      const palette = paletteOf(part.text);
      const unit = prepareLiteralWebUnit(part, new Map(palette.map((rule) => [rule, codeTokenClass(rule)])));
      values.push({ unit, palette });
      continue;
    }
    const result = part.kind === "ready" ? part.result : state.results.get(part.input)?.result;
    let unit, palette, symbolOutputs;
    if (result?.semanticPage) {
      const inherited = lookupReference?.(result.block.input);
      if (
        inherited?.unit?.reference?.analysisKey === analysisKey &&
        inherited?.block?.body === result.block.body &&
        inherited.block.utf16Length === result.block.utf16Length &&
        inherited.block.utf8Bytes === result.block.utf8Bytes
      ) {
        values.push(inherited);
        continue;
      }
      unit = await readSemanticPageUnit(result.block, result.semanticPage, {
        cacheRoot: runtime.store.root,
        store: runtime.store,
        unitReader: runtime.reader,
        deliveryReader: runtime.reader.deliveryReader,
        signal,
        purpose: "search",
        analysisKey,
      });
      // A ready semantic page can intentionally remain literal HTML: e.g. a
      // generated figure outside the independent-unit root contract. Use the
      // same authenticated read and surrounding HTML5 assembly as the complete
      // article producer. Missing envelopes do not make that body incomplete.
      if (!unit.delivery) {
        work.demandPublicLiteralUnits = (work.demandPublicLiteralUnits ?? 0) + 1;
        work.demandPublicLiteralBytes = (work.demandPublicLiteralBytes ?? 0) + Buffer.byteLength(unit.html);
      }
      palette = result.block.palette;
      symbolOutputs = result.symbolOutputs;
    } else {
      const inherited =
        lookupReference && (await runtime.inheritedFacts(state, part.input, lookupReference, { signal }));
      for (const [name, value] of Object.entries(inherited?.work ?? {}))
        work[name] = (work[name] ?? 0) + value;
      if (inherited?.entry) {
        values.push(inherited.entry);
        continue;
      }
      const produced = await runtime.searchFacts(state, part.input, { signal });
      unit = produced.unit;
      for (const [name, value] of Object.entries(produced.work ?? {})) work[name] = (work[name] ?? 0) + value;
      palette = unit.palette;
      symbolOutputs = unit.symbolOutputs;
    }
    values.push({ unit, palette, symbolOutputs, ...(result?.block ? { block: result.block } : {}) });
  }
  signal?.throwIfAborted();
  const candidate = trial.finish(values),
    root = preparedArticleRoot(candidate);
  const paletteHtml = articlePaletteHtml(candidate.palette.map((rule) => [rule, codeTokenClass(rule)]));
  const article = composeUnitArticle(candidate, {
    purpose: "search",
    paletteHtml,
    assemblyState: articleState,
    onWork: (event) => Object.assign(work, event),
  });
  if (!article?.searchProjection)
    throw boundary("public-article-container", { units: trial.count, hasSearchOnly: root?.hasSearchOnly });
  signal?.throwIfAborted();
  candidate.commit();
  Object.assign(work, trial.work);
  const placements = Object.freeze({
    get(ordinal) {
      const { unit, firstShard, htmlOffset } = preparedArticleUnitAt(
        root,
        ordinal,
        () => work.demandPublicPlacementNodesVisited++,
      );
      if (!unit.delivery && !unit.searchOnly) return undefined;
      return {
        firstShard,
        htmlOffset,
        digest: unit.reference?.digest ?? unit.digest,
        shards: unit.searchOnly
          ? unit.shardCount
          : unit.delivery.parts.filter((row) => row.kind === "shard").length,
        ...article.searchPlacementForUnit(ordinal),
      };
    },
  });
  return {
    projection: article.searchProjection,
    placements,
    paletteHtml,
    plan: articlePublicPlanOf(article),
    symbolOutputs: root?.symbolOutputs ?? {},
    work,
    totalUnits: trial.count,
  };
}
