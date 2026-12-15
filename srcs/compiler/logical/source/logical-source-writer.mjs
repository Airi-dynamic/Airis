import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { parseFragment } from "parse5";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { isArticleDeliveryPlan } from "../../article/article-delivery-plan.mjs";
import { logicalDocumentSource, legacyLogicalDocumentSource } from "./logical-document-source-access.mjs";
import { logicalSourceChildren, logicalLiteralFormattingRoot } from "../logical-formatting-fields.mjs";
import { UnitDeliveryReader } from "../../article/units/unit-delivery-reader.mjs";
import { projectLogicalDocumentUnits } from "./logical-unit-search.mjs";
import { writeLogicalDocumentComposition } from "../composition/logical-graft-composition.mjs";
import { LogicalOutputCatalog } from "../storage/logical-output-catalog.mjs";
import {
  readCompositionUnit,
  includeCompositionDependencies,
  compositionBoundary,
} from "../../article/units/native-composition-unit.mjs";
import { searchOccurrenceScope } from "../../article/search/article-search-input.mjs";
import { allocateSearchOwner } from "../../../scripts/search/search-owner-allocation.mjs";
import { scopedSearchOwnerId, scopedSearchSegmentId } from "../../../src/shared/search/search-owner-id.mjs";
import { unitOwnerBindingsAvailable } from "../../article/units/unit-delivery.mjs";
import { SourceMemberPlacement } from "../../source/composition/source-member-placement.mjs";
import { SourceMemberOwnership } from "../../source/composition/source-member-ownership.mjs";
import { composeSourceMemberGrafts } from "../../source/composition/source-member-grafts.mjs";
import { storeLogicalRangeEntries, storeLogicalRangeRoots } from "../storage/logical-range-store.mjs";
import { logicalNodeAddress } from "../../../src/shared/logical/logical-document.mjs";
import { closedSourceExport } from "./closed-source-export.mjs";
import { createNativeWebPlacement } from "../program/logical-native-fields.mjs";
import { nativeUnitWebPlacement, openNativeContributionView } from "../program/logical-native-emitter.mjs";
import { nativeLogicalProgramDOMIds } from "../program/logical-native-program-aliases.mjs";
import { bindNativeSearchFoldDependencies } from "./logical-source-search.mjs";
import {
  logicalCompositionRecipe,
  logicalCompositionProductValid,
  restoreLogicalComposition,
  compositionMemberRows,
  storeCompositionProjections,
} from "../composition/logical-composition-product.mjs";

const attr = (node, name) => node.attrs?.find((field) => field.name === name)?.value;
const identity = (...values) => digest(canonical(values));

/** Join accepted source structures, preserving their actual section containers.
 * One source plan is consumed before asking for the next; completed structure,
 * owner placement and search contributions live in bounded SQLite storage.
 * Source frontends still own their own parsing/admission and scoped Web IDs. */
export const storeLogicalDocumentSources = (options) =>
  storeDocumentSources(options, options.ordinary === true);

