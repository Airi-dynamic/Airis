import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { UnitDeliveryReader } from "../../article/units/unit-delivery-reader.mjs";
import { readCompositionUnit } from "../../article/units/native-composition-unit-reader.mjs";
import { searchWebUnit } from "../../article/search/web-search-unit.mjs";
import {
  retainSearchContribution,
  readSearchContribution,
} from "../../search/projection/search-contribution.mjs";
import { projectArticleSearch } from "../../../render/search/project-article-search-core.mjs";
import { htmlSearchLocators } from "../../../scripts/search/search-html-locators.mjs";
import { searchOccurrenceScope } from "../../article/search/article-search-input.mjs";
import { scopedSearchOwnerId, scopedSearchSegmentId } from "../../../src/shared/search/search-owner-id.mjs";
import { unitOwnerBindingsAvailable } from "../../article/units/unit-delivery.mjs";
import { createNativeWebPlacement } from "../program/logical-native-fields.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import {
  searchFoldDependenciesValid,
  searchFoldProofValid,
} from "../../../src/shared/search/search-projection.mjs";
import { LogicalUnitView, logicalUnitNeedsStructure } from "../composition/logical-unit-view.mjs";
import { readPreparedWebStructure } from "../../article/regions/prepared-web-unit.mjs";
import { positionWebProjection } from "../../document/page/web-projection-position.mjs";
import { nativeSearchFoldDependencies } from "./logical-source-search.mjs";
import { nativeUnitWebPlacement } from "../program/logical-native-emitter.mjs";

const unavailable = () =>
  Object.assign(Error("Native composition requires the original search context and closed delivery unit"), {
    code: "LOGICAL_UNIT_SEARCH_CONTEXT_UNAVAILABLE",
  });
const validContext = (context) =>
  context &&
  typeof context.slug === "string" &&
  typeof context.title === "string" &&
  Number.isSafeInteger(context.depth) &&
  context.depth >= 1 &&
  context.depth <= 6 &&
  Array.isArray(context.crumb) &&
  context.crumb.every((text) => typeof text === "string") &&
  Array.isArray(context.headings) &&
  context.headings.every(
    (heading) =>
      Number.isSafeInteger(heading?.depth) &&
      heading.depth >= 1 &&
      heading.depth <= 6 &&
      typeof heading.text === "string",
  ) &&
  typeof context.parentFolded === "boolean" &&
  typeof context.parentVisible === "boolean" &&
  (context.folds === undefined || searchFoldDependenciesValid(context.folds)) &&
  (context.foldProof === undefined || searchFoldProofValid(context.foldProof)) &&
  ["prose", "code", "dsl"].includes(context.metadata?.kind);

const locationKey = (node) => {
  const at = node?.sourceCodeLocation;
  return at ? JSON.stringify([node.nodeName, at.startOffset, at.endOffset]) : null;
};

/** Resolve controls in the actual accepted native view. Transport wrappers
 * consume native child slots, so compact HTML5 paths must never manufacture
 * the anonymous details key. The compact tree only locates the text's original
 * ancestry; native lowering supplies each retained control's real identity. */
async function unitFoldDependencies(unit, entry, edits, { store, signal }) {
  let structure = unit.value.shard;
  if (!structure && logicalUnitNeedsStructure(unit)) {
    try {
      structure = (await readPreparedWebStructure(store, unit.reference, { signal })).shard;
    } catch (error) {
      // Optional analysis may have been retired after its native program
      // closed. Supplementary search metadata must not render/reparse that
      // source again; its existing partial proof keeps exact reader fallback.
      if (error.code === "PREPARED_WEB_UNIT_INVALID" && error.stage === "read") return null;
      throw error;
    }
  }
  const view = new LogicalUnitView(unit, { edits: unit.delivery.owners }, structure),
    placement = nativeUnitWebPlacement({ ...entry, edits }, unit);
  if (!view.sourceRoot) return null;
  const identities = new Map(),
    pending = [];
  const enter = (node, key) => {
    const location = locationKey(view.source(node));
    if (location) identities.set(location, key);
    pending.push({ key, children: view.children(node)[Symbol.iterator](), slot: 0 });
  };
  enter(view.root, keyOf("unit", entry.key));
  while (pending.length) {
    signal?.throwIfAborted();
    const frame = pending.at(-1),
      next = frame.children.next();
    if (next.done) {
      pending.pop();
      continue;
    }
    const child = next.value,
      slot = frame.slot++,
      attributes = placement.attributes(child.attrs ?? []),
      attr = (name) => attributes.find((row) => row.name === name)?.value,
      named = attr("id") ?? attr("data-reader-section") ?? attr("data-section-body");
    enter(child, named ? keyOf("named", named, child.tagName) : keyOf("child", frame.key, slot));
  }
  const root = positionWebProjection(view.sourceRoot, 0),
    owners = new Map(),
    sources = [root];
  while (sources.length) {
    const node = sources.pop(),
      location = locationKey(node);
    if (location) owners.set(location, node);
    sources.push(...(node.childNodes ?? []));
  }
  return (first) => {
    let node = owners.get(locationKey(first.compiledSearch.owner));
    if (!node) return null;
    let completePath = true;
    for (const slot of first.compiledSearch.path) {
      const next = node.childNodes?.[slot];
      if (!next) {
        completePath = false;
        break;
      }
      node = next;
    }
    const proof = nativeSearchFoldDependencies(
      node.nodeName === "#text" ? node : { parentNode: node },
      root,
      (source) => {
        const key = identities.get(locationKey(source));
        return key ? { key } : null;
      },
    );
    proof.complete &&= completePath && node.nodeName === "#text";
    return proof;
  };
}

