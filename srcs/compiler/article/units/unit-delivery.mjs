import { prepareBlockArticle } from "../blocks/block-article-producer.mjs";
import { renderedContentEvidence } from "../../../render/content/rendered-content-evidence.mjs";
import { prepareSearchHtml } from "../../../render/search/prepare-search-html.mjs";
import { prepareContentShards } from "../../../render/content/prepare-content-shards.mjs";
import { sourceCollisionIds, sourceOwnerIds } from "../../../scripts/authoring/source/source-id-index.mjs";
import { shardPlaceholderAttributes } from "../../../render/content/shard-placeholder.mjs";
import {
  isSearchOwnerInsertion,
  searchOwnerInsertionId,
} from "../../../src/shared/search/search-owner-id.mjs";

const OPEN = '<article class="content">',
  CLOSE = "</article>";
const inverse = (edits, offset) => {
  let shift = 0;
  for (const [at, text] of edits) {
    if (offset < at + shift) break;
    if (offset < at + shift + text.length) throw Error("unit cut intersects an inserted owner");
    shift += text.length;
  }
  return offset - shift;
};

/** Produce one delivery from the canonical search/shard/reading-map algorithms.
 * Returned bodies are immutable resources; the envelope contains only resident
 * text, local occurrence recipes and compact consumer metadata. */
export async function prepareUnitDelivery({
  html,
  value,
  paletteHtml = "",
  budgetBytes = 131072,
  minShardBytes = 4096,
}) {
  const prepared = await prepareUnitPlacement({ html, value, paletteHtml, budgetBytes });
  if (!prepared) return null;
  const { parsed, searched } = prepared;
  const resources = new Map(),
    cuts = [];
  prepareContentShards(searched, {
    parsedArticle: { ...parsed, pageHtml: searched },
    budgetBytes,
    minShardBytes,
    emit: (bytes, hash) => {
      resources.set(hash, bytes);
      return "content-shards/" + hash + ".bin";
    },
    onShard: (cut) => cuts.push(cut),
  });
  if (!parsed) return null;
  return unitDeliveryEnvelope({ html, parsed, resources, cuts, budgetBytes, minShardBytes });
}

/** Placement identity is needed by search/range consumers before Web payloads
 * exist. Both consumers use the canonical search and shard partition planner;
 * this path never compresses shards or builds reading-map resources. */
export async function prepareUnitSearchFacts({ html, value }) {
  const prepared = await prepareUnitPlacement({ html, value, paletteHtml: "", budgetBytes: 131072 });
  if (!prepared) return null;
  const { parsed, searched } = prepared;
  const { partition } = prepareContentShards(searched, {
    planningOnly: true,
    parsedArticle: { ...parsed, pageHtml: searched },
  });
  return {
    shardCount: partition.count,
    collisionIds: [...sourceCollisionIds(html)],
    evidence: renderedContentEvidence(html),
  };
}

async function prepareUnitPlacement({ html, value, paletteHtml, budgetBytes }) {
  // The legacy raw ID scanner can match across units after an unclosed quote.
  // Keep that uncommon authored spelling in the full HTML5 boundary.
  if (/\bid="[^"]*$/u.test(html)) return null;
  const article = await prepareBlockArticle(html, {
    inline: true,
    workers: 1,
    minShardBudget: budgetBytes,
    preparedPage: "<head>" + paletteHtml + "</head>" + OPEN + html + CLOSE,
    preparedUnits: [{ from: 0, to: html.length, value }],
    requireIndependentPreparedUnits: true,
  });
  if (!article) return null;
  let parsed;
  const page = "<head>" + paletteHtml + "</head>" + OPEN + html + CLOSE;
  const searched = prepareSearchHtml(page, {
    compiledArticle: article,
    onArticle: (v) => (parsed = v),
    deferSearchSeed: true,
  });
  return parsed ? { parsed, searched } : null;
}

function unitDeliveryEnvelope({ html, parsed, resources, cuts, budgetBytes, minShardBytes }) {
  const edits = parsed.ownerInsertions ?? [];
  const owners = edits.map(([at, text]) => ({ at: at - OPEN.length, text }));
  const parts = [];
  let cursor = 0;
  for (const cut of cuts) {
    const from = inverse(edits, cut.from) - OPEN.length,
      to = inverse(edits, cut.to) - OPEN.length;
    if (from < cursor || to > html.length || cut.content !== html.slice(from, to))
      throw Error("unit shard does not preserve its original body");
    if (from > cursor)
      parts.push({ kind: "literal", from: cursor, to: from, text: html.slice(cursor, from) });
    parts.push({
      kind: "shard",
      from,
      to,
      rawBytes: Buffer.byteLength(cut.content),
      owners: sourceOwnerIds(cut.content),
      visibility: cut.visibility,
      hasDiagram: cut.hasDiagram,
      estimatedHeight: cut.estimatedHeight,
      body: cut.delivery.digest,
      packedBytes: cut.delivery.packedBytes,
    });
    cursor = to;
  }
  if (cursor < html.length)
    parts.push({ kind: "literal", from: cursor, to: html.length, text: html.slice(cursor) });
  return {
    version: 2,
    htmlUnits: html.length,
    budgetBytes,
    minShardBytes,
    evidence: renderedContentEvidence(html),
    collisionIds: [...sourceCollisionIds(html)],
    owners,
    parts,

    resources: [...resources].map(([body, bytes]) => ({ body, bytes: bytes.length })),
    resourceBytes: resources,
  };
}
const replaceId = (id, bindings) => bindings.get(id) ?? id;
function rebindVisibility(trees, bindings) {
  return trees.map((tree) => ({
    ...tree,
    updates: tree.updates.map((update) => {
      const owner = replaceId(update.owner, bindings);
      return {
        ...update,
        owner,
        segments: update.segments.map((segment) => ({
          ...segment,
          o: replaceId(segment.o, bindings),
          id: segment.id.startsWith(update.owner + ":")
            ? owner + segment.id.slice(update.owner.length)
            : segment.id,
        })),
      };
    }),
  }));
}

