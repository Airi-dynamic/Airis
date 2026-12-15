/** A closed paragraph edit over an existing complete page result. This is a
 * consumer of the normal paragraph/block/delivery/search producers; it never
 * restores wire data as a native article or substitutes a partial preview. */
import { parseFragment } from "parse5";
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { readSemanticBlock } from "../../semantic/blocks/semantic-block-ir.mjs";
import { prepareSemanticBlock, readSemanticPageUnit } from "../../semantic/blocks/semantic-block-page.mjs";
import { UnitDeliveryReader, unitDeliveryResource } from "../units/unit-delivery-reader.mjs";
import { placeUnitDelivery, unitOwnerBindingsAvailable } from "../units/unit-delivery.mjs";
import { openArticleDeliveryPlan, selectStoredUnitDeliveries } from "../article-delivery-store.mjs";
import {
  readStoredSearchProjection,
  saveSearchProjection,
} from "../../search/projection/search-projection.mjs";
import { spliceStoredParagraphSearch, spliceStoredSearchRange } from "./stored-paragraph-search.mjs";
import { placeStoredPageRange } from "../catalog/stored-page-range.mjs";
import { readDocumentArtifact } from "../../document/input/document-cache.mjs";
import { compactSearchBlock } from "../../search/projection/page-search-record.mjs";
import { readPageSearch } from "../../../scripts/search/search-html-adapter.mjs";
import { externalizeSearchSeed } from "../../../render/search/prepare-search-html.mjs";
import { hashText, tokensOf, normalizeSearchChunks } from "../../../src/shared/search/search-core.mjs";
import { SEARCH_PROJECTION_VERSION } from "../../../src/shared/search/search-projection.mjs";
import { scopedParagraphSearchIdentity } from "../search/article-search-input.mjs";
import { inspectRenderedContent } from "../../renderer/rendered-content-inspection.mjs";
import { spliceSearchSeedTree } from "../../search/seed/search-seed-tree-store.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
import { logicalOutputEntries, logicalOutputValid } from "../../logical/storage/logical-output-entries.mjs";
const address = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const unavailable = () =>
  Object.assign(Error("stored paragraph page scope is unavailable"), {
    code: "STORED_PARAGRAPH_PAGE_UNAVAILABLE",
  });
const recoverable = (error) =>
  [
    "STORED_PARAGRAPH_PAGE_UNAVAILABLE",
    "ARTICLE_DELIVERY_PLAN_INVALID",
    "UNIT_DELIVERY_BOUNDARY_REQUIRED",
    "ARTICLE_SEARCH_HASH_COUNTS_INVALID",
    "ARTICLE_SEARCH_HASH_REPLACEMENT_REQUIRED",
    "SEARCH_PROJECTION_UNAVAILABLE",
    "SEMANTIC_BLOCK_INVALID",
    "INVALID_PAGE_TEMPLATE",
    "SEARCH_SEED_TREE_INVALID",
    "DOCUMENT_BASELINE_INVALID",
    "DOCUMENT_BASELINE_UNAVAILABLE",
    "LOGICAL_OUTPUTS_UNAVAILABLE",
  ].includes(error?.code) ||
  error?.code === "PREPARED_WEB_UNIT_INVALID" ||
  error instanceof SyntaxError ||
  (!error?.code &&
    /^(?:missing\/corrupt search projection tree|invalid search (?:projection|tree)|invalid index |incompatible index tree|页内索引|incompatible search seed)/u.test(
      error?.message ?? "",
    ));
const content = (part) => {
  const { sourcePosition: _position, ...value } = part;
  return value;
};
const one = (html, old, next) => {
  const at = html.indexOf(old);
  if (at < 0 || html.indexOf(old, at + old.length) >= 0) throw unavailable();
  return html.slice(0, at) + next + html.slice(at + old.length);
};
const plain = (html) => {
  const tree = parseFragment(html);
  if (tree.childNodes.length !== 1) throw unavailable();
  const paragraph = tree.childNodes[0];
  if (
    paragraph.tagName !== "p" ||
    paragraph.attrs.length ||
    paragraph.childNodes.length !== 1 ||
    paragraph.childNodes[0].nodeName !== "#text"
  )
    throw unavailable();
  const text = normalizeSearchChunks([{ text: paragraph.childNodes[0].value }], false).text;
  if (!text) throw unavailable();
  return text;
};
const closed = (unit) => {
  const { delivery, value } = unit;
  if (
    !delivery ||
    !value ||
    !value.closedMarkup ||
    value.root.tagName !== "p" ||
    value.events.length !== 1 ||
    value.events[0].kind !== "segment" ||
    delivery.parts.length !== 1 ||
    delivery.parts[0].kind !== "shard" ||
    delivery.resources.length !== 1 ||
    delivery.owners.length !== 1 ||
    delivery.collisionIds.length ||
    delivery.evidence.contexts !== 0 ||
    delivery.evidence.errors ||
    delivery.evidence.code ||
    delivery.evidence.diagram
  )
    throw unavailable();
};

