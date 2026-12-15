import { DatabaseSync } from "node:sqlite";
import { keyOf } from "../../storage/content-identity.mjs";
import { projectLogicalDocumentUnit } from "./logical-unit-search.mjs";
import { storeContributionSearch } from "../../article/search/contribution-search-product.mjs";
import { writeLogicalDocumentTree } from "../logical-document-tree.mjs";
import {
  readCompositionUnit,
  includeCompositionDependencies,
} from "../../article/units/native-composition-unit.mjs";
import { LogicalOutputCatalog } from "../storage/logical-output-catalog.mjs";
import { storeLogicalRangeEntries, storeLogicalRangeRoots } from "../storage/logical-range-store.mjs";
import { SourceMemberOwnership } from "../../source/composition/source-member-ownership.mjs";
import { searchOccurrenceScope } from "../../article/search/article-search-input.mjs";
import { logicalPresentation } from "../../../src/shared/logical/logical-presentation-policy.mjs";
import { nativeUnitWebPlacement, openNativeContributionView } from "../program/logical-native-emitter.mjs";
import { encodeLogicalAddressPayload } from "../composition/logical-address-codec.mjs";
import { storeComposedSearchSeed } from "../../article/search/composed-search-seed.mjs";

/** Closed contributions share the real source's parser, allocator and owner
 * inventory. Only the export below them is cached; no serialized flag admits
 * a source, manufactures an ArticleDeliveryPlan or cuts an open HTML5 scope. */
