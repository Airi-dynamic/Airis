/** Place a closed native contribution range against a committed public page.
 * Untouched envelopes remain opaque. The normal Web/search producers retain
 * authority for every newly placed owner and payload. */
import { parse } from "parse5";
import { canonical } from "../../storage/content-identity.mjs";
import { readSemanticBlock } from "../../semantic/blocks/semantic-block-ir.mjs";
import { prepareSemanticBlock, readSemanticPageUnit } from "../../semantic/blocks/semantic-block-page.mjs";
import { UnitDeliveryReader, unitDeliveryResource } from "../units/unit-delivery-reader.mjs";
import { placeUnitDelivery, unitOwnerBindingsAvailable } from "../units/unit-delivery.mjs";
import { searchOccurrenceScope, scopedParagraphSearchIdentity } from "../search/article-search-input.mjs";
import { searchWebUnit } from "../search/web-search-unit.mjs";
import { projectArticleSearch } from "../../../render/search/project-article-search.mjs";
import { htmlSearchLocators } from "../../../scripts/search/search-html-locators.mjs";
import { scopedSearchOwnerId, scopedSearchSegmentId } from "../../../src/shared/search/search-owner-id.mjs";
const content = (part) => {
  const { sourcePosition: _position, ...value } = part;
  return value;
};
const unavailable = () =>
  Object.assign(Error("stored page range is unavailable"), { code: "STORED_PARAGRAPH_PAGE_UNAVAILABLE" });

/** Final HTML is already resident. Parse its small public placeholder form,
 * not the full logical article or hidden shard bodies. HTML5 token locations
 * keep script/code/author ID spellings out of compiler placement changes. */
function rebasePlaceholders(template, directory, payloads, from, removed, inserted) {
  const tree = parse(template, { sourceCodeLocationInfo: true }),
    changes = [];
  let count = 0;
  const visit = (node) => {
    const attrs = new Map((node.attrs ?? []).map((attr) => [attr.name, attr.value]));
    if (
      node.tagName === "div" &&
      attrs.get("class") === "content-shard" &&
      attrs.has("data-shard") &&
      attrs.has("data-search-window")
    ) {
      const ordinal = count < from ? count : count + removed;
      const id = "airi-shard-" + ordinal,
        file = attrs.get("data-shard-file"),
        body = attrs.get("data-shard-digest"),
        loc = node.sourceCodeLocation;
      if (
        attrs.get("id") !== id ||
        !file ||
        file !== "content-shards/" + body + ".bin" ||
        payloads[file] !== body ||
        !loc?.attrs?.id ||
        node.childNodes.length ||
        loc.startTag.endOffset !== loc.endTag?.startOffset
      )
        throw unavailable();
      if (ordinal >= from + removed && inserted !== removed)
        changes.push({
          from: loc.attrs.id.startOffset,
          to: loc.attrs.id.endOffset,
          text: 'id="airi-shard-' + (ordinal + inserted - removed) + '"',
        });
      count++;
    }
    for (const child of node.childNodes ?? []) visit(child);
    // Template content is not part of the published article placement.
  };
  visit(tree);
  if (count !== directory.shards - removed) throw unavailable();
  let cursor = 0;
  const chunks = [];
  changes.sort((a, b) => a.from - b.from);
  for (const change of changes) {
    if (change.from < cursor) throw unavailable();
    chunks.push(template.slice(cursor, change.from), change.text);
    cursor = change.to;
  }
  chunks.push(template.slice(cursor));
  return chunks.join("");
}

