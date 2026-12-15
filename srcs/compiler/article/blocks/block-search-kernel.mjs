import { serialize, deserialize } from "node:v8";
import { digest, canonical } from "../../storage/content-identity.mjs";
import { CompilerSession } from "../../storage/storage-access.mjs";
import { renderBlockRegionSource, semanticRegionNode, resolveRegionTask } from "./block-render-kernel.mjs";
import { paletteOf, prepareWebFragment } from "../units/web-fragment.mjs";
import { reserveCodePaletteRule } from "../../../render/code/code-palette.mjs";
import { analyzePageRegion } from "./block-page-analysis.mjs";
import { prepareUnitSearchFacts } from "../units/unit-delivery.mjs";

export async function renderBlockSearchFacts(task) {
  task = await resolveRegionTask(task);
  const session = new CompilerSession(task.cacheRoot, { force: task.force });
  let facts,
    built = false;
  const read = async (reference) => {
    const bytes = await session.store.get(reference.body);
    if (!bytes) return false;
    try {
      facts = deserialize(bytes);
    } catch {
      return false;
    }
    return (
      facts?.version === 2 &&
      facts.kind === "region-search-facts" &&
      facts.value?.closedMarkup === true &&
      /^[a-f0-9]{64}$/u.test(facts.digest) &&
      Number.isSafeInteger(facts.shardCount) &&
      facts.shardCount >= 0 &&
      Array.isArray(facts.value.events) &&
      Array.isArray(facts.value.owners)
    );
  };
  const result = await session.node(
    "region-search-facts",
    2,
    {
      node: digest(canonical(semanticRegionNode(task.node))),
      context: task.regionContextKey,
      ...(task.webNamespace == null ? {} : { webNamespace: task.webNamespace }),
      ...(task.webLocation == null ? {} : { webLocation: task.webLocation }),
    },
    [task.regionKey, task.analysisKey, task.codeKey, process.versions.v8],
    async () => {
      built = true;
      const result = await renderBlockRegionSource(task),
        palette = new Map();
      for (const rule of paletteOf(result.html)) reserveCodePaletteRule(palette, rule);
      const html = prepareWebFragment(result.html, palette);
      const analysis = analyzePageRegion({ html, ordinal: 0, certifyBoundary: true, searchOnly: true });
      const placement = await prepareUnitSearchFacts({ html, value: analysis });
      if (!placement || !analysis.closedMarkup)
        throw Object.assign(Error("search contribution requires a closed unit"), {
          code: "UNIT_DELIVERY_BOUNDARY_REQUIRED",
          statusCode: 409,
        });
      const { root, owners, events, htmlUnits, closedMarkup } = analysis;
      facts = {
        version: 2,
        kind: "region-search-facts",
        digest: digest(html),
        value: { root, owners, events, htmlUnits, closedMarkup },
        ...placement,
        palette: [...palette.keys()],
        symbolOutputs: result.symbolOutputs,
        symbolContexts: result.symbolContexts,
      };
      return { body: await session.store.put(serialize(facts)) };
    },
    { verify: (reference) => /^[a-f0-9]{64}$/u.test(reference?.body), restore: read },
  );
  return {
    facts: result.value,
    work: {
      demandSearchFactsBuilt: Number(built),
      demandSearchFactsRestored: Number(!built),
      demandSearchNormalizationUnits: Number(built),
      demandSearchTransientHtmlUnits: built ? facts.value.htmlUnits : 0,
      demandSearchWebUnitsProduced: 0,
      demandSearchResourceWrites: 0,
    },
  };
}
