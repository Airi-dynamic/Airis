import { serializeSearchSeed } from "../../search/seed/search-seed-plan.mjs";
import { parseFragment } from "parse5";
import { selectUnitDeliveries } from "./unit-delivery-selection.mjs";
import { bindArticleDeliveryPlan, bindArticlePublicPlan } from "../article-delivery-plan.mjs";
import { inheritSearchProjectionPlan } from "../../search/projection/search-projection-plan.mjs";
import { articleUnitFacts, ArticleCollisionIndex } from "../article-facts.mjs";
import { newUnitArticleWork } from "./unit-article-state.mjs";
import { preparedArticleRoot, preparedArticleUnits } from "../../semantic/article/semantic-page-state.mjs";
import { materializeArticleShell } from "../article-shell.mjs";
import { searchWebUnit } from "../search/web-search-unit.mjs";
import { placeUnitDelivery, unitOwnerBindingsAvailable } from "./unit-delivery.mjs";
import { projectArticleSearch } from "../../../render/search/project-article-search.mjs";
import { htmlSearchLocators } from "../../../scripts/search/search-html-locators.mjs";
import { projectNativeReadingMap } from "../../../render/minimap/reading-map.mjs";
import { SEARCH_PROJECTION_VERSION } from "../../../src/shared/search/search-projection.mjs";
import { searchScopeForUnit, articleSearchUnitInput } from "../search/article-search-input.mjs";
import { scopedSearchOwnerId, scopedSearchSegmentId } from "../../../src/shared/search/search-owner-id.mjs";
import { articleUnitLocationValid, articleLiteralBoundaryValid } from "../article-source-boundary.mjs";
export { articleUnitLocationValid, articleLiteralBoundaryValid } from "../article-source-boundary.mjs";
const OPEN = '<article class="content">',
  CLOSE = "</article>";
const attr = (node, name) => node.attrs?.find((a) => a.name === name)?.value;
const apply = (source, edits) => {
  let from = 0;
  const parts = [];
  for (const edit of edits) {
    if (edit.at < from || edit.to < edit.at || edit.to > source.length)
      throw Error("overlapping unit placement");
    parts.push(source.slice(from, edit.at), edit.text);
    from = edit.to;
  }
  parts.push(source.slice(from));
  return parts.join("");
};

/** Compose only resident shells and authenticated unit envelopes. The same
 * compact search projections and placement encoder serve the full-body route.
 * Unsupported HTML5 boundaries return null before publishing any product. */
