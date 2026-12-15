import { projectSearch, searchSectionIdentity } from "../../src/shared/search/search-projection.mjs";
import { htmlSearchAdapter } from "../../scripts/search/search-html-adapter.mjs";
import { searchMetadata } from "../../scripts/search/search-metadata.mjs";
import {
  readSearchNormalization,
  searchObservationScope,
} from "../../compiler/search/projection/search-text-analysis.mjs";
import { allocateSearchOwner } from "../../scripts/search/search-owner-allocation.mjs";
const attr = htmlSearchAdapter.attr;

/** Search meaning and public owner allocation are independent of HTML bytes.
 * Consumers supply a structural view plus authored collision identities.
 * An optional owner sink places attributes into unit references instead of a
 * whole article string; both modes execute this same traversal and allocator. */
export function* projectArticleSearchSteps(
  article,
  {
    collisionIds,
    compiled = false,
    cacheProjection = false,
    locators,
    onOwner,
    onWork,
    onContribution,
    onSegment,
    context,
    readContribution,
    ownerIdentity,
    segmentIdentity,
    foldDependencies,
    onAcceptedContribution,
    onContributionEnd,
  },
  retainRecords,
  sectionDirectory,
) {
  const work = {
    searchTextAnalysesComputed: 0,
    searchTextAnalysesReused: 0,
    searchTextCodeUnitsAnalyzed: 0,
    searchMetadataAnalyses: 0,
    searchContributionsComputed: 0,
    searchContributionsReused: 0,
    searchContributionEventsComputed: 0,
  };
  const metadataByScope = new WeakMap();
  const sections = [],
    sectionIdentities = [],
    sectionMap = new Map(),
    // projectSearch keeps one crumb array identity until the next heading.
    sectionByCrumb = new WeakMap(),
    owners = new WeakMap(),
    edits = [],
    nodeToBlock = new WeakMap(),
    refsByBlock = [];
  // Authored reservations are read-only. Generated allocation is local to this
  // projection, so native contribution indexes need not be copied or enumerated.
  const reservations = typeof collisionIds?.has === "function" ? collisionIds : new Set(collisionIds);
  let nextGeneratedOwner = 0,
    unownedOrdinal = 0,
    b = [],
    parts = [],
    rowCount = 0;
  const sectionId = (section) => {
    const key = searchSectionIdentity(section);
    if (sectionDirectory) return sectionDirectory.intern(section, key);
    let index = sectionMap.get(key);
    if (index === undefined) {
      index = sections.length;
      sectionMap.set(key, index);
      sections.push(section);
      sectionIdentities.push(key);
    }
    return index;
  };
  const sourceIds = cacheProjection ? new Set(collisionIds) : null;
  const { adapter: projectionAdapter, pathOf } = locators;
  const adapter = compiled
    ? {
        ...projectionAdapter,
        heading: (node) => node.compiledHeadingText ?? projectionAdapter.heading(node),
        normalize: (chunks, refs) =>
          readSearchNormalization(chunks, refs, work) ?? projectionAdapter.normalize(chunks, refs),
      }
    : { ...projectionAdapter };
  if (segmentIdentity)
    adapter.segmentIdentity = (event) => {
      const first = event.refs.find(Boolean),
        owner = first?.compiledSearch?.owner;
      return owner ? segmentIdentity(owner, first) : null;
    };
  if (compiled && readContribution)
    adapter.observations = (node, context) => readContribution(node, context, adapter, work);
  if (onContribution)
    adapter.checkpoint = (node, context) =>
      onContribution(node, {
        ...context,
        metadata: searchMetadata(node, attr),
      });
  if (onContributionEnd) adapter.endContribution = onContributionEnd;
  if (onAcceptedContribution)
    adapter.acceptContribution = (node, product) => {
      const indices = new Map(product.sections.map(({ s, section }) => [s, sectionId(section)]));
      const same = product.sections.every(({ s }) => indices.get(s) === s);
      const rows = same
        ? product.rows
        : Object.freeze(product.rows.map((row) => Object.freeze({ ...row, s: indices.get(row.s) })));
      if (retainRecords) {
        parts.push(b, rows);
        b = [];
      }
      rowCount += rows.length;
      onAcceptedContribution({ node, product, rows, remapped: !same });
    };

  for (const segment of projectSearch(article, adapter, context)) {
    if (!segment) {
      yield;
      continue;
    }
    const refs = segment.refs.filter(Boolean),
      first = refs[0],
      last = refs.at(-1);
    const compiled = first.compiledSearch;
    let owner = compiled?.owner ?? first.parentNode;
    if (!compiled && owner !== last.parentNode) {
      const ancestors = new Set();
      for (let node = last; node; node = node.parentNode) ancestors.add(node);
      while (!ancestors.has(owner)) owner = owner.parentNode;
    }
    if (!owners.has(owner)) {
      const identity = ownerIdentity?.(owner);
      const allocated = allocateSearchOwner(
        {
          id: attr(owner, "id"),
          marked: attr(owner, "data-search-owner") !== null,
          identity,
        },
        { ordinal: unownedOrdinal, next: nextGeneratedOwner },
        reservations,
      );
      if (!identity) unownedOrdinal++;
      const { id, addition } = allocated;
      nextGeneratedOwner = allocated.next;
      owners.set(owner, id);
      if (onOwner) onOwner({ owner, id, addition });
      else if (addition) edits.push({ at: owner.sourceCodeLocation.startTag.endOffset - 1, text: addition });
    }
    let sectionIndex = sectionByCrumb.get(segment.crumb);
    if (sectionIndex === undefined) {
      sectionIndex = sectionId({
        slug: segment.slug,
        d: segment.d,
        crumb: segment.crumb,
        title: segment.title,
      });
      sectionByCrumb.set(segment.crumb, sectionIndex);
    }
    const index = rowCount++,
      scope = compiled && searchObservationScope(first);
    let metadata = scope && metadataByScope.get(scope);
    if (!metadata) {
      metadata = searchMetadata(scope || first, attr);
      work.searchMetadataAnalyses++;
      if (scope) metadataByScope.set(scope, metadata);
    }
    const record = {
      id: segment.identity ?? segmentIdentity?.(owner, first) ?? segment.id,
      txt: segment.txt,
      ...(compiled
        ? {
            ...metadata,
            ...compiled.metadata,
            kind: compiled.metadata.kind === "prose" ? metadata.kind : compiled.metadata.kind,
          }
        : metadata),
      ...(segment.folded ? { folded: true } : {}),
      s: sectionIndex,
      o: owners.get(owner),
      a: compiled?.path ?? pathOf(first, owner),
      ...(foldDependencies ? { folds: foldDependencies(first, segment) } : {}),
    };
    if (retainRecords) b.push(record);
    onSegment?.({
      segment,
      record,
      owner,
      sectionIdentity: sectionDirectory
        ? sectionDirectory.identityAt(sectionIndex)
        : sectionIdentities[sectionIndex],
    });
    if (cacheProjection) {
      refsByBlock.push(segment.refs);
      for (const ref of refs) nodeToBlock.set(ref, index);
    }
  }
  onWork?.(work);
  if (!retainRecords)
    return sectionDirectory
      ? { sectionCount: sectionDirectory.count, rowCount }
      : { sections, sectionIdentities, rowCount };
  edits.sort((a, b) => a.at - b.at);
  return {
    sections,
    sectionIdentities,
    get b() {
      if (parts.length) {
        parts.push(b);
        b = parts.flat();
        parts = [];
      }
      return b;
    },
    edits,
    nodeToBlock,
    refsByBlock,
    sourceIds,
  };
}

function finishProjection(steps) {
  for (;;) {
    const result = steps.next();
    if (result.done) return result.value;
  }
}

export const projectArticleSearch = (article, options) =>
  finishProjection(projectArticleSearchSteps(article, options, options.retainRecords ?? true));