export async function spliceStoredParagraphPage({
  session,
  previous,
  edit,
  input,
  rawSourceDigest,
  algorithmKey,
  analysisKey,
  articleIdentity,
  parameters,
  stableInputKey,
  slots,
  slotsFor,
  pageRelative,
  sharedResources,
  assets,
  trustedPayloads,
  checkSlots,
  checkCollision,
  signal,
  onWork,
}) {
  if (!previous || !edit || session.force || !trustedPayloads) return null;
  // Native contribution products own their local search section tables. The
  // historical HTML splice cannot replace that composition with a flat corpus.
  if (previous.search?.storage === 3) return null;
  const work = { pageStoredParagraphAttempts: 1 },
    started = performance.now();
  try {
    signal?.throwIfAborted();
    const locator = previous.pageTemplate;
    // Input manifests bind raw author bytes; rendered manifests bind the expanded
    // source consumed by the existing renderer. These are distinct identities.
    const oldSourceManifest =
      edit.oldSourceManifest ??
      (
        await readDocumentArtifact(session.store, edit.oldDocumentArtifact, {
          sourceDigest: edit.oldSourceDigest,
          references: false,
          signal,
        })
      ).metadata.sourceManifest;
    const oldRenderedDigest = oldSourceManifest?.sha256,
      newRenderedDigest = input.sourceManifest?.sha256;
    if (!address(rawSourceDigest) || !address(oldRenderedDigest) || !address(newRenderedDigest))
      throw unavailable();
    const { sha256: _oldSha, bytes: _oldBytes, ...oldSourceFacts } = oldSourceManifest;
    const { sha256: _newSha, bytes: _newBytes, ...newSourceFacts } = input.sourceManifest;
    if (canonical(oldSourceFacts) !== canonical(newSourceFacts)) throw unavailable();
    if (
      previous.sourceHash !== edit.oldSourceDigest ||
      previous.documentArtifact !== edit.oldDocumentArtifact ||
      edit.newSourceDigest !== rawSourceDigest ||
      articleIdentity.sourceDigest !== rawSourceDigest ||
      input.sourceDigest !== newRenderedDigest ||
      !previous.articleDelivery ||
      !previous.search ||
      locator?.version !== 1 ||
      !address(locator.body) ||
      locator.compiled !== edit.oldDocumentArtifact ||
      locator.algorithmKey !== algorithmKey ||
      locator.stableInputKey !== stableInputKey ||
      locator.parameters?.assets !== parameters.assets ||
      locator.parameters?.review !== false ||
      locator.parameters?.distribution !== parameters.distribution ||
      locator.parameters?.articleDelivery !== true ||
      locator.identity !== keyOf("page-template-slots/v1", locator.compiled, locator.parameters)
    )
      throw unavailable();
    const bytes = await session.store.get(locator.body);
    if (!bytes) throw unavailable();
    let old;
    try {
      old = JSON.parse(bytes);
    } catch {
      throw unavailable();
    }
    let templateBytes, template;
    if (address(old?.template)) {
      templateBytes = await session.store.get(old.template);
      if (!templateBytes) throw unavailable();
      template = templateBytes.toString("utf8");
      // The HTML-only splice below retires the logical root and falls back to
      // resident-shell reading. Keep current native pages on their unified
      // path until the logical product has its own local rewrite.
      if (template.includes('<script type="application/json" id="airi-logical-document"')) {
        work.pageStoredParagraphLogicalDocumentFallback = 1;
        throw unavailable();
      }
      if (logicalRangeRefValid(old.payloadDirectory)) {
        // The legacy HTML-only splice still owns its historical complete
        // resource map. Native logical pages return to their normal producer
        // above before materializing this compatibility representation.
        old.payloads = {};
        for await (const [file, hash] of logicalOutputEntries(session.store, old.payloadDirectory, signal))
          old.payloads[file] = hash;
      }
    }
    if (
      !old ||
      typeof old !== "object" ||
      !address(old.template) ||
      !old.payloads ||
      Array.isArray(old.payloads) ||
      !old.articleDelivery ||
      canonical(old.articleDelivery) !== canonical(previous.articleDelivery) ||
      !old.pageProof?.verified ||
      !old.pageProof.slotPrefixAbsent ||
      old.pageProof.sourceDigest !== oldRenderedDigest ||
      old.pageProof.pageRelative !== pageRelative ||
      old.pageProof.algorithmKey !== algorithmKey ||
      old.pageProof.assetsKey !== parameters.assets ||
      old.pageProof.stableInputKey !== stableInputKey ||
      !old.contentEvidence ||
      old.contentEvidence.contexts !==
        (input.sourceManifest.sourceContexts ?? input.sourceManifest.contextFences) ||
      old.contentEvidence.errors !== false
    )
      throw unavailable();
    if (!old.projection || typeof old.projection !== "object") throw unavailable();
    const { version: _oldVersion, ...oldProjection } = old.projection;
    const { version: _previousVersion, ...previousProjection } = previous.search;
    if (canonical(oldProjection) !== canonical(previousProjection)) throw unavailable();
    for (const [file, hash] of Object.entries(old.payloads))
      if (!logicalOutputValid(file, hash) || trustedPayloads[file] !== hash) throw unavailable();
    // This adapter cannot update the logical tree and geometry atomically.
    // Reuse unchanged units through the ordinary native producer after edits.
    if (template.includes('id="airi-logical-document"')) {
      onWork?.({ ...work, pageStoredParagraphLogicalRebuilds: 1 });
      return null;
    }
    const oldSlots = slotsFor(locator.identity);
    checkSlots(template, oldSlots, Boolean(sharedResources));
    const identity = {
      ...articleIdentity,
      sourceDigest: edit.oldSourceDigest,
      artifact: edit.oldDocumentArtifact,
    };
    const directory = await openArticleDeliveryPlan(session.store, previous.articleDelivery, identity, {
      signal,
    });
    let articleDelivery, beforeSearch, afterSearch, selectedUnits, newResources, scopedIdentity, searchOffset;
    if (edit.kind === "range") {
      const range = await placeStoredPageRange({
        session,
        directory,
        edit,
        template,
        payloads: old.payloads,
        analysisKey,
        plain,
        closed,
        checkCollision,
        signal,
      });
      ({ template, beforeSearch, afterSearch, selectedUnits, newResources } = range);
      articleDelivery = await directory.splice(
        edit.from,
        edit.before.length,
        range.replacements,
        articleIdentity,
        { signal },
      );
      work.pageStoredRangePartsRemoved = edit.before.length;
      work.pageStoredRangePartsInserted = edit.after.length;
    } else {
      const row = await directory.at(edit.ordinal, { signal });
      if (
        !row.block ||
        canonical(content(row.block)) !== canonical(content(edit.oldPart)) ||
        !Array.isArray(row.palette) ||
        row.palette.length ||
        edit.newPart.palette?.length ||
        row.shards !== 1 ||
        row.search.length !== 1 ||
        row.search[0].folded === true ||
        row.reference.analysisKey !== analysisKey
      )
        throw unavailable();
      const oldRaw = await readSemanticBlock(session.store, edit.oldPart),
        newRaw = await readSemanticBlock(session.store, edit.newPart);
      const oldText = plain(oldRaw),
        newText = plain(newRaw);
      scopedIdentity = scopedParagraphSearchIdentity(row);
      searchOffset = row.searchOffset;
      if (
        row.search[0].txt !== oldText ||
        (!scopedIdentity && row.search[0].id !== hashText(oldText) + "-0") ||
        newRaw.includes("/*airi-page-slot:")
      )
        throw unavailable();
      const deliveryReader = new UnitDeliveryReader(session.store, { maxBytes: 0 });
      const selected = await selectStoredUnitDeliveries(session.store, directory, [edit.ordinal], {
        signal,
        unitReader: { deliveryReader },
        analysisKey,
      });
      const oldUnit = await readSemanticPageUnit(edit.oldPart, row.reference, {
        store: session.store,
        cacheRoot: session.store.root,
        deliveryReader,
        purpose: "page",
        signal,
        analysisKey,
        palette: [],
      });
      closed(oldUnit);
      const reference = await prepareSemanticBlock({
        block: edit.newPart,
        palette: [],
        analysisKey,
        cacheRoot: session.store.root,
        signal,
      });
      const nextUnit = await readSemanticPageUnit(edit.newPart, reference, {
        store: session.store,
        cacheRoot: session.store.root,
        deliveryReader,
        purpose: "page",
        signal,
        analysisKey,
        palette: [],
      });
      closed(nextUnit);
      if (
        !unitOwnerBindingsAvailable(nextUnit.delivery, row.edits) ||
        nextUnit.delivery.owners[0].at !== oldUnit.delivery.owners[0].at
      )
        throw unavailable();
      newResources = [];
      const placed = placeUnitDelivery(nextUnit.delivery, {
        edits: row.edits,
        firstShard: row.firstShard,
        emitReference: (body, bytes, kind) => {
          const file = kind + "/" + body + ".bin";
          newResources.push({ file, body, bytes });
          return file;
        },
      });
      if (placed.shards.length !== 1) throw unavailable();
      for (const resource of newResources)
        if (!(await unitDeliveryResource(nextUnit.resource(resource.body)))) throw unavailable();
      const nextRow = { ...row.search[0], id: scopedIdentity ?? hashText(newText) + "-0", txt: newText };
      const replacement = {
        ...row,
        reference: nextUnit.reference,
        htmlUnits: nextUnit.htmlUnits,
        shards: 1,
        block: edit.newPart,
        palette: [],
        search: [nextRow],
      };
      // Native scope keeps this paragraph's owner/event identity. Legacy global
      // FNV numbering instead requires the directory's unique/absence proof.
      articleDelivery = await directory.replace(edit.ordinal, replacement, articleIdentity, { signal });
      template = one(template, selected.selectedUnits[0].html, placed.html);
      beforeSearch = row.search;
      afterSearch = [nextRow];
      selectedUnits = selected.selectedUnits;
      checkCollision(newRaw);
    }
    // Legacy owner addresses also belong to the previous generation. The
    // resident-shell adapter resolves them from the updated native projection.
    template = template.replace(/<script\b(?=[^>]*\bid="airi-content-addresses")[^>]*>[^<]*<\/script>/gu, "");
    for (const [name, oldToken] of Object.entries(oldSlots)) {
      if (["indexFile", "releaseFile", "indexFileEncoded", "releaseFileEncoded"].includes(name)) {
        template = template.replaceAll(oldToken, slots[name]);
        continue;
      }
      if (!template.includes(oldToken) && name === "diagramJS") continue;
      template = one(template, oldToken, slots[name]);
    }
    template = one(
      template,
      `data-page-version="${oldRenderedDigest}"`,
      `data-page-version="${newRenderedDigest}"`,
    );
    template = one(
      template,
      `<meta name="${assets.sourceDigestMeta}" content="${oldRenderedDigest}">`,
      `<meta name="${assets.sourceDigestMeta}" content="${newRenderedDigest}">`,
    );
    const boot = '<code class="boot-output-line">sha256 <!-- -->';
    template = one(
      template,
      boot + oldRenderedDigest.slice(0, 12) + "</code>",
      boot + newRenderedDigest.slice(0, 12) + "</code>",
    );
    const verification = inspectRenderedContent(input.id, input.sourceManifest, template, {
      sourceDigestMeta: assets.sourceDigestMeta,
      contentEvidence: old.contentEvidence,
    });
    if (verification.failures.length) throw unavailable();
    const start = template.indexOf('<script id="airi-page-search"'),
      tagEnd = template.indexOf(">", start),
      end = template.indexOf("</script>", tagEnd);
    if (start < 0 || tagEnd < start || end < tagEnd) throw unavailable();
    const tag = template.slice(start, tagEnd + 1),
      seedFile = /\bdata-seed-file="([^"]+)"/u.exec(tag)?.[1];
    const seedEncoding = /\bdata-seed-encoding="([^"]+)"/u.exec(tag)?.[1];
    const payloads = { ...old.payloads };
    for (const resource of selectedUnits.flatMap((unit) => unit.resources))
      if (!template.includes(resource.file)) delete payloads[resource.file];
    for (const resource of newResources) payloads[resource.file] = resource.body;
    let index, seedSections, seedOldCount, rawBytes, seeded;
    const directorySections =
      edit.kind !== "range" && scopedIdentity ? await directory.readSections({ signal }) : null;
    const tree =
      edit.kind !== "range" && scopedIdentity
        ? await spliceSearchSeedTree({
            store: session.store,
            previous: old,
            file: seedFile,
            encoding: seedEncoding,
            bytes: Number(/\bdata-bytes="([0-9]+)"/u.exec(tag)?.[1]),
            index: searchOffset,
            before: beforeSearch[0],
            after: afterSearch[0],
            sections: directorySections,
            count: directory.indexRows,
            signal,
            work,
          })
        : null;
    if (tree) {
      index = searchOffset;
      seedSections = directorySections;
      seedOldCount = directory.indexRows;
      rawBytes = tree.bytes;
      const replacement = `<script id="airi-page-search" type="application/json" data-search-ignore data-projection="${SEARCH_PROJECTION_VERSION}" data-bytes="${tree.bytes}" data-seed-file="${tree.file}" data-seed-digest="${tree.body}" data-seed-encoding="${tree.encoding}"></script>`;
      template = template.slice(0, start) + replacement + template.slice(end + 9);
      for (const body of tree.removed) delete payloads["search-seeds/" + body + ".bin"];
      for (const [file, body] of tree.added) payloads[file] = body;
      seeded = { bytes: tree.bytes, packedBytes: tree.packedBytes };
      work.pageStoredParagraphSeedTree = 1;
    } else {
      // Legacy/inline/dictionary seeds retain the complete producer. A current-block tree
      // can return to that format without retaining any obsolete patch resources.
      const files = Object.keys(old.payloads).filter((file) => file.startsWith("search-seeds/")),
        loaded = new Map();
      await mapBoundedIO(
        files,
        8,
        async (file) => {
          const bytes = await session.store.get(old.payloads[file]);
          if (!bytes) throw unavailable();
          loaded.set(file, bytes);
        },
        { signal },
      );
      const seed = readPageSearch(
        template,
        seedFile
          ? (file) => {
              const bytes = loaded.get(file);
              if (!bytes) throw unavailable();
              return bytes;
            }
          : null,
      );
      if (
        seed?.projection !== SEARCH_PROJECTION_VERSION ||
        !Array.isArray(seed.b) ||
        !Array.isArray(seed.sections)
      )
        throw unavailable();
      index = -1;
      for (let i = 0; i < seed.b.length; i++)
        if (seed.b[i].id === beforeSearch[0].id) {
          if (index >= 0) throw unavailable();
          index = i;
        }
      if (
        index < 0 ||
        canonical(seed.b.slice(index, index + beforeSearch.length)) !== canonical(beforeSearch)
      )
        throw unavailable();
      seedOldCount = seed.b.length;
      const insertedIds = new Set(afterSearch.map((row) => row.id));
      if (
        insertedIds.size !== afterSearch.length ||
        seed.b.some((row, i) => (i < index || i >= index + beforeSearch.length) && insertedIds.has(row.id))
      )
        throw unavailable();
      seed.b.splice(index, beforeSearch.length, ...afterSearch);
      if (Object.hasOwn(seed, "lexicon")) {
        const wordsFor = (text) =>
          new Set(
            [...tokensOf(text)]
              .filter((token) => /^[a-z]{4,32}$/iu.test(token))
              .map((token) => token.toLowerCase()),
          );
        const beforeWords = wordsFor(beforeSearch.map((row) => row.txt).join(" ")),
          afterWords = wordsFor(afterSearch.map((row) => row.txt).join(" "));
        if (beforeWords.size === afterWords.size && [...beforeWords].every((word) => afterWords.has(word))) {
          work.pageStoredParagraphLexiconReused = 1;
          work.pageStoredParagraphLexiconRowsScanned = 0;
        } else {
          const words = new Set();
          for (const block of seed.b)
            for (const token of tokensOf(block.txt))
              if (/^[a-z]{4,32}$/iu.test(token)) words.add(token.toLowerCase());
          seed.lexicon = { v: 1, words: [...words].sort() };
          work.pageStoredParagraphLexiconRowsScanned = seed.b.length;
        }
      } else {
        work.pageStoredParagraphLexiconAbsent = 1;
        work.pageStoredParagraphLexiconRowsScanned = 0;
      }
      const rawSeed = JSON.stringify(seed).replace(/</gu, "\\u003c");
      rawBytes = Buffer.byteLength(rawSeed);
      const inline = `<script id="airi-page-search" type="application/json" data-search-ignore data-projection="${seed.projection}" data-bytes="${rawBytes}">${rawSeed}</script>`;
      template = template.slice(0, start) + inline + template.slice(end + 9);
      for (const file of files) delete payloads[file];
      let seedBytes;
      seeded = externalizeSearchSeed(
        template,
        (buffer, hash) => {
          const file = "search-seeds/" + hash + ".bin";
          seedBytes = buffer;
          payloads[file] = hash;
          return file;
        },
        { minBytes: assets.pageTransform.searchSeedMinBytes },
      );
      template = seeded.html;
      if (seeded.packedBytes) {
        const body = await session.store.put(seedBytes);
        if (payloads["search-seeds/" + body + ".bin"] !== body) throw unavailable();
      }
      seedSections = seed.sections;
    }
    let search;
    if (old.projection.storage === 2) {
      // The original seed and compact tree share the authenticated old row rank.
      search =
        edit.kind === "range"
          ? await spliceStoredSearchRange({
              store: session.store,
              projection: old.projection,
              index,
              before: beforeSearch.map(compactSearchBlock),
              after: afterSearch.map(compactSearchBlock),
              sections: seedSections,
              expectedCount: seedOldCount,
              signal,
              onWork: (value) => Object.assign(work, value),
            })
          : await spliceStoredParagraphSearch({
              store: session.store,
              projection: old.projection,
              index,
              before: compactSearchBlock(beforeSearch[0]),
              after: compactSearchBlock(afterSearch[0]),
              sections: seedSections,
              expectedCount: seedOldCount,
              signal,
              onWork: (value) => Object.assign(work, value),
            });
    } else {
      const projection = await readStoredSearchProjection(session.store, old.projection);
      let compactIndex = -1;
      for (let i = 0; i < projection.blocks.length; i++)
        if (projection.blocks[i].id === beforeSearch[0].id) {
          if (compactIndex >= 0) throw unavailable();
          compactIndex = i;
        }
      if (
        compactIndex < 0 ||
        canonical(projection.blocks.slice(compactIndex, compactIndex + beforeSearch.length)) !==
          canonical(beforeSearch.map(compactSearchBlock)) ||
        canonical(projection.sections) !== canonical(seedSections)
      )
        throw unavailable();
      projection.blocks.splice(compactIndex, beforeSearch.length, ...afterSearch.map(compactSearchBlock));
      search = await saveSearchProjection(session.store, projection, old.projection.relative, {
        encoding: old.projection.storage === 2 ? "tree" : undefined,
        signal,
      });
    }
    const storedTemplate = await session.store.put(template);
    signal?.throwIfAborted();
    const patched = {
      ...old.patched,
      seedBytes: seeded.bytes ?? 0,
      seedPackedBytes: seeded.packedBytes ?? 0,
      seedChunks: seeded.seedChunks ?? 0,
      seedChunksReused: seeded.seedChunksReused ?? 0,
      seedPlanScannedBytes: seeded.seedPlanScannedBytes ?? 0,
      seedPlanComparedBytes: seeded.seedPlanComparedBytes ?? 0,
      seedPlanJoined: seeded.seedPlanJoined ?? 0,
      seedChunksDirectReused: seeded.seedChunksDirectReused ?? 0,
      seedChunkHashedBytes: seeded.seedChunkHashedBytes ?? 0,
    };
    const pageProof = { ...old.pageProof, sourceDigest: newRenderedDigest };
    Object.assign(work, {
      pageStoredParagraphHits: 1,
      pageStoredParagraphMs: performance.now() - started,
      pageStoredParagraphTemplateBytes: templateBytes.length,
      pageStoredParagraphSeedBytes: rawBytes,
      pageStoredParagraphScopedIdentity: Number(Boolean(scopedIdentity)),
      ...directory.work,
    });
    onWork?.(work);
    return {
      template: storedTemplate,
      payloads,
      projection: search,
      patched,
      articleDelivery,
      pageProof,
      contentEvidence: old.contentEvidence,
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (!recoverable(error)) throw error;
    onWork?.({ ...work, pageStoredParagraphFallback: 1, pageStoredParagraphMs: performance.now() - started });
    return null;
  }
}