export function composeUnitArticle(
  parts,
  { paletteHtml = "", onWork, assemblyState, purpose = "page", selectedUnits } = {},
) {
  if (!["page", "search", "plan", "units"].includes(purpose)) throw Error("invalid unit article purpose");
  const assemblyWork = newUnitArticleWork(),
    substituted = [];
  const prepared = preparedArticleRoot(parts);
  if (prepared?.hasSearchOnly && purpose !== "search") return null;
  let shell;
  if (prepared !== undefined) {
    const shape = prepared?.shell ?? null;
    shell = assemblyState ? assemblyState.shell(shape, assemblyWork) : materializeArticleShell(shape);
    if (!assemblyState) assemblyWork.unitArticleShellUnitsMaterialized += shape?.count ?? 0;
    parts = {
      length: prepared?.count ?? 0,
      *entries() {
        let ordinal = 0;
        for (const unit of preparedArticleUnits(prepared))
          yield [ordinal++, unit.delivery || unit.searchOnly ? { unit } : { html: unit.html }];
      },
    };
  }
  let retainedTree,
    skeleton,
    accepted = false,
    started = false;
  try {
    const inherited = assemblyState?.reuseAssembly(prepared, assemblyWork);
    const records = inherited?.records ?? [],
      chunks = [OPEN],
      collisionIds =
        prepared !== undefined
          ? assemblyState
            ? assemblyState.collisions(prepared, assemblyWork)
            : new ArticleCollisionIndex().update(prepared, assemblyWork)
          : new Set();
    let offset = OPEN.length,
      logical = OPEN.length;
    const evidence = prepared?.facts.evidence ?? { contexts: 0, errors: false, code: false, diagram: false };
    if (prepared && !prepared.facts.compatible) return null;
    const addEvidence = (e) => {
      evidence.contexts += e.contexts;
      for (const key of ["errors", "code", "diagram"]) evidence[key] ||= e[key];
    };
    if (!inherited)
      for (const [ordinal, part] of parts.entries()) {
        if (prepared === undefined) {
          const facts = articleUnitFacts(part.html !== undefined ? { html: part.html } : part.unit);
          if (!facts.compatible) return null;
          for (const id of facts.collisionIds) collisionIds.add(id);
          addEvidence(facts.evidence);
          assemblyWork.unitArticleFactLeavesRead++;
        }
        if (part.html !== undefined) {
          if (!shell) chunks.push(part.html);
          offset += part.html.length;
          logical += part.html.length;
        } else {
          const unit = part.unit;
          if (!unit?.delivery && !(unit?.searchOnly && purpose === "search")) return null;
          const tag = unit.value.root.tagName;
          const marker = shell ? null : "<" + tag + ' data-compiler-unit="' + ordinal + '"></' + tag + ">";
          const to = shell ? shell.slots[ordinal].to : offset + marker.length;
          records.push({ ordinal, unit, from: offset, to, logical, edits: [] });
          if (!shell) chunks.push(marker);
          offset = to;
          logical += unit.htmlUnits;
        }
      }
    if (!shell) chunks.push(CLOSE);
    skeleton = inherited?.source ?? (shell ? shell.source : chunks.join(""));
    if (inherited) logical = OPEN.length + prepared.htmlUnits;
    // A source occurrence may emit several closed contributions at one relative
    // start. Their subslot is local to that occurrence, never the page ordinal.
    // Only the current prepared native root owns occurrence bindings; a facts
    // certificate alone certifies content. Positionless/foreign units fall back.
    if (inherited) for (const { row, unit } of inherited.changed) row.unit = unit;
    const occurrenceSlots = new Map(),
      refreshed = inherited && new Set(inherited.changed.map(({ row }) => row));
    for (const row of records) {
      const unit = row.unit,
        searchScope = prepared !== undefined ? searchScopeForUnit(unit, occurrenceSlots) : null,
        searchInput = articleSearchUnitInput(unit, searchScope);
      // A retained body can acquire a different contribution-local subslot when
      // another contribution changes occurrence. Refresh its existing view too:
      // identity/dirty tracking belongs to the current binding, not only content.
      if (
        refreshed &&
        (row.searchScope !== searchScope || row.searchInput?.key !== searchInput?.key) &&
        !refreshed.has(row)
      ) {
        inherited.changed.push({ row, unit });
        refreshed.add(row);
      }
      row.searchScope = searchScope;
      row.searchInput = searchInput;
    }
    const tree = assemblyState
      ? assemblyState.begin(
          skeleton,
          assemblyWork,
          inherited?.changed.map(({ row }) => row.ordinal),
        )
      : parseFragment(skeleton, { sourceCodeLocationInfo: true });
    if (!assemblyState) assemblyWork.unitArticleSkeletonParsed++;
    retainedTree = tree;
    started = Boolean(assemblyState);
    const article = tree.childNodes[0];
    if (
      article?.tagName !== "article" ||
      tree.childNodes.length !== 1 ||
      article.sourceCodeLocation?.endOffset !== skeleton.length
    )
      return null;
    let byOrdinal;
    const marked = new Set(),
      ownerUnit = new WeakMap(),
      ownerLocals = new WeakMap(),
      allocated = new WeakMap(),
      literalEdits = [],
      ownerOrdinals = new Map();
    let valid = true;
    const visit = (node) => {
      assemblyWork.unitArticleSkeletonNodesVisited++;
      const marker = attr(node, "data-compiler-unit");
      if (marker !== undefined) {
        const row = (byOrdinal ??= new Map(records.map((row) => [String(row.ordinal), row]))).get(marker);
        if (marked.has(row) || !articleUnitLocationValid(node, row, tree)) {
          valid = false;
          return node;
        }
        marked.add(row);
        row.node = node;
        const observeOwner = (owner, local) => {
          ownerUnit.set(owner, row);
          ownerLocals.set(owner, local);
        };
        return assemblyState
          ? assemblyState.view(
              row.ordinal,
              row.unit,
              node.parentNode,
              observeOwner,
              assemblyWork,
              row.searchScope,
            )
          : searchWebUnit(row.unit.value, {
              offset: 0,
              parent: node.parentNode,
              proof: row.unit.delivery ?? row.unit.searchOnly,
              onOwner: observeOwner,
            });
      }
      if (!articleLiteralBoundaryValid(node)) valid = false;
      const children = node.childNodes ?? [],
        viewed = children.map(visit);
      // Only parents of unit markers see a search view; the literal reading map
      // later walks the same tree with its markers restored.
      if (viewed.some((child, i) => child !== children[i])) {
        substituted.push([node, children]);
        node.childNodes = viewed;
      }
      return node;
    };
    let expanded = false;
    if (inherited) {
      // The native shell is the same certified structure. Only changed content
      // receives a new view; unchanged marker parents and coordinates stay valid.
      for (const { row, unit } of inherited.changed) {
        row.unit = unit;
        assemblyState.view(
          row.ordinal,
          unit,
          row.node.parentNode,
          (owner, local) => {
            ownerUnit.set(owner, row);
            ownerLocals.set(owner, local);
          },
          assemblyWork,
          row.searchScope,
        );
      }
    } else {
      visit(article);
      expanded = true;
      if (!valid || marked.size !== records.length) return null;
    }
    const searchOptions = {
      materialize: () => {
        if (!expanded) {
          visit(article);
          expanded = true;
        }
        if (!valid || marked.size !== records.length) throw Error("retained article shell proof changed");
        return article;
      },
      collisionIds,
      inputForView: (root) => {
        const ordinal = assemblyState?.viewOrdinal(root);
        return ordinal === undefined
          ? null
          : (byOrdinal ??= new Map(records.map((row) => [String(row.ordinal), row]))).get(String(ordinal))
              ?.searchInput;
      },
      ownerIdentity: (owner) => {
        const scope = ownerUnit.get(owner)?.searchScope,
          local = ownerLocals.get(owner);
        return scope && Number.isSafeInteger(local) ? scopedSearchOwnerId(scope, local) : null;
      },
      segmentIdentity: (owner, first) => {
        const scope = ownerUnit.get(owner)?.searchScope,
          slot = first.compiledSearch?.slot;
        return scope && Number.isSafeInteger(slot) ? scopedSearchSegmentId(scope, slot) : null;
      },
      compiled: true,
      onWork,
      locators: htmlSearchLocators("lazy"),
      onOwner: ({ owner, id, addition }) => {
        allocated.set(owner, id);
        const row = ownerUnit.get(owner),
          at = owner.sourceCodeLocation.startTag.endOffset - 1;
        if (row) ownerOrdinals.set(id, row.ordinal);
        if (row) row.edits.push({ at, text: addition });
        else if (addition) literalEdits.push({ at, to: at, text: addition });
      },
    };
    const indexed = assemblyState?.projectSearch(article, {
      ...searchOptions,
      unitOf: (owner) => ownerUnit.get(owner)?.ordinal,
    });
    const projected = indexed ?? projectArticleSearch(article, searchOptions);
    assemblyState?.stageAssembly(prepared, records, skeleton);
    const deliveryPlan = assemblyState?.stageDeliveryPlan(prepared, indexed, paletteHtml, retainedTree);
    const capture = (result) =>
      bindArticlePublicPlan(bindArticleDeliveryPlan(result, deliveryPlan), assemblyState?.pendingPublicPlan);
    if (purpose === "units") {
      const selection = selectUnitDeliveries(prepared, indexed, selectedUnits, {
        assemblyState,
        work: assemblyWork,
        onWork,
      });
      accepted = true;
      return capture({ ...selection, paletteHtml });
    }
    if (purpose === "search" || purpose === "plan") {
      accepted = true;
      onWork?.({ unitSearchProjectionOnly: 1, unitDeliveryPlaced: 0, unitDeliveryBodyReads: 0 });
      const byUnit = new Map();
      if (!indexed)
        for (const record of projected.b) {
          const ordinal = ownerOrdinals.get(record.o),
            rows = byUnit.get(ordinal) ?? [];
          rows.push(record);
          byUnit.set(ordinal, rows);
        }
      let byOrdinal;
      return capture({
        searchProjection: inheritSearchProjectionPlan(
          Object.freeze({
            v: 2,
            projection: SEARCH_PROJECTION_VERSION,
            sections: projected.sections,
            get b() {
              return projected.b;
            },
          }),
          indexed,
        ),
        searchPlacementForUnit: (ordinal) => {
          const row = indexed
            ? null
            : (byOrdinal ??= new Map(records.map((row) => [row.ordinal, row]))).get(ordinal);
          if (!indexed && !row) return undefined;
          return {
            edits: indexed ? indexed.editsForUnit(ordinal) : row.edits,
            search: () => (indexed ? indexed.recordsForUnit(ordinal) : (byUnit.get(ordinal) ?? [])),
          };
        },
      });
    }
    if (indexed) literalEdits.push(...indexed.literalEdits);
    for (const row of records) {
      if (indexed) row.edits = indexed.editsForUnit(row.ordinal);
      if (!unitOwnerBindingsAvailable(row.unit.delivery, row.edits)) return null;
    }
    const payloads = new Map(),
      shards = [];
    let nextShard = 0;
    const replacements = [...literalEdits];
    for (const row of records) {
      const placement = {
        edits: row.edits,
        firstShard: nextShard,

        emitReference: (hash, bytes, kind) => {
          const file = kind + "/" + hash + ".bin";
          payloads.set(file, row.unit.resource(hash));
          return file;
        },
      };
      const placed = assemblyState
        ? assemblyState.place(row.ordinal, row.unit.delivery, placement, assemblyWork)
        : placeUnitDelivery(row.unit.delivery, placement);
      nextShard = placed.nextShard;
      shards.push(...placed.shards);
      replacements.push({ at: row.from, to: row.to, text: placed.html });
    }
    for (const [node, children] of substituted) node.childNodes = children;
    const reading = projectNativeReadingMap().manifest;
    replacements.sort((a, b) => a.at - b.at);
    const source = apply(skeleton, replacements),
      bodyHtml = source.slice(OPEN.length, -CLOSE.length);
    const projection = inheritSearchProjectionPlan(
      Object.freeze({
        v: 2,
        projection: SEARCH_PROJECTION_VERSION,
        sections: projected.sections,
        get b() {
          return projected.b;
        },
      }),
      indexed,
    );
    let encodedSeed;
    const produceSeed = () => (encodedSeed ??= serializeSearchSeed(projection, onWork));
    const seedTag =
      '<script id="airi-page-search" type="application/json" data-search-ignore data-projection="' +
      SEARCH_PROJECTION_VERSION +
      '"';
    onWork?.({
      unitDeliveryPlaced: records.length,
      unitDeliveryBodyReads: 0,
      unitDeliverySkeletonUnits: skeleton.length,
      unitDeliveryResidentHtmlUnits: bodyHtml.length,
      unitDeliveryLogicalHtmlUnits: logical,
    });
    accepted = true;
    return capture({
      sourceHtml: bodyHtml,
      bodyHtml,
      paletteHtml,
      capabilities: { code: evidence.code, diagram: evidence.diagram },
      prepareDelivery(html, { onArticle, onProjection, deferSearchSeed = false }) {
        if (deferSearchSeed && !onArticle) throw Error("deferred search seed requires a delivery consumer");
        // The next static-page stage externalizes large seeds. Its authenticated
        // handoff carries the producer, avoiding an intermediate HTML copy.
        // Standalone consumers still receive a complete inline seed by default.
        const encoded = deferSearchSeed ? null : produceSeed();
        const seed = deferSearchSeed
          ? seedTag + " data-seed-pending></script>"
          : seedTag + ' data-bytes="' + encoded.bytes + '">' + encoded.payload + "</script>";
        const at = html.indexOf(OPEN);
        if (at < 0 || html.slice(at, at + source.length) !== source)
          throw Error("unit delivery page body mismatch");
        const final = html.slice(0, at) + source + seed + html.slice(at + source.length);
        onProjection?.(projection);
        onArticle?.({
          contentEvidence: () => ({ ...evidence }),
          consumeDelivery(actual) {
            const where = actual.indexOf(OPEN);
            if (where < 0 || actual.slice(where, where + source.length + seed.length) !== source + seed)
              throw Error("stale unit delivery handoff");
            return {
              articleDeliveryPlan: deliveryPlan,
              shards,
              readingMap: { manifest: reading },
              payloads,
              searchProjection: projection,
              ...(deferSearchSeed ? { deferredSearchSeed: produceSeed } : {}),
            };
          },
        });
        return final;
      },
    });
  } finally {
    for (const [node, children] of substituted) node.childNodes = children;
    if (started) assemblyState.end(skeleton, retainedTree, parts.length, accepted, assemblyWork);
    onWork?.(assemblyWork);
  }
}