export async function placeStoredPageRange({
  session,
  directory,
  edit,
  template,
  payloads,
  analysisKey,
  plain,
  closed,
  checkCollision,
  signal,
}) {
  if (
    !Array.isArray(edit.before) ||
    !edit.before.length ||
    !Array.isArray(edit.after) ||
    !edit.after.length ||
    !Number.isSafeInteger(edit.from) ||
    edit.from < 0 ||
    edit.from + edit.before.length > directory.count
  )
    throw unavailable();
  const collisionIds = await directory.readCollisionIds({ signal });
  if (!Array.isArray(collisionIds)) throw unavailable();
  const reader = new UnitDeliveryReader(session.store, { maxBytes: 0 }),
    oldRows = [],
    selectedUnits = [],
    oldHtml = [],
    newHtml = [],
    newResources = [],
    replacements = [];
  let oldShards = 0,
    newShards = 0,
    firstShard;
  for (const [offset, part] of edit.before.entries()) {
    signal?.throwIfAborted();
    const ordinal = edit.from + offset,
      row = await directory.at(ordinal, { signal, allowLiteral: true });
    firstShard ??= row.firstShard;
    if (part.kind === "literal") {
      if (part.text.trim() || !row.literal || row.htmlUnits !== part.text.length || row.shards !== 0)
        throw unavailable();
      oldHtml.push(part.text);
      continue;
    }
    if (
      part.kind !== "block" ||
      !row.block ||
      canonical(content(part)) !== canonical(content(row.block)) ||
      row.palette?.length ||
      row.shards !== 1 ||
      !scopedParagraphSearchIdentity(row) ||
      row.search[0].folded === true ||
      row.reference.analysisKey !== analysisKey ||
      row.searchScope !== searchOccurrenceScope(row.occurrence, 0)
    )
      throw unavailable();
    const text = plain(await readSemanticBlock(session.store, part));
    if (row.search[0].txt !== text) throw unavailable();
    const unit = await readSemanticPageUnit(part, row.reference, {
      store: session.store,
      cacheRoot: session.store.root,
      deliveryReader: reader,
      purpose: "page",
      signal,
      analysisKey,
      palette: [],
    });
    closed(unit);
    if (!unitOwnerBindingsAvailable(unit.delivery, row.edits)) throw unavailable();
    const resources = [],
      placed = placeUnitDelivery(unit.delivery, {
        edits: row.edits,
        firstShard: row.firstShard,
        emitReference: (body, bytes, kind) => {
          const file = kind + "/" + body + ".bin";
          resources.push({ file, body, bytes });
          return file;
        },
      });
    for (const resource of resources)
      if (!(await unitDeliveryResource(unit.resource(resource.body)))) throw unavailable();
    oldRows.push(row);
    selectedUnits.push({ resources });
    oldHtml.push(placed.html);
    oldShards += row.shards;
  }
  if (!oldRows.length) throw unavailable();
  // A closed plain scope preserves the incoming heading/visibility context.
  // It must not span section changes or the first/last headings themselves.
  const sectionIndex = oldRows[0].search[0].s,
    section = await directory.sectionAt(sectionIndex, { signal });
  if (!section || oldRows.some((row) => row.search[0].s !== sectionIndex)) throw unavailable();
  const reservations = new Set(collisionIds),
    seen = new Set();
  for (const { part, occurrence } of edit.after) {
    signal?.throwIfAborted();
    if (part.kind === "literal") {
      if (part.text.trim()) throw unavailable();
      newHtml.push(part.text);
      replacements.push({ literal: true, htmlUnits: part.text.length, shards: 0 });
      continue;
    }
    if (
      part.kind !== "block" ||
      part.palette?.length ||
      typeof occurrence !== "string" ||
      !occurrence ||
      seen.has(occurrence)
    )
      throw unavailable();
    seen.add(occurrence);
    const raw = await readSemanticBlock(session.store, part),
      text = plain(raw);
    if (raw.includes("/*airi-page-slot:")) throw unavailable();
    checkCollision(raw);
    const reference = await prepareSemanticBlock({
      block: part,
      palette: [],
      analysisKey,
      cacheRoot: session.store.root,
      signal,
    });
    const unit = await readSemanticPageUnit(part, reference, {
      store: session.store,
      cacheRoot: session.store.root,
      deliveryReader: reader,
      purpose: "page",
      signal,
      analysisKey,
      palette: [],
    });
    closed(unit);
    const scope = searchOccurrenceScope(occurrence, 0),
      edits = [];
    const view = searchWebUnit(unit.value, { proof: unit.delivery });
    const projected = projectArticleSearch(view, {
      compiled: true,
      collisionIds: reservations,
      locators: htmlSearchLocators("lazy"),
      context: { slug: section.slug, depth: section.d, crumb: section.crumb, title: section.title },
      ownerIdentity: () => scopedSearchOwnerId(scope, 0),
      segmentIdentity: () => scopedSearchSegmentId(scope, 0),
      onOwner: ({ owner, addition }) =>
        edits.push({ at: owner.sourceCodeLocation.startTag.endOffset - 1, text: addition }),
    });
    if (
      projected.b.length !== 1 ||
      projected.b[0].txt !== text ||
      projected.b[0].folded === true ||
      projected.sections.length !== 1 ||
      canonical(projected.sections[0]) !== canonical(section)
    )
      throw unavailable();
    const search = projected.b.map((row) => ({ ...row, s: sectionIndex }));
    const facts = (row) => {
      const { txt: _text, id: _id, o: _owner, ...rest } = row;
      return rest;
    };
    if (
      canonical(facts(search[0])) !== canonical(facts(oldRows[0].search[0])) ||
      oldRows.some((row) => canonical(facts(row.search[0])) !== canonical(facts(oldRows[0].search[0])))
    )
      throw unavailable();
    const placed = placeUnitDelivery(unit.delivery, {
      edits,
      firstShard: firstShard + newShards,
      emitReference: (body, bytes, kind) => {
        const file = kind + "/" + body + ".bin";
        newResources.push({ file, body, bytes });
        return file;
      },
    });
    for (const resource of unit.delivery.resources)
      if (!(await unitDeliveryResource(unit.resource(resource.body)))) throw unavailable();
    if (placed.shards.length !== 1) throw unavailable();
    newHtml.push(placed.html);
    newShards += placed.shards.length;
    replacements.push({
      reference: unit.reference,
      htmlUnits: unit.htmlUnits,
      shards: placed.shards.length,
      block: part,
      palette: [],
      occurrence,
      edits,
      search,
      searchScope: scope,
    });
  }
  const before = oldHtml.join(""),
    at = template.indexOf(before);
  if (at < 0 || template.indexOf(before, at + before.length) >= 0) throw unavailable();
  // Remove the authenticated old range before validating/rebasing the retained
  // placeholders; otherwise new IDs could be mistaken for old suffix IDs.
  const marker = "<!--airi-stored-range-cut-->";
  if (template.includes(marker)) throw unavailable();
  template = template.slice(0, at) + marker + template.slice(at + before.length);
  template = rebasePlaceholders(template, directory, payloads, firstShard, oldShards, newShards);
  const cut = template.indexOf(marker);
  template = template.slice(0, cut) + newHtml.join("") + template.slice(cut + marker.length);
  return {
    template,
    replacements,
    selectedUnits,
    newResources,
    beforeSearch: oldRows.flatMap((row) => row.search),
    afterSearch: replacements.flatMap((row) => row.search ?? []),
  };
}