/** Parent visibility may remove owners observed in the isolated envelope.
 * Such a placement needs the ordinary whole-region lowering, not invented IDs. */
export function unitOwnerBindingsAvailable(delivery, edits) {
  const supplied = new Set(edits.filter((edit) => searchOwnerInsertionId(edit.text)).map((edit) => edit.at));
  return delivery.owners.every((owner) => !/ id="[^"]+"/u.test(owner.text) || supplied.has(owner.at));
}

/** Place a previously authenticated envelope without reading or hashing bodies.
 * Owner edits come from the canonical current-occurrence search allocator. */
export function* placedUnitDeliveryParts(delivery, { edits = [], firstShard = 0 }) {
  if (delivery?.version !== 2 || !Number.isSafeInteger(firstShard) || firstShard < 0)
    throw Error("invalid unit delivery placement");
  const sorted = edits.slice().sort((a, b) => a.at - b.at);
  if (
    sorted.some(
      (e, i) =>
        !Number.isSafeInteger(e.at) ||
        e.at < 0 ||
        e.at >= delivery.htmlUnits ||
        typeof e.text !== "string" ||
        !isSearchOwnerInsertion(e.text) ||
        (i && e.at <= sorted[i - 1].at),
    )
  )
    throw Error("invalid unit owner placement");
  // Bind known compiler insertions only. An authored airi-search spelling is
  // never rewritten just because it resembles a generated ID.
  const names = new Map(),
    byPosition = new Map(sorted.map((edit) => [edit.at, edit]));
  for (const old of delivery.owners) {
    const oldId = / id="([^"]+)"/u.exec(old.text)?.[1];
    if (!oldId) continue;
    const current = byPosition.get(old.at);
    const newId = current && / id="([^"]+)"/u.exec(current.text)?.[1];
    if (!newId) throw Error("unit search owner disappeared");
    names.set(oldId, newId);
  }
  let shardIndex = firstShard,
    editIndex = 0;
  for (const part of delivery.parts) {
    const local = [];
    while (editIndex < sorted.length && sorted[editIndex].at < part.to) {
      const edit = sorted[editIndex++];
      if (edit.at < part.from) throw Error("unit owner is outside its part");
      local.push(edit);
    }
    if (part.kind === "literal") {
      yield { ...part, edits: local };
      continue;
    }
    if (part.kind !== "shard") throw Error("unknown unit delivery part");
    const id = "airi-shard-" + shardIndex++;
    const placement = local.filter((edit) => edit.text).map((edit) => [edit.at - part.from, edit.text]);
    const added = local.flatMap((edit) =>
      [...edit.text.matchAll(/ id="([^"]+)"/gu)].map((match) => match[1]),
    );
    const bytes = part.rawBytes + local.reduce((n, edit) => n + Buffer.byteLength(edit.text), 0);
    yield {
      kind: "shard",
      from: part.from,
      to: part.to,
      ordinal: shardIndex - 1,
      id,
      placement,
      bytes,
      owners: [...part.owners, ...added],
      visibility: rebindVisibility(part.visibility, names),
      hasDiagram: part.hasDiagram,
      estimatedHeight: part.estimatedHeight,
      body: part.body,
      packedBytes: part.packedBytes,
    };
  }
  if (editIndex !== sorted.length) throw Error("unplaced unit search owner");
}

/** The same placement cursor serves HTML delivery and logical address export.
 * Looking up owners never needs to join an envelope's complete resident HTML. */
export function placeUnitDelivery(delivery, options) {
  const html = [],
    shards = [];
  for (const part of placedUnitDeliveryParts(delivery, options)) {
    if (part.kind === "literal") {
      let from = part.from;
      for (const edit of part.edits) {
        html.push(part.text.slice(from - part.from, edit.at - part.from), edit.text);
        from = edit.at;
      }
      html.push(part.text.slice(from - part.from));
      continue;
    }
    const attrs = shardPlaceholderAttributes(part),
      file = options.emitReference(part.body, part.packedBytes, "content-shards");
    attrs.push(`data-shard-file="${file}"`, `data-shard-digest="${part.body}"`);
    html.push("<div " + attrs.join(" ") + "></div>");
    const { id, bytes, packedBytes, placement } = part;
    shards.push({ id, file, digest: part.body, bytes, packedBytes, placement });
  }
  return { html: html.join(""), shards, nextShard: (options.firstShard ?? 0) + shards.length };
}