async function storeDocumentSources(
  {
    sources,
    store,
    analysisKey,
    maxBytes = 4 * 2 ** 20,
    signal,
    onWork,
    onPalette,
    onProjection,
    onSourceMember,
    onSource,
    session,
    implementation,
    coordinateVersion = 1,
    rootIdentity,
    contributionProducts,
    previous,
    page,
    title,
    includeInSite,
    nativeSource,
    unitViewFactory,
    getUnitViewFactory,
  },
  ordinary = false,
) {
  signal?.throwIfAborted();
  const reader = new UnitDeliveryReader(store, { maxBytes });
  await mkdir(store.root, { recursive: true });
  const directory = await mkdtemp(path.join(store.root, "logical-source-composition-"));
  let database, catalog;
  const placements = new WeakMap(),
    nodeKeys = new WeakMap(),
    bodyScopes = new WeakMap(),
    aliases = new WeakMap();
  const sourceRows = new WeakMap(),
    memberPlans = new Map(),
    nativeSources = [];
  let documents = 0,
    nodes = 0,
    unitCount = 0,
    shards = 0,
    needsUnitView = false,
    searchCount = 0,
    ownerCount = 0;
  try {
    database = new DatabaseSync(path.join(directory, "sources.sqlite"));
    database.exec(
      `PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE sources(identity TEXT PRIMARY KEY) WITHOUT ROWID; CREATE TABLE nodes(ordinal INTEGER PRIMARY KEY,parent INTEGER,identity TEXT ${ordinary ? "" : "UNIQUE "}NOT NULL,value TEXT NOT NULL,unit TEXT,source TEXT NOT NULL,owner TEXT,export_root TEXT); CREATE INDEX node_children ON nodes(parent,ordinal); ${ordinary ? "CREATE INDEX node_identity ON nodes(identity);" : ""} CREATE INDEX node_export ON nodes(export_root,ordinal); CREATE TABLE units(identity TEXT PRIMARY KEY,source TEXT NOT NULL,ordinal INTEGER NOT NULL,value TEXT NOT NULL,projection TEXT,UNIQUE(source,ordinal)) WITHOUT ROWID; CREATE TABLE reservations(identity TEXT PRIMARY KEY) WITHOUT ROWID; CREATE TABLE owners(source TEXT NOT NULL,old TEXT NOT NULL,node TEXT NOT NULL,authored TEXT,marked INTEGER NOT NULL,scope TEXT NOT NULL,value TEXT,segments INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(source,old)) WITHOUT ROWID; CREATE TABLE contributions(ordinal INTEGER PRIMARY KEY,unit TEXT,value TEXT,export_root TEXT); CREATE INDEX contribution_export ON contributions(export_root,ordinal); CREATE TABLE literal_owner_exports(source TEXT NOT NULL,owner TEXT NOT NULL,export_root TEXT,PRIMARY KEY(source,owner)) WITHOUT ROWID; BEGIN`,
    );
    const members = new SourceMemberPlacement(database, signal);
    database.exec(
      "CREATE TABLE closed_literal_roots(identity TEXT NOT NULL,occurrence TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID; CREATE TABLE export_aliases(alias TEXT NOT NULL,owner TEXT NOT NULL,PRIMARY KEY(alias,owner)) WITHOUT ROWID",
    );
    const addLiteralRoot = database.prepare("INSERT INTO closed_literal_roots VALUES(?,?,?)"),
      literalRoot = database.prepare("SELECT identity FROM closed_literal_roots WHERE occurrence=?"),
      addExportAlias = database.prepare("INSERT OR IGNORE INTO export_aliases VALUES(?,?)"),
      exportAlias = (name, owner) => {
        // Native collision facts preserve raw source spellings. The logical
        // address writer uses decoded DOM names, including authored entities.
        const id = name.includes("&")
          ? attr(parseFragment(`<i id="${name.replaceAll('"', "&quot;")}"></i>`).childNodes[0], "id")
          : name;
        addExportAlias.run(id, owner);
      };
    catalog = await LogicalOutputCatalog.open(store, signal);
    const reserve = database.prepare("INSERT OR IGNORE INTO reservations VALUES(?)"),
      reserved = database.prepare("SELECT 1 FROM reservations WHERE identity=?"),
      addNode = database.prepare("INSERT INTO nodes VALUES(?,?,?,?,?,?,?,?)"),
      addUnit = database.prepare("INSERT INTO units(identity,source,ordinal,value) VALUES(?,?,?,?)"),
      findUnit = database.prepare("SELECT identity,value FROM units WHERE source=? AND ordinal=?"),
      addSource = database.prepare("INSERT INTO sources VALUES(?)"),
      findNode = database.prepare("SELECT 1 FROM nodes WHERE identity=?"),
      setUnitContext = database.prepare("UPDATE units SET value=? WHERE identity=?"),
      setUnitProjection = database.prepare("UPDATE units SET value=?,projection=? WHERE identity=?"),
      getProjection = database.prepare("SELECT value,projection FROM units WHERE identity=?"),
      addOwner = database.prepare(
        "INSERT INTO owners(source,old,node,authored,marked,scope) VALUES(?,?,?,?,?,?)",
      ),
      getOwner = database.prepare("SELECT value,scope,segments FROM owners WHERE source=? AND old=?"),
      addContribution = database.prepare("INSERT INTO contributions(unit,value,export_root) VALUES(?,?,?)"),
      addLiteralOwner = database.prepare("INSERT OR REPLACE INTO literal_owner_exports VALUES(?,?,?)"),
      literalOwner = database.prepare(
        "SELECT export_root FROM literal_owner_exports WHERE source=? AND owner=?",
      );
    const reservations = { has: (id) => Boolean(reserved.get(JSON.stringify(id))) };
    const sourceStageStarted = performance.now();
    let membersDeclared = true;
    for await (const source of sources) {
      signal?.throwIfAborted();
      if (typeof source.key !== "string" || !source.key) throw compositionBoundary();
      const consume = async (access) => {
        const sourceIdentity = ordinary ? "article" : source.key,
          sourceKey = JSON.stringify(source.key),
          article = access.article;
        await onSource?.(source, signal, access);
        if (access.nativeSource) nativeSources.push(access.nativeSource);
        for (const rule of access.palette()) onPalette?.([rule]);
        for (const id of access.collisionIds()) reserve.run(JSON.stringify(id));
        addSource.run(sourceKey);
        const bindMembers = await members.capture(source, access.origin);
        membersDeclared &&= bindMembers;
        await includeCompositionDependencies({ outputs: source.outputs, store, catalog, signal });
        const keys = new WeakMap();
        const pending = [
          {
            parent: null,
            parentKey: ordinary ? identity("child", null, 0) : identity("source", sourceIdentity),
            iterator: logicalSourceChildren(article)[Symbol.iterator](),
          },
        ];
        while (pending.length) {
          signal?.throwIfAborted();
          const frame = pending.at(-1),
            next = frame.iterator.next();
          if (next.done) {
            pending.pop();
            continue;
          }
          const node = next.value,
            slot = frame.slot ?? 0;
          frame.slot = slot + 1;
          const marker = attr(node, "data-compiler-unit");
          let key,
            unitKey = null,
            value,
            insertedOwner = null,
            exportRoot = frame.exportRoot ?? null;
          if (marker !== undefined) {
            const ordinal = Number(marker),
              placed = access.nativeUnit?.(node) ?? access.unitDescriptor(ordinal);
            if (!placed.nativeProgram) needsUnitView = true;
            unitKey = ordinary
              ? placed.scope
              : identity("source-unit", sourceIdentity, placed.scope ?? placed.occurrence ?? ordinal);
            key = identity("unit", unitKey);
            if (contributionProducts)
              for (const id of placed.prepared.facts.collisionIds)
                exportAlias(
                  placed.webPlacement ? createNativeWebPlacement(placed.webPlacement).id(id) : id,
                  key,
                );
            if (bindMembers) members.unitAt(sourceKey, access.origin, ordinal, key);
            if (contributionProducts && bindMembers)
              memberPlans.set(unitKey, members.closedUnit(sourceKey, access.origin, ordinal, key));
            const address = ordinary ? logicalNodeAddress("node", key) : "airi-native-region-" + unitKey;
            reserve.run(JSON.stringify(address));
            addUnit.run(
              unitKey,
              sourceKey,
              ordinal,
              JSON.stringify({
                key: unitKey,
                source: sourceIdentity,
                sourceOrdinal: ordinal,
                address,
                reference: placed.reference,
                block: placed.block,
                palette: placed.palette,
                occurrence: ordinary ? placed.occurrence : unitKey,
                ...(ordinary ? { scope: placed.scope } : {}),
                exportOccurrence: placed.exportOccurrence,
                input: placed.input,
                prepared: placed.prepared,
                ...(placed.nativeProgram
                  ? { nativeProgram: placed.nativeProgram, webPlacement: placed.webPlacement }
                  : {}),
              }),
            );
            value = { nodeName: "#document-fragment" };
          } else {
            const name =
                attr(node, "id") ?? attr(node, "data-reader-section") ?? attr(node, "data-section-body"),
              occurrence = access.literalOccurrence?.(node);
            key = name
              ? identity("named", name, node.tagName)
              : occurrence
                ? identity("source-literal", sourceIdentity, occurrence, node.nodeName)
                : identity("child", frame.parentKey, slot);
            const closedLiteral = contributionProducts && access.closedLiteral?.(node);
            if (closedLiteral && !exportRoot) {
              exportRoot = key;
              addLiteralRoot.run(key, closedLiteral.occurrence, JSON.stringify(closedLiteral));
              for (const id of access.nativeLiteralAliases?.(node) ?? []) exportAlias(id, key);
            }
            if (!ordinary && findNode.get(key)) key = identity("duplicate", key, frame.parentKey, slot);
            const attributes = (node.attrs ?? []).map((field) => ({ ...field })),
              owner = access.idForOwner(node);
            if (!ordinary && owner && access.literalOwnership)
              addOwner.run(
                sourceKey,
                owner,
                key,
                attr(node, "id") ?? (contributionProducts ? owner : null),
                Number(attr(node, "data-search-owner") !== undefined),
                searchOccurrenceScope("literal:" + key, 0),
              );
            if (owner) {
              if (contributionProducts) addLiteralOwner.run(sourceKey, owner, exportRoot);
              if (attr(node, "data-search-owner") == null)
                attributes.push({ name: "data-search-owner", value: "" });
              if (!attr(node, "id")) {
                insertedOwner = ordinary ? null : owner;
                attributes.push({ name: "id", value: owner });
              }
            }
            const authored = attr(node, "id");
            if (authored) {
              reserve.run(JSON.stringify(authored));
              if (contributionProducts) addExportAlias.run(authored, exportRoot ?? key);
            }
            value = {
              nodeName: node.nodeName,
              ...(access.nativeLiteral?.(node)
                ? { native: { ...access.nativeLiteral(node), sourceIdentity } }
                : {}),
              ...(logicalLiteralFormattingRoot(node) && node.sourceCodeLocation
                ? {
                    sourceCodeLocation: {
                      startOffset: node.sourceCodeLocation.startOffset,
                      endOffset: node.sourceCodeLocation.endOffset,
                    },
                  }
                : {}),
              ...(node.tagName
                ? { tagName: node.tagName, namespaceURI: node.namespaceURI, attrs: attributes }
                : {}),
              ...(node.value !== undefined ? { value: node.value } : {}),
              ...(node.data !== undefined ? { data: node.data } : {}),
            };
            if (bindMembers) {
              members.literal(sourceKey, node, key);
              if (closedLiteral && exportRoot === key)
                memberPlans.set(key, members.closedLiteral(sourceKey, key));
            }
          }
          keys.set(node, key);
          const ordinal = nodes++;
          addNode.run(
            ordinal,
            frame.parent,
            key,
            JSON.stringify(value),
            unitKey,
            sourceKey,
            insertedOwner,
            exportRoot,
          );
          if (!unitKey)
            pending.push({
              parent: ordinal,
              parentKey: key,
              exportRoot,
              iterator: logicalSourceChildren(node)[Symbol.iterator](),
            });
        }
        if (bindMembers) members.finish(sourceKey);
        const bindSearchRow = ({ nativeFolds, ...row }) => {
          if (!nativeFolds) return row;
          const folds = bindNativeSearchFoldDependencies(nativeFolds, sourceIdentity),
            folded = folds.controls.some(
              (control) =>
                (control.foldHidden && control.hidden) || (!control.summary && control.open === false),
            );
          if (folded !== Boolean(row.folded)) folds.complete = false;
          return { ...row, folds };
        };
        for await (const group of access.groups()) {
          signal?.throwIfAborted();
          if (contributionProducts && group.closedLiteral) {
            const value = group.closedLiteral,
              root = literalRoot.get(value.occurrence)?.identity;
            if (!root) throw compositionBoundary();
            const local = new Map(),
              sections = [];
            const b = value.rows?.map((row) => {
              if (!local.has(row.s)) {
                local.set(row.s, sections.length);
                sections.push(group.sections?.[row.s] ?? access.sectionAt(row.s));
              }
              return { ...bindSearchRow(row), s: local.get(row.s) };
            });
            const { rows: _rows, ...metadata } = value;
            addContribution.run(
              null,
              JSON.stringify({
                key: root,
                source: sourceKey,
                closedLiteral: {
                  ...metadata,
                  ...(value.projection
                    ? { projection: { ...value.projection, b: value.projection.b.map(bindSearchRow) } }
                    : {}),
                  ...(b ? { projection: { sections, b } } : {}),
                },
              }),
              root,
            );
            continue;
          }
          if (Number.isSafeInteger(group.ordinal)) {
            const unit = findUnit.get(sourceKey, group.ordinal);
            if (!unit || !group.context) throw compositionBoundary();
            const { nativeFolds, ...context } = group.context;
            setUnitContext.run(
              JSON.stringify({
                ...JSON.parse(unit.value),
                searchContext: {
                  ...context,
                  ...(nativeFolds
                    ? { foldProof: bindNativeSearchFoldDependencies(nativeFolds, sourceIdentity) }
                    : {}),
                },
              }),
              unit.identity,
            );
            addContribution.run(unit.identity, null, null);
            continue;
          }
          if (ordinary) {
            addContribution.run(
              null,
              JSON.stringify({
                key: identity("literal-group", sourceIdentity, group.index),
                source: sourceKey,
                sections: group.projected.map(
                  (record) => group.sections?.[record.s] ?? access.sectionAt(record.s),
                ),
                b: group.projected.map((record, s) => ({ ...bindSearchRow(record), s })),
              }),
              contributionProducts
                ? (literalOwner.get(sourceKey, group.projected[0]?.o)?.export_root ?? null)
                : null,
            );
            continue;
          }
          for (const [index, owner] of (group.owners ?? []).entries()) {
            const node = keys.get(owner.owner),
              old = group.allocated[index]?.id;
            // A root-owned inline contribution needs a wider native boundary;
            // assigning multiple source owners to the combined article is invalid.
            if (!node || !old) throw compositionBoundary();
            addOwner.run(
              sourceKey,
              old,
              node,
              owner.id ?? null,
              Number(owner.marked),
              searchOccurrenceScope("literal:" + node, 0),
            );
          }
          const indices = new Map(),
            sections = [];
          const rows = group.projected.map((record) => {
            if (!indices.has(record.s)) {
              indices.set(record.s, sections.length);
              sections.push(group.sections?.[record.s] ?? access.sectionAt(record.s));
            }
            return { ...bindSearchRow(record), s: indices.get(record.s) };
          });
          addContribution.run(
            null,
            JSON.stringify({
              key: identity("literal-group", sourceIdentity, group.index),
              source: sourceKey,
              sections,
              b: rows,
            }),
            contributionProducts
              ? (literalOwner.get(sourceKey, group.projected[0]?.o)?.export_root ?? null)
              : null,
          );
        }
        onWork?.({ logicalCompositionSources: ++documents, logicalCompositionStagedNodes: nodes });
      };
      if (typeof source.withSource === "function")
        await source.withSource(
          (value) =>
            consume(
              isArticleDeliveryPlan(value)
                ? legacyLogicalDocumentSource(value)
                : logicalDocumentSource(value),
            ),
          { contributionProducts, nativeSource },
        );
      else await consume(legacyLogicalDocumentSource(source.plan));
    }
    // The private spool remains in its transaction through composition and
    // replay. Only the CAS product is published; intermediate owner/layout
    // updates have no separate persistence or visibility boundary.
    if (contributionProducts) {
      // Reservation spellings also include comments and attributes ending in
      // "id". Refine only disputed native units before deciding whether their
      // actual exported DOM names require the shared first-occurrence writer.
      database.exec(
        "CREATE TABLE disputed_export_aliases AS SELECT alias,owner FROM export_aliases WHERE alias IN (SELECT alias FROM export_aliases GROUP BY alias HAVING count(*)>1)",
      );
      const candidates = database.prepare(
          "SELECT nodes.identity AS owner,units.value FROM nodes JOIN units ON units.identity=nodes.unit WHERE nodes.identity IN (SELECT owner FROM disputed_export_aliases)",
        ),
        disputed = database.prepare("SELECT alias FROM disputed_export_aliases WHERE owner=?"),
        remove = database.prepare("DELETE FROM export_aliases WHERE owner=? AND alias=?");
      for (const row of candidates.iterate()) {
        const unit = JSON.parse(row.value);
        if (!unit.nativeProgram) continue;
        const placement = createNativeWebPlacement(unit.webPlacement),
          ids = new Set(
            [...(await nativeLogicalProgramDOMIds(store, unit.nativeProgram, signal))].map(placement.id),
          );
        for (const { alias } of disputed.iterate(row.owner))
          if (!ids.has(alias)) remove.run(row.owner, alias);
      }
    }
    const sourceStageMs = performance.now() - sourceStageStarted;
    // The ordinary writer resolves duplicate aliases by source preorder.
    // Keep those interacting roots in that writer; independent roots retain
    // disjoint address spaces and can be grafted without changing precedence.
    const sharedAliasRoots = new Set(
      contributionProducts
        ? [
            ...database
              .prepare(
                "SELECT DISTINCT owner FROM export_aliases WHERE alias IN (SELECT alias FROM export_aliases GROUP BY alias HAVING count(*)>1)",
              )
              .iterate(),
          ].map((row) => row.owner)
        : [],
    );
    if (contributionProducts)
      for (const row of database
        .prepare(
          "SELECT DISTINCT coalesce(export_root,identity) AS identity FROM nodes WHERE identity IN (SELECT identity FROM nodes GROUP BY identity HAVING count(*)>1)",
        )
        .iterate())
        sharedAliasRoots.add(row.identity);
    const parentUnitViews = needsUnitView
        ? (unitViewFactory ?? (await getUnitViewFactory?.(nativeSource?.implementation)))
        : null,
      sourceRecipe =
        !contributionProducts && session && implementation
          ? logicalCompositionRecipe(database, catalog, analysisKey, signal)
          : null,
      recipe =
        sourceRecipe &&
        identity(
          "logical-source-coordinate/2",
          sourceRecipe,
          ordinary,
          coordinateVersion,
          rootIdentity ?? null,
          parentUnitViews?.implementation ?? null,
        );
    if (needsUnitView && !parentUnitViews) throw compositionBoundary();
    let built = false;
    const compute = async () => {
      built = true;
      const work = { logicalCompositionSourceStageMs: sourceStageMs },
        projectionStarted = performance.now();
      const closed = contributionProducts
        ? closedSourceExport({
            store,
            products: contributionProducts,
            analysisKey,
            reader,
            reservations,
            ordinary,
            page,
            title,
            includeInSite,
            members,
            nodeIdentity: (node) => nodeKeys.get(node),
            nodeAliases: ordinary ? undefined : (node) => aliases.get(node) ?? [],
            nodeBodyScope: ordinary ? undefined : (node) => bodyScopes.get(node),
            signal,
            onWork,
          })
        : null;
      const setOwner = database.prepare("UPDATE owners SET value=? WHERE source=? AND old=?");
      for (const owner of database.prepare("SELECT source,old,authored,marked,scope FROM owners").iterate()) {
        signal?.throwIfAborted();
        const allocated = allocateSearchOwner(
          {
            id: owner.authored,
            marked: Boolean(owner.marked),
            identity: scopedSearchOwnerId(owner.scope, 0),
          },
          { ordinal: 0, next: 0 },
          reservations,
        );
        setOwner.run(allocated.id, owner.source, owner.old);
        ownerCount++;
      }
      const unitRows = function* () {
        for (const { value } of database.prepare("SELECT value FROM units ORDER BY source,ordinal").iterate())
          yield JSON.parse(value);
      };
      if (closed) {
        for (const row of unitRows()) {
          const placed = await closed.unitSearch(row);
          setUnitContext.run(JSON.stringify(placed), row.key);
          ownerCount += placed.edits.length;
        }
      } else
        for await (const row of projectLogicalDocumentUnits({
          entries: unitRows(),
          store,
          analysisKey,
          maxBytes,
          signal,
          collisionIds: reservations,
          ...(ordinary ? { scopeFor: (row) => row.scope } : {}),
          onWork: (value) => {
            Object.assign(work, value);
            onWork?.(value);
          },
        })) {
          const { search: b, searchSections: sections, ...placement } = row;
          setUnitProjection.run(JSON.stringify(placement), JSON.stringify({ sections, b }), row.key);
          ownerCount += row.edits.length;
        }
      const advance = database.prepare("UPDATE owners SET segments=segments+1 WHERE source=? AND old=?");
      const projections = async function* () {
        for (const contribution of database
          .prepare("SELECT ordinal,unit,value FROM contributions ORDER BY ordinal")
          .iterate()) {
          signal?.throwIfAborted();
          let row, projection;
          if (contribution.unit) {
            const unit = getProjection.get(contribution.unit);
            row = JSON.parse(unit.value);
            projection = JSON.parse(unit.projection);
          } else {
            const literal = JSON.parse(contribution.value);
            row = { key: literal.key, source: JSON.parse(literal.source) };
            projection = {
              sections: literal.sections,
              b: ordinary
                ? literal.b
                : literal.b.map((record) => {
                    const owner = getOwner.get(literal.source, record.o);
                    if (!owner?.value) throw compositionBoundary();
                    const id = scopedSearchSegmentId(owner.scope, owner.segments);
                    advance.run(literal.source, record.o);
                    return { ...record, id, o: owner.value };
                  }),
            };
          }
          searchCount += projection.b.length;
          // Current admitted unit inputs already live in this invocation's
          // spool. Retain only the search producer's placement delta, instead
          // of copying the complete block/palette/context into its memo again.
          const { block: _block, palette: _palette, searchContext: _context, ...placement } = row;
          yield [contribution.unit, contribution.unit ? placement : row, projection];
          await onProjection?.(row, projection, signal);
        }
      };
      let projectionRoot = null,
        searchProducts = null,
        placeSearch;
      if (closed) {
        database.exec(
          "CREATE TEMP TABLE closed_search_outputs(ordinal INTEGER PRIMARY KEY,root TEXT NOT NULL,root_key TEXT,seed TEXT,product TEXT NOT NULL); CREATE INDEX closed_search_placement ON closed_search_outputs(root_key,seed)",
        );
        const complete = database.prepare("INSERT INTO closed_search_outputs VALUES(?,?,?,?,?)"),
          update = database.prepare("UPDATE contributions SET value=? WHERE ordinal=?"),
          staged = database.prepare(
            "SELECT ordinal,product FROM closed_search_outputs WHERE root_key=? AND seed=?",
          ),
          placed = database.prepare("UPDATE closed_search_outputs SET root=?,product=? WHERE ordinal=?");
        placeSearch = (product, flow) => {
          if (!product.searchPlacement) return;
          // A source occurrence can have several placements. Bind only this
          // exact native graft key and original search product, then update
          // each ordinal's own source/metadata rather than borrowing its peer.
          for (const row of staged.iterate(flow.key, product.searchSeed)) {
            const current = JSON.parse(row.product);
            placed.run(
              JSON.stringify(product.searchPlacement.outputs),
              JSON.stringify({ ...current, seed: product.searchPlacement.seed, flow }),
              row.ordinal,
            );
            work.logicalCompositionSearchProductsPlaced =
              (work.logicalCompositionSearchProductsPlaced ?? 0) + 1;
            work.logicalCompositionSearchRowsPlaced =
              (work.logicalCompositionSearchRowsPlaced ?? 0) + current.count;
          }
        };
        const products = async function* () {
          for (const contribution of database
            .prepare("SELECT ordinal,unit,value,export_root FROM contributions ORDER BY ordinal")
            .iterate()) {
            signal?.throwIfAborted();
            let search,
              source,
              rootKey = contribution.export_root;
            if (contribution.unit) {
              const row = JSON.parse(getProjection.get(contribution.unit).value);
              search = row.closedSearch;
              source = row.source;
              rootKey = identity("unit", row.key);
            } else {
              const row = JSON.parse(contribution.value);
              source = JSON.parse(row.source);
              if (row.closedLiteral) {
                search = await closed.literalSearch(row.closedLiteral);
                row.closedLiteral = {
                  occurrence: row.closedLiteral.occurrence,
                  input: row.closedLiteral.input,
                  search,
                };
                update.run(JSON.stringify(row), contribution.ordinal);
              } else search = await closed.searchProduct({ sections: row.sections, b: row.b });
            }
            searchCount += search.projection.blockCount;
            const product = {
              source,
              seed: search.seed,
              projection: search.projection,
              count: search.projection.blockCount,
            };
            complete.run(
              contribution.ordinal,
              JSON.stringify(search.outputs),
              rootKey,
              search.seed.body ?? null,
              JSON.stringify(product),
            );
            yield product;
          }
        };
        for await (const _ of products()) {
          // The body installs completed local bindings at the actual graft
          // offset before these current placement rows are published below.
        }
      } else if (recipe) projectionRoot = await storeCompositionProjections(store, projections(), signal);
      else
        for await (const _ of projections()) {
          /* callbacks consume the contribution */
        }
      work.logicalCompositionProjectionMs = performance.now() - projectionStarted;
      const bodyStarted = performance.now();
      const unitByKey = database.prepare("SELECT value FROM units WHERE identity=?"),
        literalByKey = database.prepare(
          "SELECT value FROM contributions WHERE export_root=? ORDER BY ordinal LIMIT 1",
        ),
        childAfter = database.prepare(
          "SELECT * FROM nodes WHERE parent IS ? AND ordinal>? ORDER BY ordinal LIMIT 1",
        );
      const unitNativeView = (placed, unit, firstShard) =>
        openNativeContributionView({
          store,
          reference: placed.nativeProgram,
          placement: nativeUnitWebPlacement(placed, unit),
          sourceIdentity: ordinary ? "article" : placed.source,
          firstShard,
          signal,
        });
      const children = async function* (parent) {
        let after = -1;
        for (;;) {
          signal?.throwIfAborted();
          const row = childAfter.get(parent, after);
          if (!row) return;
          after = row.ordinal;
          let node;
          if (row.unit) {
            const placed = JSON.parse(unitByKey.get(row.unit).value),
              unit = closed
                ? null
                : await readCompositionUnit(placed, { store, reader, analysisKey, signal });
            if (unit) {
              if (!unitOwnerBindingsAvailable(unit.delivery, placed.edits)) throw compositionBoundary();
              await includeCompositionDependencies({
                unit,
                store,
                catalog,
                signal,
                nativeProgram: Boolean(placed.nativeProgram),
              });
            }
            node = { nodeName: "#document-fragment" };
            const ordinal = ordinary ? placed.sourceOrdinal : unitCount;
            unitCount++;
            if (unit)
              placements.set(node, {
                ordinal,
                block: placed.block,
                unit: { ...unit, occurrence: placed.occurrence },
                scope: ordinary ? placed.scope : placed.key,
                edits: placed.edits,
                firstShard: shards,
              });
            sourceRows.set(node, { row, unit: placed, ordinal, firstShard: shards });
            aliases.set(node, [placed.address]);
            shards += unit
              ? unit.delivery.parts.filter((part) => part.kind === "shard").length
              : placed.prepared.row.shards;
          } else {
            node = JSON.parse(row.value);
            if (row.owner) {
              const owner = getOwner.get(row.source, row.owner);
              if (!owner?.value) throw compositionBoundary();
              node.attrs.find((field) => field.name === "id").value = owner.value;
            }
            node.childNodes = { [Symbol.asyncIterator]: () => children(row.ordinal) };
            sourceRows.set(node, { row });
          }
          nodeKeys.set(node, row.identity);
          bodyScopes.set(node, row.source);
          yield node;
        }
      };
      const ownership = members.count
          ? new SourceMemberOwnership(database, members, signal, {
              previous: previous?.memberComposition,
              composeGrafts: composeSourceMemberGrafts,
            })
          : null,
        product = await writeLogicalDocumentComposition({
          prepareUnitView: parentUnitViews
            ? (placed, onStructure) => parentUnitViews.prepare(placed, { store, signal, onStructure })
            : undefined,
          article: {
            nodeName: "article",
            tagName: "article",
            namespaceURI: "http://www.w3.org/1999/xhtml",
            attrs: [{ name: "class", value: "content" }],
            childNodes: { [Symbol.asyncIterator]: () => children(null) },
          },
          unitFor: async (node) => {
            const entry = sourceRows.get(node),
              placed = entry?.unit;
            if (!placed) return null;
            const existing = placements.get(node);
            if (existing) {
              if (placed.nativeProgram && !existing.nativeView)
                existing.nativeView = await unitNativeView(placed, existing.unit, existing.firstShard);
              return existing;
            }
            const unit = await readCompositionUnit(placed, { store, reader, analysisKey, signal });
            await includeCompositionDependencies({
              unit,
              store,
              catalog,
              signal,
              nativeProgram: Boolean(placed.nativeProgram),
            });
            const placement = {
              ordinal: entry.ordinal,
              block: placed.block,
              unit: { ...unit, occurrence: placed.occurrence },
              scope: ordinary ? placed.scope : placed.key,
              edits: placed.edits,
              firstShard: entry.firstShard,
              ...(placed.nativeProgram
                ? {
                    nativeView: await unitNativeView(placed, unit, entry.firstShard),
                  }
                : {}),
            };
            placements.set(node, placement);
            return placement;
          },
          nativeViewFor: (node) =>
            node.native
              ? openNativeContributionView({
                  store,
                  ...node.native,
                  signal,
                })
              : null,
          ...(closed
            ? {
                previousGrafts: previous?.composition,
                graftFor: async (node, boundary) => {
                  const entry = sourceRows.get(node);
                  if (!entry) return null;
                  if (sharedAliasRoots.has(entry.row.identity)) return null;
                  const raw =
                    entry.row.export_root === entry.row.identity
                      ? literalByKey.get(entry.row.identity)
                      : null;
                  return closed.graft(node, boundary, {
                    unit: entry.unit,
                    memberPlan: memberPlans.get(entry.unit?.key ?? entry.row.identity),
                    literal: raw ? JSON.parse(raw.value).closedLiteral : null,
                    native: node.native,
                    sourceIdentity: node.native?.sourceIdentity ?? entry.unit?.source,
                  });
                },
              }
            : {}),
          nodeIdentity: (node) => nodeKeys.get(node),
          ...(ordinary ? {} : { nodeBodyScope: (node) => bodyScopes.get(node) }),
          nodeObserver: ownership?.observer,
          ...(ordinary ? {} : { nodeAliases: (node) => aliases.get(node) }),
          nodeAddresses: members.count
            ? (node, key) => {
                const target = members.pendingTargets > 0 && members.target(node, key);
                return target || nodeKeys.has(node) ? members.addresses(key) : [];
              }
            : undefined,
          expectedShards: () => shards,
          store,
          coordinateVersion,
          rootIdentity,
          signal,
          onWork: (value) => {
            Object.assign(work, value);
            onWork?.(value);
          },
          onGraft: placeSearch,
        });
      work.logicalCompositionBodyMs = performance.now() - bodyStarted;
      if (closed)
        searchProducts = await storeLogicalRangeEntries(
          store,
          (function* () {
            for (const { product } of database
              .prepare("SELECT product FROM closed_search_outputs ORDER BY ordinal")
              .iterate())
              yield JSON.parse(product);
          })(),
          signal,
        );
      members.finish();
      if (ownership) {
        const manifest = JSON.parse(await store.get(product.manifest)),
          sourceMembers = await ownership.finish({
            store,
            catalog,
            manifest,
            onWork: (value) => {
              Object.assign(work, value);
              onWork?.(value);
            },
          });
        product.manifest = await store.put(JSON.stringify({ ...manifest, sourceMembers }));
      }
      Object.assign(work, {
        logicalCompositionSources: documents,
        logicalCompositionStagedNodes: nodes,
        logicalCompositionUnits: unitCount,
        logicalCompositionShards: shards,
        logicalCompositionSearchSegments: searchCount,
        logicalCompositionSearchOwners: ownerCount,
        logicalCompositionSourceMembers: members.count,
      });
      const completedOutputs = async function* () {
        yield product.outputs;
        yield await catalog.finish();
        for (const value of Object.values(ownership?.composition?.indexOutputs ?? {}))
          if (value) yield value.outputs;
        if (closed)
          for (const { root } of database
            .prepare("SELECT root FROM closed_search_outputs ORDER BY ordinal")
            .iterate())
            yield JSON.parse(root);
      };
      return {
        manifest: product.manifest,
        outputs: await storeLogicalRangeRoots(store, completedOutputs(), signal),
        ...(product.mountGroups ? { mountGroups: product.mountGroups } : {}),
        members: recipe ? await storeLogicalRangeEntries(store, members.rows(), signal) : null,
        projections: projectionRoot,
        ...(closed
          ? {
              searchProducts,
              contributions: await contributionProducts.finish(),
              memberOutline: await storeLogicalRangeEntries(
                store,
                (function* () {
                  for (const row of database
                    .prepare("SELECT DISTINCT target FROM source_members WHERE role='head' ORDER BY target")
                    .iterate())
                    yield row.target;
                })(),
                signal,
              ),
              composition: product.composition ?? null,
              memberComposition: ownership?.composition ?? null,
            }
          : {}),
        work,
        ...(nativeSources.length
          ? { nativeSources: await storeLogicalRangeEntries(store, nativeSources, signal) }
          : {}),
      };
    };
    database.exec("CREATE TABLE projection_replay(ordinal INTEGER PRIMARY KEY,value TEXT NOT NULL)");
    const replay = database.prepare("INSERT INTO projection_replay(value) VALUES(?)");
    const product = recipe
      ? (
          await session.node("logical-composition-product", 1, { input: recipe }, [implementation], compute, {
            signal,
            verify: logicalCompositionProductValid,
            restore: (value) => {
              database.exec("DELETE FROM projection_replay");
              return restoreLogicalComposition(value, {
                store,
                members,
                signal,
                onProjection: (row) => replay.run(JSON.stringify(row)),
              });
            },
          })
        ).value
      : await compute();
    if (!built && onProjection)
      for (const { value } of database
        .prepare("SELECT value FROM projection_replay ORDER BY ordinal")
        .iterate()) {
        signal?.throwIfAborted();
        const [unitKey, fields, projection] = JSON.parse(value),
          unit = unitKey ? getProjection.get(unitKey) : null;
        if (unitKey && !unit) throw compositionBoundary();
        const row = unit ? { ...JSON.parse(unit.value), ...fields } : fields;
        await onProjection(row, projection, signal);
      }
    if (!built)
      for await (const row of compositionMemberRows(store, product.members, signal)) members.restore(row);
    members.finish();
    if (onSourceMember) for (const row of members.rows()) await onSourceMember(row, signal);
    onWork?.({
      ...product.work,
      ...(!built
        ? {
            logicalDocumentPages: 0,
            logicalDocumentBytes: 0,
            logicalDocumentStructureReads: 0,
            logicalDocumentStructureBytes: 0,
            logicalAddressPages: 0,
            logicalAddressBytes: 0,
            logicalBodyPages: 0,
            logicalBodyBytes: 0,
            logicalBodyDataPages: 0,
            logicalBodyDataBytes: 0,
            logicalCompositionBodyMs: 0,
            logicalCompositionProjectionMs: 0,
          }
        : {}),
      logicalCompositionSourceStageMs: sourceStageMs,
      logicalCompositionProjectionBuilt: Number(built),
      logicalCompositionProjectionReused: Number(!built),
      logicalCompositionBuilt: Number(built),
      logicalCompositionReused: Number(!built),
    });
    signal?.throwIfAborted();
    return {
      manifest: product.manifest,
      outputs: product.outputs,
      ...(product.mountGroups ? { mountGroups: product.mountGroups } : {}),
      members: product.members,
      ...(membersDeclared ? { memberCount: members.count } : {}),
      projections: product.projections,
      ...(product.nativeSources ? { nativeSources: product.nativeSources } : {}),
      ...(contributionProducts
        ? {
            searchProducts: product.searchProducts,
            contributions: product.contributions,
            memberOutline: product.memberOutline,
            composition: product.composition,
            memberComposition: product.memberComposition,
          }
        : {}),
    };
  } finally {
    try {
      reader.clear();
    } finally {
      try {
        await catalog?.dispose();
      } finally {
        try {
          database?.close();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    }
  }
}