export function closedSourceExport({
  store,
  products,
  analysisKey,
  reader,
  reservations,
  ordinary,
  page,
  title,
  includeInSite,
  members,
  nodeIdentity,
  nodeAliases,
  nodeBodyScope,
  signal,
  onWork,
}) {
  const searchProduct = (projection) =>
    storeContributionSearch({ store, projection, relative: page, title, includeInSite, signal });
  return {
    searchProduct,
    async unitSearch(row) {
      const input = keyOf("closed-unit-search/2", row.key, row.searchContext, ordinary ? row.scope : null),
        previous = await products.prior(row.exportOccurrence, row.input),
        old = previous?.content.search;
      if (old?.input === input && old.reservations.every(([id, present]) => reservations.has(id) === present))
        return { ...row, ...old.placement, closedSearch: old };
      const placed = await projectLogicalDocumentUnit({
        entry: row,
        store,
        reader,
        analysisKey,
        signal,
        collisionIds: reservations,
        scope: ordinary ? row.scope : searchOccurrenceScope("composition:" + row.key, 0),
        captureReservations: true,
      });
      const search = {
        ...(await searchProduct({ sections: placed.searchSections, b: placed.search })),
        input,
        reservations: placed.reservationReads,
        placement: { edits: placed.edits, searchScope: placed.searchScope },
      };
      return { ...row, ...search.placement, closedSearch: search };
    },
    async literalSearch(value, sectionAt) {
      if (value.search) return value.search;
      if (value.projection) {
        // The source program has already normalized this paragraph in its
        // actual inherited context. Reuse only that exact placed projection;
        // an unchanged HTML body alone says nothing about section or owner IDs.
        const projectionInput = keyOf("closed-literal-search-projection/1", value.projection),
          previous = await products.prior(value.occurrence, value.input),
          old = previous?.content.search;
        if (old?.projectionInput === projectionInput) return { ...old, literal: value.literal };
        return {
          ...(await searchProduct(value.projection)),
          projectionInput,
          literal: value.literal,
        };
      }
      const sections = [],
        local = new Map(),
        b = value.rows.map((row) => {
          if (!local.has(row.s)) {
            local.set(row.s, sections.length);
            sections.push(sectionAt(row.s));
          }
          return { ...row, s: local.get(row.s) };
        });
      return { ...(await searchProduct({ sections, b })), literal: value.literal };
    },
    async graft(source, subtree, entry) {
      const row = entry.unit,
        literal = entry.literal,
        memberPlan = entry.memberPlan;
      if (!row && !literal) return null;
      if (row && members.count && !memberPlan) return null;
      if (
        !row &&
        (subtree.context.observed !== null || members.addresses(subtree.key).length) &&
        !memberPlan?.bindings.length
      )
        return null;
      if (row && subtree.context.observed !== null && !memberPlan?.bindings.length) return null;
      const search = row?.closedSearch ?? literal.search,
        rootAliases = [...(nodeAliases?.(source) ?? [])],
        rootBodyScope = nodeBodyScope?.(source) ?? null,
        nativeReference = row?.nativeProgram ?? entry.native?.reference,
        sourceIdentity = ordinary ? "article" : entry.sourceIdentity;
      // A legacy unit has no completed lowering to bind into this product.
      // Its parent retains the ordinary preparation path and its own recipe.
      if (!nativeReference) return null;
      const boundary = keyOf(
        "closed-logical-boundary/1",
        subtree,
        row
          ? {
              key: row.key,
              occurrence: row.occurrence,
              scope: row.scope ?? null,
              webPlacement: row.webPlacement ?? null,
            }
          : null,
        memberPlan?.bindings ?? [],
        search,
        // Parent placement supplies these values; its implementation is not
        // the closed producer. Bind the actual inputs and use that snapshot
        // when computing the leaf. Native lowering contributes its completed
        // body; an unchanged body does not depend on its memo locator.
        { aliases: rootAliases, bodyScope: rootBodyScope },
        nativeReference
          ? {
              body: nativeReference.body,
              placement: row ? (row.webPlacement ?? null) : entry.native.placement,
              sourceIdentity,
            }
          : null,
      );
      const accepted = (content) => !memberPlan || members.restoreUnit(memberPlan, content.memberBindings);
      const product = await products.complete({
        occurrence: row?.exportOccurrence ?? literal.occurrence,
        input: row?.input ?? literal.input,
        prepared: row?.prepared,
        unit: Boolean(row),
        boundary,
        accept: accepted,
        compute: async () => {
          const database = memberPlan?.bindings.length ? new DatabaseSync(":memory:") : null,
            localMembers = database ? memberPlan.capture(database) : null,
            ownership = localMembers ? new SourceMemberOwnership(database, localMembers, signal) : null,
            dependencies = await LogicalOutputCatalog.open(store, signal);
          try {
            const unit = row ? await readCompositionUnit(row, { store, reader, analysisKey, signal }) : null;
            if (unit)
              await includeCompositionDependencies({
                unit,
                store,
                catalog: dependencies,
                signal,
                nativeProgram: Boolean(row.nativeProgram),
              });
            const deliveryOutputs = await dependencies.finish();
            const nativeView = nativeReference
              ? await openNativeContributionView({
                  store,
                  reference: nativeReference,
                  placement: row ? nativeUnitWebPlacement(row, unit) : entry.native.placement,
                  sourceIdentity,
                  signal,
                })
              : null;
            const document = await writeLogicalDocumentTree({
              article: source,
              subtree,
              store,
              signal,
              coordinateVersion: 2,
              nativeView,
              expectedShards: unit ? unit.delivery.parts.filter((part) => part.kind === "shard").length : 0,
              unitFor: (node) =>
                node === source && unit
                  ? {
                      ordinal: row.sourceOrdinal,
                      block: row.block,
                      unit: { ...unit, occurrence: row.occurrence },
                      scope: ordinary ? row.scope : row.key,
                      edits: row.edits,
                      firstShard: 0,
                      nativeView,
                    }
                  : null,
              nodeIdentity,
              nodeAliases: (node) => (node === source ? rootAliases : nodeAliases?.(node)),
              nodeBodyScope: (node) => (node === source ? rootBodyScope : nodeBodyScope?.(node)),
              nodeObserver: ownership?.observer,
              nodeAddresses: localMembers
                ? (node, key) => {
                    localMembers.target(node, key);
                    return localMembers.addresses(key);
                  }
                : undefined,
              onWork,
            });
            const manifest = JSON.parse(await store.get(document.manifest));
            const root = unit?.value.root ?? source,
              presentation = logicalPresentation(
                root.tagName,
                (name) => root.attrs?.find((attribute) => attribute.name === name)?.value,
              );
            // This first transport grouping follows an already complete read.
            // Context/source ranges keep their local preparation. A complete
            // graph may share the same bounded byte closure; its domain
            // records remain range-aware when that closure exceeds the
            // physical delivery budget. Search/member products follow below.
            if (
              manifest.layout.count === 1 &&
              document.subtree.firstReadingKey &&
              document.subtree.firstReadingComponent &&
              presentation?.mount !== "range"
            ) {
              // This completed local directory precedes its external reading
              // group. It owns no pointer back to that group or to a placed
              // page, and publishes the same V2 descriptors the writer made.
              const scope = await store.put(encodeLogicalAddressPayload(JSON.stringify(manifest))),
                scopeOutputs = await storeLogicalRangeEntries(
                  store,
                  [["content-shards/" + scope + ".bin", scope]],
                  signal,
                );
              dependencies.include(scope);
              document.mountGroups = await storeLogicalRangeEntries(
                store,
                [
                  {
                    key: document.subtree.firstReadingKey,
                    root: manifest.root,
                    document: scope,
                    outputs: await storeLogicalRangeRoots(
                      store,
                      [document.outputs, deliveryOutputs, scopeOutputs],
                      signal,
                    ),
                  },
                ],
                signal,
              );
            }
            if (ownership) {
              localMembers.finish();
              manifest.sourceMembers = await ownership.finish({
                store,
                catalog: dependencies,
                manifest,
                onWork,
              });
              document.manifest = await store.put(JSON.stringify(manifest));
            }
            const memberBindings = localMembers ? [...localMembers.bindings()] : [];
            // Local owner spans belong to this completed contribution. Later
            // placement adds only its current flow offset; ordinary edits do
            // not look up every unchanged owner through the full page indexes.
            // Keep the original search input separate: it also participates in
            // the closed boundary and must not change after this derivation.
            const searchPlacement = search.projection.blockCount
              ? await storeComposedSearchSeed({
                  store,
                  manifest,
                  sources: [
                    { source: "contribution", seed: search.seed, count: search.projection.blockCount },
                  ],
                  local: true,
                  signal,
                })
              : null;
            document.outputs = await storeLogicalRangeRoots(
              store,
              [
                document.outputs,
                search.outputs,
                searchPlacement?.outputs,
                await dependencies.finish(),
              ].filter(Boolean),
              signal,
            );
            return { document, search, searchPlacement, memberBindings };
          } finally {
            await dependencies.dispose();
            database?.close();
          }
        },
      });
      if (!accepted(product.content)) throw Error("Closed contribution lost its current member inventory");
      return {
        ...product.content.document,
        memberBindings: product.content.memberBindings,
        searchSeed: search.seed.body,
        searchPlacement: product.content.searchPlacement,
      };
    },
  };
}
