import { createHash } from "node:crypto";
import { canonical, digest } from "../storage/content-identity.mjs";
import { canonicalRecord } from "./records/navigation-ordered-data.mjs";
import { sourceCodeArtifact, sourceLanguage } from "../renderer/code/code-display.mjs";
import { NAV_RELATIONS } from "./navigation-protocol.mjs";
import { certifyTableLayout } from "./navigation-table-update.mjs";
import { normalizeSymbolTree } from "./navigation-symbol-tree.mjs";
import { createNavigationLocationDisplay } from "./navigation-location-display.mjs";
import { packNavigationRelation } from "./navigation-relation-display.mjs";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Only admitted sources, exact service answers and metadata enter this
// stage. Source highlighting, file tables and guide rendering are siblings.
export async function assembleNavigationSymbols(
  graph,
  { files, sourceBytes, symbols, symbolsById, locationsFor, selection, onProgress, stage },
  partitions,
) {
  const displayLocation = createNavigationLocationDisplay(graph, files, sourceBytes);
  const projectLocation = (loc) => {
    graph.counters.symbolProjectedLocations = (graph.counters.symbolProjectedLocations ?? 0) + 1;
    return displayLocation(loc);
  };
  const orderedSymbols = [...symbols].sort(
    (a, b) => Number(Boolean(a.referenceSymbol)) - Number(Boolean(b.referenceSymbol)) || compare(a.id, b.id),
  );
  const referenceOwners = new Map();
  for (const symbol of orderedSymbols) {
    if (symbol.referenceSymbol && !referenceOwners.has(symbol.referenceSymbol))
      throw Error("dangling shared reference identity");
    referenceOwners.set(
      symbol.id,
      symbol.referenceSymbol ? referenceOwners.get(symbol.referenceSymbol) : symbol.id,
    );
  }
  // Only missing normalization leaves request declaration displays. The
  // shared promise map deduplicates declarations across concurrent leaves.
  const declarationFile = (symbol) =>
    symbol.query?.file ?? locationsFor(symbol.id, "definitions")[0]?.file ?? "source.txt";
  const declarationDisplay = new Map();
  const declaration = async (symbol) => {
    const file = declarationFile(symbol),
      text = symbol.hover.declaration,
      key = sourceLanguage(file) + ":" + text;
    if (!declarationDisplay.has(key))
      declarationDisplay.set(key, sourceCodeArtifact(graph.store.root, file, text));
    return declarationDisplay.get(key);
  };
  stage("declaration-display", { mode: "on-demand-in-missing-symbol-partitions" });
  const relationPlans = new WeakMap();
  const emptyRelationInput = canonical({ locations: [], sources: [] });
  const emptyRelationPlan = {
    locations: [],
    identity: digest(emptyRelationInput),
    bytes: Buffer.byteLength(emptyRelationInput),
  };
  function relationPlan(id, action) {
    const owner = action === "references" ? referenceOwners.get(id) : id;
    const locations = locationsFor(owner, action);
    // The semantic state belongs to the symbol metadata. Empty geometry is
    // identical across actions, including queried-empty vs unsupported; this
    // never removes or merges those distinct states in the emitted record.
    if (locations.length === 0) return emptyRelationPlan;
    const prior = relationPlans.get(locations);
    if (prior) return prior;
    const dependencies = new Map();
    for (const loc of locations) {
      const bytes = sourceBytes.get(loc.file);
      if (
        !bytes ||
        !Number.isSafeInteger(loc.start) ||
        !Number.isSafeInteger(loc.end) ||
        loc.start < 0 ||
        loc.end < loc.start ||
        loc.end > bytes.length
      )
        throw Error("definition/reference points outside the frozen source");
      dependencies.set(loc.file, files[loc.file].hash);
    }
    const sources = [...dependencies].sort(([a], [b]) => compare(a, b));
    // Inline relations fit in one digest call. Stream larger ones so a popular
    // declaration never needs a second full-size serialized location list.
    let plan;
    if (locations.length <= 8) {
      const text = canonicalRecord({ locations, sources });
      plan = { locations, identity: digest(text), bytes: Buffer.byteLength(text) };
    } else {
      const identity = createHash("sha256");
      let bytes = 0;
      const append = (text) => {
        identity.update(text);
        bytes += Buffer.byteLength(text);
      };
      // Hash bounded spans with the enclosing array's exact separators.
      // A long list no longer makes a native hashing call per coordinate.
      const appendItems = (items) => {
        for (let at = 0; at < items.length; at += 256) {
          const part = canonicalRecord(items.slice(at, at + 256));
          append((at ? "," : "") + part.slice(1, -1));
        }
      };
      append('{"locations":[');
      appendItems(locations);
      append('],"sources":[');
      appendItems(sources);
      append("]}");
      plan = { locations, identity: identity.digest("hex"), bytes };
    }
    graph.counters.relationIdentityBytes = (graph.counters.relationIdentityBytes ?? 0) + plan.bytes;
    relationPlans.set(locations, plan);
    return plan;
  }
  const inputRecords = orderedSymbols
    .filter((symbol) => !selection || selection.symbols.has(symbol.id))
    .map((symbol) => {
      const metadata = Object.create(null);
      for (const key of Object.keys(symbol)) if (!NAV_RELATIONS.includes(key)) metadata[key] = symbol[key];
      const identity = canonicalRecord({
        metadata,
        actions: NAV_RELATIONS.map((action) => [action, relationPlan(symbol.id, action).identity]),
      });
      const bytes = Buffer.byteLength(identity);
      graph.counters.symbolIdentityBytes = (graph.counters.symbolIdentityBytes ?? 0) + bytes;
      return { id: symbol.id, identity: digest(identity), bytes };
    });
  const relationResults = new Map();
  const projectRelation = (plan) => {
    const result = relationResults.get(plan.identity);
    if (result) return result;
    const work = packNavigationRelation(graph, plan, projectLocation, partitions);
    // A single inline location is already final. Only paginated and
    // multi-location results need to rendezvous on a pending operation.
    relationResults.set(plan.identity, work);
    if (!Array.isArray(work)) work.catch(() => relationResults.delete(plan.identity));
    return work;
  };
  const symbolTable = await normalizeSymbolTree(graph, inputRecords, {
    partitions,
    onProgress: ({ completed, total }) =>
      onProgress({ stage: "symbols", completed, files: total, unit: "符号", file: "符号导航归一化" }),
    normalize: async (symbolId) => {
      const symbol = symbolsById.get(symbolId);
      const { id, ...record } = symbol;
      for (const action of NAV_RELATIONS) {
        const plan = relationPlan(id, action);
        const result = plan === emptyRelationPlan ? [] : projectRelation(plan);
        record[action] = Array.isArray(result) ? result : await result;
      }
      if (symbol.hover?.declaration) {
        record.hover = {
          ...symbol.hover,
          code: await declaration(symbol),
        };
      }
      record.tag = "symbol-record";
      return record;
    },
  });
  if (partitions)
    await certifyTableLayout(
      partitions,
      symbolTable,
      { resources: "symbol-records", leafBytes: 32768 },
      async () => symbolTable,
    );
  stage("symbol-relations", {
    symbols: symbols.length,
    normalized: graph.counters.symbolNormalizedRecords ?? 0,
    projectedLocations: graph.counters.symbolProjectedLocations ?? 0,
    uniqueDeclarations: declarationDisplay.size,
  });
  return symbolTable;
}