// A metadata-only ancestor represents the producer's captured outer context.
// It is never serialized or traversed as document content. The ordinary search
// adapter still resolves kind/source/role through its existing ancestry rules.
function contextParent(metadata) {
  const classes = [],
    attrs = [];
  if (metadata.kind === "dsl") classes.push("custom-block");
  if (metadata.source || metadata.role === "context-primary") classes.push("source-context");
  if (metadata.role === "heading") classes.push("structured-section");
  if (classes.length) attrs.push({ name: "class", value: classes.join(" ") });
  if (metadata.source) attrs.push({ name: "data-source", value: metadata.source });
  if (["primary", "secondary", "context-primary"].includes(metadata.role))
    attrs.push({
      name: "data-symbol-role",
      value: metadata.role === "context-primary" ? "primary" : metadata.role,
    });
  return {
    nodeName: metadata.kind === "code" ? "pre" : "div",
    tagName: metadata.kind === "code" ? "pre" : "div",
    attrs,
  };
}

/** A closed export already has the source shell's complete authored-name
 * reservations. Project just this admitted unit and retain the allocator's
 * actual name dependencies, rather than fingerprinting every other unit. */
export async function projectLogicalDocumentUnit({
  entry,
  store,
  analysisKey,
  signal,
  collisionIds,
  scope = searchOccurrenceScope("composition:" + entry.key, 0),
  reader: providedReader,
  captureReservations = false,
}) {
  if (!validContext(entry.searchContext)) throw unavailable();
  const reader = providedReader ?? new UnitDeliveryReader(store, { maxBytes: 4 * 2 ** 20 });
  try {
    const unit = await readCompositionUnit(entry, {
        store,
        reader,
        analysisKey,
        signal,
        purpose: "search",
      }),
      locals = new WeakMap(),
      edits = [],
      foldBindings = [],
      probes = new Map();
    const reservations = {
      has(id) {
        const present = Boolean(collisionIds?.has(id));
        if (captureReservations) probes.set(id, present);
        return present;
      },
    };
    const view = searchWebUnit(unit.value, {
      proof: unit.delivery,
      parent: contextParent(entry.searchContext.metadata),
      onOwner: (owner, local) => locals.set(owner, local),
      ...(entry.webPlacement
        ? { placeAttributes: createNativeWebPlacement(entry.webPlacement).attributes }
        : {}),
    });
    retainSearchContribution(view, unit.value, unit.delivery);
    const placement = createNativeWebPlacement(entry.webPlacement ?? undefined),
      foldDependencies = (first, segment) => {
        const local = first.compiledSearch?.folds,
          outer = entry.searchContext.folds,
          controls = [];
        if (local !== undefined && !searchFoldDependenciesValid(local)) throw unavailable();
        let complete =
          local?.complete === true && (entry.searchContext.foldProof?.complete ?? outer?.complete) === true;
        for (const [proof, inside] of [
          [local, true],
          [entry.searchContext.foldProof ? undefined : outer, false],
        ])
          for (const control of proof?.controls ?? []) {
            const { name, tag, root, ...defaults } = control;
            if (root && inside) controls.push({ key: keyOf("unit", entry.key), ...defaults });
            else if (name)
              controls.push({ key: keyOf("named", inside ? placement.id(name) : name, tag), ...defaults });
            else complete = false;
          }
        controls.push(...(entry.searchContext.foldProof?.controls ?? []));
        const outerControls =
          entry.searchContext.foldProof?.controls ?? controls.slice(local?.controls.length ?? 0);
        const folded = controls.some(
          (control) => (control.foldHidden && control.hidden) || (!control.summary && control.open === false),
        );
        // A boolean alone cannot prove an unrecorded CSS/symbol folding cause.
        if (folded !== Boolean(segment.folded)) complete = false;
        const proof = { controls, complete };
        foldBindings.push({ first, segment, proof, outerControls });
        return proof;
      };
    const projection = projectArticleSearch(view, {
      collisionIds: reservations,
      compiled: true,
      cacheProjection: false,
      context: entry.searchContext,
      locators: htmlSearchLocators("lazy"),
      readContribution: readSearchContribution,
      ownerIdentity: (owner) => scopedSearchOwnerId(scope, locals.get(owner)),
      segmentIdentity: (_owner, first) => scopedSearchSegmentId(scope, first.compiledSearch.slot),
      foldDependencies,
      onOwner: ({ owner, addition }) =>
        edits.push({ at: owner.sourceCodeLocation.startTag.endOffset - 1, text: addition }),
    });
    edits.sort((left, right) => left.at - right.at);
    if (!unitOwnerBindingsAvailable(unit.delivery, edits)) throw unavailable();
    const nativeFolds = foldBindings.some(({ first }) => first.compiledSearch.folds?.complete !== true)
      ? await unitFoldDependencies(unit, entry, edits, { store, signal })
      : null;
    if (nativeFolds)
      for (const { first, segment, proof, outerControls } of foldBindings) {
        const local = nativeFolds(first);
        if (!local) continue;
        const outer = entry.searchContext.foldProof;
        // A new source product supplies complete outer native identities. Old
        // source products retain their original named-control fallback proof.
        const controls = new Map(
          (local.complete ? outerControls : proof.controls).map((control) => [control.key, control]),
        );
        for (const control of local.controls) controls.set(control.key, control);
        proof.controls = [...controls.values()];
        const folded = proof.controls.some(
          (control) => (control.foldHidden && control.hidden) || (!control.summary && control.open === false),
        );
        proof.complete = local.complete && outer?.complete === true && folded === Boolean(segment.folded);
      }
    return {
      ...entry,
      reference: unit.reference,
      edits,
      searchScope: scope,
      search: projection.b,
      searchSections: projection.sections,
      ...(captureReservations ? { reservationReads: [...probes] } : {}),
    };
  } finally {
    if (!providedReader) reader.clear();
  }
}

/** Existing native-unit metadata is read twice, never concatenated into a book.
 * First collect authored reservations, including IDs in later units; then the
 * canonical allocator can place each stable occurrence without a global Set.
 * Search context comes from the original structural traversal, not inferred
 * from the first segment or from the inspection catalogue's display order. */
export async function* projectLogicalDocumentUnits({
  entries,
  store,
  analysisKey,
  maxBytes = 4 * 2 ** 20,
  signal,
  onWork,
  onProjection,
  collisionIds,
  scopeFor = (row) => searchOccurrenceScope("composition:" + row.key, 0),
}) {
  signal?.throwIfAborted();
  const reader = new UnitDeliveryReader(store, { maxBytes });
  await mkdir(store.root, { recursive: true });
  const directory = await mkdtemp(path.join(store.root, "logical-unit-search-"));
  let database;
  try {
    database = new DatabaseSync(path.join(directory, "placement.sqlite"));
    database.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE units(ordinal INTEGER PRIMARY KEY,identity TEXT UNIQUE NOT NULL,value TEXT NOT NULL); CREATE TABLE reservations(identity TEXT PRIMARY KEY) WITHOUT ROWID; BEGIN",
    );
    const insert = database.prepare("INSERT INTO units VALUES(?,?,?)"),
      reserve = database.prepare("INSERT OR IGNORE INTO reservations VALUES(?)"),
      find = database.prepare("SELECT 1 FROM reservations WHERE identity=?");
    const reservations = {
      has: (id) => Boolean(find.get(JSON.stringify(id))) || Boolean(collisionIds?.has(id)),
    };
    const read = (row) => readCompositionUnit(row, { store, reader, analysisKey, signal, purpose: "search" });
    let prepared = 0,
      projected = 0,
      segments = 0,
      owners = 0;
    for await (const input of entries) {
      signal?.throwIfAborted();
      // Old owner edits and search rows are occurrence placement, not source
      // input. Do not write another copy of those whole-unit arrays to disk.
      const { edits: _edits, search: _search, searchSections: _sections, ...metadata } = input;
      const row = structuredClone(metadata);
      if (
        typeof row.key !== "string" ||
        !row.key ||
        typeof row.address !== "string" ||
        !row.address ||
        !validContext(row.searchContext)
      )
        throw unavailable();
      const unit = await read(row);
      row.reference = unit.reference;
      for (const id of unit.delivery.collisionIds) reserve.run(JSON.stringify(id));
      reserve.run(JSON.stringify(row.address));
      insert.run(prepared++, JSON.stringify(row.key), JSON.stringify(row));
      onWork?.({ logicalCompositionSearchUnitsPrepared: prepared });
    }
    database.exec("COMMIT");
    for (const entry of database.prepare("SELECT value FROM units ORDER BY ordinal").iterate()) {
      signal?.throwIfAborted();
      const row = JSON.parse(entry.value),
        placed = await projectLogicalDocumentUnit({
          entry: row,
          store,
          reader,
          analysisKey,
          signal,
          collisionIds: reservations,
          scope: scopeFor(row),
        }),
        projection = { b: placed.search, sections: placed.searchSections };
      // Rows keep this projection's local section slots. The normal page search
      // producer consumes the matching sections; no full-book table is built here.
      await onProjection?.(row, projection, signal);
      segments += projection.b.length;
      owners += placed.edits.length;
      onWork?.({
        logicalCompositionSearchUnitsPrepared: prepared,
        logicalCompositionSearchUnits: ++projected,
        logicalCompositionSearchSegments: segments,
        logicalCompositionSearchOwners: owners,
      });
      yield placed;
    }
  } finally {
    try {
      reader.clear();
    } finally {
      try {
        database?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}
