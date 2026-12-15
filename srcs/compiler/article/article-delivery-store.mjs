import {
  readArticleSearchHashCounts,
  replaceUniqueArticleSearchHash,
  uniqueArticleSearchRowHash,
  saveProjectionArticleSearchHashCounts,
  authenticateArticleSearchHashCounts,
} from "./search/article-search-hash-counts.mjs";
import { ContentPublicationBuffer } from "../content/content-publication-buffer.mjs";
import { canonical, digest } from "../storage/content-identity.mjs";
import { nativeSearchProjectionPlan } from "../search/projection/search-projection-plan.mjs";
import { isArticleDeliveryPlan } from "./article-delivery-plan.mjs";
import { validatePreparedWebReference } from "./regions/prepared-web-unit.mjs";
import { parseImmutableJson } from "./regions/immutable-json.mjs";
import { validateUnitSelection } from "../kernel/unit-demand-runtime.mjs";
import { immutable } from "../kernel/value-runtime.mjs";
import { placeUnitDelivery, unitOwnerBindingsAvailable } from "./units/unit-delivery.mjs";
import { unitDeliveryResource } from "./units/unit-delivery-reader.mjs";
import { readSemanticPageUnit } from "../semantic/blocks/semantic-block-page.mjs";
import { codeTokenClass } from "../../render/code/code-palette.mjs";
import { scopedParagraphSearchIdentity } from "./search/article-search-input.mjs";
import { isSearchOwnerScope } from "../../src/shared/search/search-owner-id.mjs";
import { ArticleCollisionIndex } from "./article-facts.mjs";
import { storeLogicalRecords, logicalRecordRows } from "../logical/storage/logical-record-store.mjs";
import { storeLogicalRangeEntries, readStoredLogicalRange } from "../logical/storage/logical-range-store.mjs";
import { logicalTextChunks } from "../logical/storage/logical-range-writer.mjs";
import { logicalRangeRows, logicalRangeRefValid } from "../../src/shared/logical/logical-range.mjs";
const hash = /^[a-f0-9]{64}$/u,
  natural = (x) => Number.isSafeInteger(x) && x >= 0;
const written = new WeakMap();
const invalid = () =>
  Object.assign(Error("invalid persisted article delivery plan"), { code: "ARTICLE_DELIVERY_PLAN_INVALID" });
const boundary = () =>
  Object.assign(Error("selected occurrence is not a closed delivery unit"), {
    code: "UNIT_DELIVERY_BOUNDARY_REQUIRED",
    statusCode: 409,
  });
const referenceFields = [
  "analysisKey",
  "body",
  "analysis",
  "digest",
  "analysisBytes",
  "presentation",
  "delivery",
  "htmlUnits",
  "facts",
  "factsBytes",
  "metadataEncoding",
];
const contentReference = (value) =>
  Object.fromEntries(referenceFields.filter((k) => value[k] !== undefined).map((k) => [k, value[k]]));
export const articleDeliveryStoreWork = () => ({
  articleDeliveryNodesWritten: 0,
  articleDeliveryNodesReused: 0,
  articleDeliveryBytesWritten: 0,
  articleDeliveryPackedNodesWritten: 0,
  articleDeliveryRowsWritten: 0,
  articleDeliveryCountBuildMs: 0,
  articleDeliveryNodesRead: 0,
  articleDeliveryBytesRead: 0,
  articleDeliveryMetadataPagesWritten: 0,
  articleDeliveryMetadataBytesWritten: 0,
  articleDeliveryMetadataPagesRead: 0,
  articleDeliveryMetadataBytesRead: 0,
});

function validateNode(value, kind, identityHash) {
  if (
    !value ||
    value.kind !== kind ||
    !(value.version === 1 || (kind === "article-delivery-directory" && value.version === 2))
  )
    throw invalid();
  if (kind === "article-delivery-directory") {
    if (
      value.identity !== identityHash ||
      !hash.test(value.units) ||
      !hash.test(value.owners) ||
      !natural(value.count) ||
      value.count < 1 ||
      (value.version === 2
        ? ![value.sectionsRoot, value.paletteRoot, value.collisionRoot].every(logicalRangeRefValid) ||
          ["sections", "paletteHtml", "collisionIds"].some((key) => Object.hasOwn(value, key))
        : !Array.isArray(value.sections) ||
          typeof value.paletteHtml !== "string" ||
          (value.collisionIds !== undefined &&
            (!Array.isArray(value.collisionIds) || value.collisionIds.some((id) => typeof id !== "string"))))
    )
      throw invalid();
  } else {
    if (
      !natural(value.count) ||
      value.count < 1 ||
      (kind === "units"
        ? ![value.htmlUnits, value.shards].every(natural)
        : !natural(value.indexRows) ||
          ![value.first, value.last].every((x) => x === null || natural(x)) ||
          (value.first === null) !== (value.last === null) ||
          value.first > value.last)
    )
      throw invalid();
    if (value.base !== undefined) {
      if (
        kind !== "owners" ||
        !hash.test(value.base) ||
        !Number.isSafeInteger(value.shift) ||
        !value.shift ||
        value.rows !== undefined ||
        value.left !== undefined ||
        value.right !== undefined ||
        value.ordinal !== undefined
      )
        throw invalid();
    } else if (value.rows !== undefined) {
      if (
        !Array.isArray(value.rows) ||
        value.rows.length < 2 ||
        value.rows.length > 32 ||
        value.count !== value.rows.length ||
        value.left !== undefined ||
        value.right !== undefined
      )
        throw invalid();
      for (const row of value.rows) {
        if (
          row.count !== 1 ||
          row.rows !== undefined ||
          row.left !== undefined ||
          row.right !== undefined ||
          row.base !== undefined
        )
          throw invalid();
        validateNode(row, kind);
      }
      if (kind === "units") {
        if (
          value.htmlUnits !== value.rows.reduce((sum, row) => sum + row.htmlUnits, 0) ||
          value.shards !== value.rows.reduce((sum, row) => sum + row.shards, 0)
        )
          throw invalid();
      } else {
        const placed = value.rows.filter((row) => row.first !== null);
        if (
          value.indexRows !== value.rows.reduce((sum, row) => sum + row.indexRows, 0) ||
          value.first !== (placed[0]?.first ?? null) ||
          value.last !== (placed.at(-1)?.last ?? null) ||
          placed.some((row, i) => i && placed[i - 1].last >= row.first)
        )
          throw invalid();
      }
    } else if (value.left !== undefined || value.right !== undefined) {
      if (value.count < 2 || !hash.test(value.left) || !hash.test(value.right)) throw invalid();
    } else {
      if (value.count !== 1) throw invalid();
      if (kind === "units") {
        if (value.literal !== true) {
          try {
            validatePreparedWebReference(value.reference);
          } catch {
            throw invalid();
          }
          if (
            !hash.test(value.reference.delivery) ||
            value.reference.htmlUnits !== value.htmlUnits ||
            (value.occurrence !== undefined && typeof value.occurrence !== "string")
          )
            throw invalid();
        }
      } else if (
        value.ordinal !== value.first ||
        value.ordinal !== value.last ||
        (value.searchScope !== undefined && !isSearchOwnerScope(value.searchScope)) ||
        !Array.isArray(value.edits) ||
        value.edits.some(
          (edit, index) =>
            !natural(edit.at) ||
            typeof edit.text !== "string" ||
            (index && edit.at <= value.edits[index - 1].at),
        ) ||
        !Array.isArray(value.search) ||
        value.search.length !== value.indexRows ||
        value.search.some(
          (row) => typeof row.id !== "string" || typeof row.txt !== "string" || typeof row.o !== "string",
        )
      )
        throw invalid();
    }
  }
  return value;
}

/** Persist the canonical preparation and owner/search trees separately. Source
 * positions and prefix offsets never enter a content leaf. Shared native nodes
 * reuse their addresses; no body or resource is read to write this directory. */
export async function saveArticleDeliveryPlan(
  store,
  plan,
  identity,
  { signal, hashCounts, work = articleDeliveryStoreWork() } = {},
) {
  if (!plan) return null;
  if (!isArticleDeliveryPlan(plan)) throw invalid();
  const search = nativeSearchProjectionPlan(plan.projection);
  if (!hashCounts && search.hashCounts) {
    const started = performance.now();
    hashCounts = await saveProjectionArticleSearchHashCounts(store, search.hashCounts, { signal });
    work.articleDeliveryCountBuildMs += performance.now() - started;
  }
  const leaf = (node, kind) => {
    const data = { version: 1, kind, count: 1 };
    if (kind === "units") {
      const unit = node.value.unit,
        block = node.value.block;
      return {
        ...data,
        htmlUnits: node.htmlUnits,
        shards: node.shards,
        ...(unit.delivery
          ? {
              reference: contentReference(unit.reference),
              occurrence: unit.occurrence,
              ...(block ? { block: { ...block, sourcePosition: null }, palette: node.value.palette } : {}),
            }
          : { literal: true }),
      };
    }
    const group = node.value,
      ordinal = group.ordinal ?? null;
    return {
      ...data,
      indexRows: node.indexRows,
      first: ordinal,
      last: ordinal,
      ordinal,
      edits: group.edits ?? [],
      search: group.projected,
      ...(group.context ? { searchContext: group.context } : {}),
      ...(group.searchInput?.scope ? { searchScope: group.searchInput.scope } : {}),
    };
  };
  const packed = (node, kind) => {
    const rows = [],
      visit = (current) => {
        if (current.left) {
          visit(current.left);
          visit(current.right);
        } else rows.push(leaf(current, kind));
      };
    visit(node);
    return {
      version: 1,
      kind,
      count: node.count,
      rows,
      ...(kind === "units"
        ? { htmlUnits: node.htmlUnits, shards: node.shards }
        : {
            indexRows: node.indexRows,
            first: rows.find((row) => row.first !== null)?.first ?? null,
            last: rows.findLast((row) => row.last !== null)?.last ?? null,
          }),
    };
  };
  // Stage children before parents and batch the writes. Only confirmed objects
  // can be reused by later plans sharing the same native nodes.
  const publication = new ContentPublicationBuffer(store, {
    signal,
    onPublished(_entries, receipts) {
      for (const { receipt, hash: body, bytes } of receipts) {
        const { node, key, first, last, packedRows } = receipt;
        work.articleDeliveryNodesWritten++;
        work.articleDeliveryBytesWritten += bytes;
        if (packedRows) {
          work.articleDeliveryPackedNodesWritten++;
          work.articleDeliveryRowsWritten += packedRows;
        } else if (!node.left) work.articleDeliveryRowsWritten++;
        let keys = written.get(node);
        if (!keys) {
          keys = new Map();
          written.set(node, keys);
        }
        if (keys.size >= 4) keys.delete(keys.keys().next().value);
        keys.set(key, { body, first, last });
      }
    },
  });
  const save = async (node, kind) => {
    if (!node) return null;
    signal?.throwIfAborted();
    const key = kind + ":" + store.root,
      known = written.get(node)?.get(key);
    if (known) {
      work.articleDeliveryNodesReused++;
      return known;
    }
    let data, bytes;
    if (node.left && node.count <= 32) {
      data = packed(node, kind);
      bytes = canonical(data);
      if (Buffer.byteLength(bytes) > 128 * 1024) {
        data = undefined;
        bytes = undefined;
      }
    }
    if (!data) {
      if (node.left) {
        const left = await save(node.left, kind),
          right = await save(node.right, kind);
        data = {
          version: 1,
          kind,
          count: node.count,
          left: left.body,
          right: right.body,
          ...(kind === "units"
            ? { htmlUnits: node.htmlUnits, shards: node.shards }
            : { indexRows: node.indexRows, first: left.first ?? right.first, last: right.last ?? left.last }),
        };
      } else data = leaf(node, kind);
      bytes = canonical(data);
    }
    const { first, last } = data;
    const body = await publication.append(bytes, { node, key, first, last, packedRows: data.rows?.length });
    return { body, first, last };
  };
  const units = await save(plan.root, "units"),
    owners = await save(search.root, "owners");
  await publication.flush();
  if (!units || !owners) return null;
  if (hashCounts) {
    if (hashCounts.rows !== search.root.indexRows) throw invalid();
    await readArticleSearchHashCounts(store, hashCounts, [], { signal });
  }
  const metadataOptions = {
    onPublish: ({ pages, bytes }) => {
      work.articleDeliveryMetadataPagesWritten = (work.articleDeliveryMetadataPagesWritten ?? 0) + pages;
      work.articleDeliveryMetadataBytesWritten = (work.articleDeliveryMetadataBytesWritten ?? 0) + bytes;
      work.articleDeliveryBytesWritten += bytes;
    },
  };
  const sectionsRoot = await storeLogicalRecords(store, search.sections, signal, metadataOptions),
    paletteRoot = await storeLogicalRangeEntries(
      store,
      logicalTextChunks(plan.paletteHtml),
      signal,
      metadataOptions,
    ),
    collisionRoot = await storeLogicalRecords(
      store,
      new ArticleCollisionIndex().update(plan.root, {
        unitArticleFactLeavesRead: 0,
        unitArticleFactNodesVisited: 0,
      }),
      signal,
      metadataOptions,
    );
  const header = {
    version: 2,
    kind: "article-delivery-directory",
    identity: digest(canonical(identity)),
    units: units.body,
    owners: owners.body,
    count: plan.root.count,
    sectionsRoot,
    paletteRoot,
    collisionRoot,
    ...(hashCounts ? { hashCounts } : {}),
  };
  const bytes = canonical(header),
    body = await store.put(bytes);
  signal?.throwIfAborted();
  work.articleDeliveryBytesWritten += Buffer.byteLength(bytes);
  return { version: 1, kind: header.kind, body, identity: header.identity };
}

/** A wire directory authenticates its roots and each requested child path.
 * Decoding never restores native compiler certificates or resource authority. */
export async function openArticleDeliveryPlan(
  store,
  reference,
  identity,
  { signal, maxBytes = 2 * 2 ** 20, work = articleDeliveryStoreWork() } = {},
) {
  if (
    reference?.version !== 1 ||
    reference.kind !== "article-delivery-directory" ||
    !hash.test(reference.body) ||
    reference.identity !== digest(canonical(identity)) ||
    !natural(maxBytes)
  )
    throw invalid();
  const nodes = new Map();
  let charge = 0;
  const read = async (body, kind, signal) => {
    signal?.throwIfAborted();
    const cached = nodes.get(body);
    if (cached) {
      if (cached.value.kind !== kind) throw invalid();
      nodes.delete(body);
      nodes.set(body, cached);
      return cached.value;
    }
    if (!hash.test(body)) throw invalid();
    const bytes = await store.get(body);
    signal?.throwIfAborted();
    work.articleDeliveryNodesRead++;
    work.articleDeliveryBytesRead += bytes?.length ?? 0;
    if (!bytes) throw invalid();
    let value;
    try {
      value = parseImmutableJson(bytes);
    } catch {
      throw invalid();
    }
    validateNode(value, kind, reference.identity);
    const bytesCharge = bytes.length * 4;
    if (bytesCharge <= maxBytes) {
      while (nodes.size && (nodes.size >= 1024 || charge + bytesCharge > maxBytes)) {
        const key = nodes.keys().next().value;
        charge -= nodes.get(key).charge;
        nodes.delete(key);
      }
      nodes.set(body, { value, charge: bytesCharge });
      charge += bytesCharge;
    }
    return value;
  };
  const children = async (node, kind, signal) => {
    const left = await read(node.left, kind, signal),
      right = await read(node.right, kind, signal);
    if (node.count !== left.count + right.count) throw invalid();
    if (kind === "units") {
      if (node.htmlUnits !== left.htmlUnits + right.htmlUnits || node.shards !== left.shards + right.shards)
        throw invalid();
    } else if (
      node.indexRows !== left.indexRows + right.indexRows ||
      node.first !== (left.first ?? right.first) ||
      node.last !== (right.last ?? left.last) ||
      (left.last !== null && right.first !== null && left.last >= right.first)
    )
      throw invalid();
    return [left, right];
  };
  const ownerBase = async (node, signal) => {
    const base = await read(node.base, "owners", signal);
    if (
      node.count !== base.count ||
      node.indexRows !== base.indexRows ||
      node.first !== (base.first === null ? null : base.first + node.shift) ||
      node.last !== (base.last === null ? null : base.last + node.shift)
    )
      throw invalid();
    return base;
  };
  const header = await read(reference.body, "article-delivery-directory", signal);
  const units = await read(header.units, "units", signal),
    owners = await read(header.owners, "owners", signal);
  if (units.count !== header.count || owners.last >= header.count) throw invalid();
  if (header.hashCounts) {
    if (header.hashCounts.rows !== owners.indexRows) throw invalid();
    await readArticleSearchHashCounts(store, header.hashCounts, [], { signal });
  }
  const metadataStore = {
    get: async (body) => {
      const bytes = await store.get(body);
      work.articleDeliveryMetadataPagesRead = (work.articleDeliveryMetadataPagesRead ?? 0) + 1;
      work.articleDeliveryMetadataBytesRead =
        (work.articleDeliveryMetadataBytesRead ?? 0) + (bytes?.length ?? 0);
      work.articleDeliveryBytesRead += bytes?.length ?? 0;
      return bytes;
    },
  };
  const metadataRows = async function* (root, options) {
    try {
      for await (const row of logicalRecordRows(metadataStore, root, options)) yield immutable(row);
    } catch (error) {
      if (
        ["LOGICAL_RANGE_UNAVAILABLE", "LOGICAL_RECORD_UNAVAILABLE"].includes(error.code) ||
        error instanceof SyntaxError
      )
        throw invalid();
      throw error;
    }
  };
  const sectionCount = header.version === 2 ? header.sectionsRoot.count : header.sections.length;
  const sectionRows = async function* ({ from = 0, to = sectionCount, signal } = {}) {
    if (!natural(from) || !natural(to) || to < from || to > sectionCount) throw invalid();
    if (header.version === 2) yield* metadataRows(header.sectionsRoot, { from, to, signal });
    else
      for (let index = from; index < to; index++) {
        signal?.throwIfAborted();
        yield header.sections[index];
      }
  };
  const sectionAt = async (ordinal, { signal } = {}) => {
    if (!natural(ordinal) || ordinal >= sectionCount) return null;
    for await (const row of sectionRows({ from: ordinal, to: ordinal + 1, signal })) return row;
    throw invalid();
  };
  const readSections = async (options) => {
    const rows = [];
    for await (const row of sectionRows(options)) rows.push(row);
    return Object.freeze(rows);
  };
  const paletteChunks = async function* ({ signal } = {}) {
    if (header.version === 1) {
      signal?.throwIfAborted();
      yield header.paletteHtml;
      return;
    }
    try {
      for await (const { value } of logicalRangeRows(
        header.paletteRoot,
        (ref) => readStoredLogicalRange(metadataStore, ref, signal),
        { signal },
      )) {
        if (typeof value !== "string") throw invalid();
        yield value;
      }
    } catch (error) {
      if (error.code === "LOGICAL_RANGE_UNAVAILABLE") throw invalid();
      throw error;
    }
  };
  const readPaletteHtml = async (options) => {
    let text = "";
    for await (const chunk of paletteChunks(options)) text += chunk;
    return text;
  };
  const collisionRows = async function* ({ signal } = {}) {
    if (header.version === 2) {
      for await (const id of metadataRows(header.collisionRoot, { signal })) {
        if (typeof id !== "string") throw invalid();
        yield id;
      }
    } else
      for (const id of header.collisionIds ?? []) {
        signal?.throwIfAborted();
        yield id;
      }
  };
  const readCollisionIds = async (options) => {
    // Older directories could omit reservations. Absence is not an empty set
    // and still cannot certify a closed replacement against authored IDs.
    if (header.version === 1 && header.collisionIds === undefined) return undefined;
    const rows = [];
    for await (const id of collisionRows(options)) rows.push(id);
    return Object.freeze(header.version === 2 ? rows.sort() : rows);
  };
  const at = async (ordinal, { signal, allowLiteral = false } = {}) => {
    validateUnitSelection([ordinal], header.count);
    let unit = units,
      index = ordinal,
      htmlOffset = 0,
      firstShard = 0;
    for (let depth = 0; unit.left; depth++) {
      if (depth > 64) throw invalid();
      const [left, right] = await children(unit, "units", signal);
      if (index < left.count) unit = left;
      else {
        index -= left.count;
        htmlOffset += left.htmlUnits;
        firstShard += left.shards;
        unit = right;
      }
    }
    if (unit.rows) {
      for (let at = 0; at < index; at++) {
        htmlOffset += unit.rows[at].htmlUnits;
        firstShard += unit.rows[at].shards;
      }
      unit = unit.rows[index];
    }
    if (unit.literal) {
      if (!allowLiteral) throw boundary();
      return { ordinal, ...unit, edits: [], search: [], htmlOffset, firstShard };
    }
    let owner = owners,
      ownerOrdinal = ordinal,
      searchOffset = 0;
    for (let depth = 0; owner.left || owner.base; depth++) {
      if (depth > 64) throw invalid();
      if (owner.base) {
        ownerOrdinal -= owner.shift;
        owner = await ownerBase(owner, signal);
        continue;
      }
      const [left, right] = await children(owner, "owners", signal);
      if (left.first !== null && ownerOrdinal >= left.first && ownerOrdinal <= left.last) owner = left;
      else {
        searchOffset += left.indexRows;
        owner = right;
      }
    }
    if (owner.rows) {
      const selected = owner.rows.findIndex((row) => row.ordinal === ownerOrdinal);
      if (selected < 0) throw invalid();
      for (let i = 0; i < selected; i++) searchOffset += owner.rows[i].indexRows;
      owner = owner.rows[selected];
    }
    if (!owner || owner.ordinal !== ownerOrdinal) throw invalid();
    signal?.throwIfAborted();
    return {
      ordinal,
      ...unit,
      edits: owner.edits,
      search: owner.search,
      ...(owner.searchContext === undefined ? {} : { searchContext: owner.searchContext }),
      ...(owner.searchScope === undefined ? {} : { searchScope: owner.searchScope }),
      searchOffset,
      htmlOffset,
      firstShard,
    };
  };
  // Rewrites only authenticated selected paths. Unchanged children retain their
  // opaque addresses; no native preparation/projection certificate is minted.
  const write = async (value, kind, signal) => {
    signal?.throwIfAborted();
    validateNode(value, kind, value.identity);
    const bytes = canonical(value),
      body = await store.put(bytes);
    signal?.throwIfAborted();
    work.articleDeliveryNodesWritten++;
    work.articleDeliveryBytesWritten += Buffer.byteLength(bytes);
    if (value.rows) {
      work.articleDeliveryPackedNodesWritten++;
      work.articleDeliveryRowsWritten += value.rows.length;
    } else if (!value.left && !value.base) work.articleDeliveryRowsWritten++;
    return { body, value };
  };
  const rewrite = async (body, node, kind, ordinal, value, signal, depth = 0) => {
    if (depth > 64) throw invalid();
    if (node.base) {
      const base = await ownerBase(node, signal),
        local = {
          ...value,
          ordinal: value.ordinal - node.shift,
          first: value.first - node.shift,
          last: value.last - node.shift,
        };
      const next = await rewrite(node.base, base, kind, ordinal - node.shift, local, signal, depth + 1);
      return write({ ...node, base: next.body }, kind, signal);
    }
    if (node.rows) {
      const rows = [...node.rows],
        index = kind === "units" ? ordinal : rows.findIndex((row) => row.ordinal === ordinal);
      if (index < 0 || index >= rows.length) throw invalid();
      rows[index] = value;
      const updated = {
        ...node,
        rows,
        ...(kind === "units"
          ? {
              htmlUnits: rows.reduce((sum, row) => sum + row.htmlUnits, 0),
              shards: rows.reduce((sum, row) => sum + row.shards, 0),
            }
          : { indexRows: rows.reduce((sum, row) => sum + row.indexRows, 0) }),
      };
      return write(updated, kind, signal);
    }
    if (!node.left) return write(value, kind, signal);
    const [left, right] = await children(node, kind, signal);
    const leftSide =
      kind === "units"
        ? ordinal < left.count
        : left.first !== null && ordinal >= left.first && ordinal <= left.last;
    const selected = leftSide ? left : right;
    if (kind === "owners" && (selected.first === null || ordinal < selected.first || ordinal > selected.last))
      throw invalid();
    const next = await rewrite(
      leftSide ? node.left : node.right,
      selected,
      kind,
      kind === "units" && !leftSide ? ordinal - left.count : ordinal,
      value,
      signal,
      depth + 1,
    );
    const a = leftSide ? next.value : left,
      b = leftSide ? right : next.value;
    const updated = {
      ...node,
      left: leftSide ? next.body : node.left,
      right: leftSide ? node.right : next.body,
      ...(kind === "units"
        ? { htmlUnits: a.htmlUnits + b.htmlUnits, shards: a.shards + b.shards }
        : { indexRows: a.indexRows + b.indexRows, first: a.first ?? b.first, last: b.last ?? a.last }),
    };
    if (
      !Number.isSafeInteger(updated.htmlUnits ?? updated.indexRows) ||
      !Number.isSafeInteger(updated.shards ?? 0)
    )
      throw invalid();
    if (next.body === (leftSide ? node.left : node.right)) return { body, value: node };
    return write(updated, kind, signal);
  };
  const replace = async (ordinal, replacement, nextIdentity, { signal } = {}) => {
    const nextIdentityHash = digest(canonical(nextIdentity));
    // Capture this small wire replacement before the first asynchronous read.
    // Later caller mutations cannot alter an already admitted path rewrite.
    try {
      replacement = immutable(JSON.parse(canonical(replacement)));
    } catch {
      throw invalid();
    }
    const before = await at(ordinal, { signal });
    if (
      !replacement ||
      !Array.isArray(replacement.search) ||
      replacement.search.length !== 1 ||
      before.search.length !== 1 ||
      !Array.isArray(replacement.edits) ||
      canonical(replacement.edits) !== canonical(before.edits) ||
      replacement.search[0].o !== before.search[0].o ||
      replacement.occurrence !== before.occurrence ||
      replacement.shards !== before.shards ||
      replacement.searchScope !== before.searchScope
    )
      throw boundary();
    const scoped = scopedParagraphSearchIdentity(before);
    let nextCounts = header.hashCounts;
    if (scoped) {
      const { txt: _beforeText, ...beforeFacts } = before.search[0],
        { txt: _afterText, ...afterFacts } = replacement.search[0];
      if (
        scopedParagraphSearchIdentity(replacement) !== scoped ||
        canonical(beforeFacts) !== canonical(afterFacts)
      )
        throw boundary();
    } else {
      if (!header.hashCounts) throw boundary();
      nextCounts = await replaceUniqueArticleSearchHash(
        store,
        header.hashCounts,
        uniqueArticleSearchRowHash(before.search[0]),
        uniqueArticleSearchRowHash(replacement.search[0]),
        { signal },
      );
    }
    const unit = {
      version: 1,
      kind: "units",
      count: 1,
      htmlUnits: replacement.htmlUnits,
      shards: replacement.shards,
      reference: contentReference(replacement.reference ?? {}),
      ...(replacement.occurrence === undefined ? {} : { occurrence: replacement.occurrence }),
      ...(replacement.block
        ? { block: { ...replacement.block, sourcePosition: null }, palette: replacement.palette }
        : {}),
    };
    const owner = {
      version: 1,
      kind: "owners",
      count: 1,
      indexRows: 1,
      first: ordinal,
      last: ordinal,
      ordinal,
      edits: replacement.edits,
      search: replacement.search,
      ...(before.searchContext === undefined ? {} : { searchContext: before.searchContext }),
      ...(replacement.searchScope === undefined ? {} : { searchScope: replacement.searchScope }),
    };
    validateNode(unit, "units");
    validateNode(owner, "owners");
    // Sequential writes avoid leaving an independent rejected subtree running.
    // CAS writes completed before any header/locator can become visible.
    const nextUnits = await rewrite(header.units, units, "units", ordinal, unit, signal);
    const nextOwners = await rewrite(header.owners, owners, "owners", ordinal, owner, signal);
    if (nextCounts && nextOwners.value.indexRows !== nextCounts.rows) throw invalid();
    const nextHeader = {
      ...header,
      identity: nextIdentityHash,
      units: nextUnits.body,
      owners: nextOwners.body,
      ...(nextCounts ? { hashCounts: nextCounts } : {}),
    };
    const result = await write(nextHeader, "article-delivery-directory", signal);
    return { version: 1, kind: nextHeader.kind, body: result.body, identity: nextHeader.identity };
  };
  const hashCounts = async (keys, { signal } = {}) => {
    if (!header.hashCounts) throw boundary();
    return readArticleSearchHashCounts(store, header.hashCounts, keys, { signal });
  };
  /** Split only boundary paths. Owners use absolute ordinal ranges rather than
   * their sparse group rank; an unchanged suffix is shifted once at its root. */
  const splice = async (from, removed, replacements, nextIdentity, { signal } = {}) => {
    if (!natural(from) || !natural(removed) || from + removed > header.count || !Array.isArray(replacements))
      throw invalid();
    replacements = immutable(JSON.parse(canonical(replacements)));
    const delta = replacements.length - removed;
    if (!Number.isSafeInteger(delta) || header.count + delta < 1) throw invalid();
    const handle = (body, value) => ({ body, value });
    const branch = async (a, b, kind) => {
      if (!a) return b;
      if (!b) return a;
      const left = a.value,
        right = b.value;
      return write(
        {
          version: 1,
          kind,
          count: left.count + right.count,
          left: a.body,
          right: b.body,
          ...(kind === "units"
            ? { htmlUnits: left.htmlUnits + right.htmlUnits, shards: left.shards + right.shards }
            : {
                indexRows: left.indexRows + right.indexRows,
                first: left.first ?? right.first,
                last: right.last ?? left.last,
              }),
        },
        kind,
        signal,
      );
    };
    const shifted = async (root, shift) => {
      if (!root || !shift || root.value.first === null) return root;
      let base = root,
        total = shift;
      while (base.value.base) {
        total += base.value.shift;
        base = handle(base.value.base, await ownerBase(base.value, signal));
      }
      if (!total) return base;
      return write(
        {
          version: 1,
          kind: "owners",
          base: base.body,
          shift: total,
          count: base.value.count,
          indexRows: base.value.indexRows,
          first: base.value.first + total,
          last: base.value.last + total,
        },
        "owners",
        signal,
      );
    };
    const halves = async (root, kind) => {
      if (root.value.base) {
        const node = root.value,
          base = handle(node.base, await ownerBase(node, signal));
        const [a, b] = await halves(base, kind);
        return [await shifted(a, node.shift), await shifted(b, node.shift)];
      }
      if (root.value.left) {
        const [a, b] = await children(root.value, kind, signal);
        return [handle(root.value.left, a), handle(root.value.right, b)];
      }
      const rows = root.value.rows;
      if (!rows || rows.length < 2) throw invalid();
      const mid = rows.length >>> 1;
      return [await packed(rows.slice(0, mid), kind), await packed(rows.slice(mid), kind)];
    };
    const join = async (a, b, kind, depth = 0) => {
      if (!a) return b;
      if (!b) return a;
      if (depth > 64) throw invalid();
      if (a.value.count > 4 * b.value.count && a.value.count > 1) {
        const [x, y] = await halves(a, kind);
        return branch(x, await join(y, b, kind, depth + 1), kind);
      }
      if (b.value.count > 4 * a.value.count && b.value.count > 1) {
        const [x, y] = await halves(b, kind);
        return branch(await join(a, x, kind, depth + 1), y, kind);
      }
      return branch(a, b, kind);
    };
    const packed = async (rows, kind) => {
      if (!rows.length) return null;
      if (rows.length === 1) return write(rows[0], kind, signal);
      const summary =
        kind === "units"
          ? {
              htmlUnits: rows.reduce((n, row) => n + row.htmlUnits, 0),
              shards: rows.reduce((n, row) => n + row.shards, 0),
            }
          : {
              indexRows: rows.reduce((n, row) => n + row.indexRows, 0),
              first: rows.find((row) => row.first !== null)?.first ?? null,
              last: rows.findLast((row) => row.last !== null)?.last ?? null,
            };
      const value = { version: 1, kind, count: rows.length, rows, ...summary };
      if (Buffer.byteLength(canonical(value)) > 128 * 1024) {
        const mid = rows.length >>> 1;
        return branch(await packed(rows.slice(0, mid), kind), await packed(rows.slice(mid), kind), kind);
      }
      return write(value, kind, signal);
    };
    const split = async (root, cut, kind, depth = 0) => {
      if (!root) return [null, null];
      if (depth > 64) throw invalid();
      const node = root.value;
      if (kind === "units") {
        if (cut === 0) return [null, root];
        if (cut === node.count) return [root, null];
      } else {
        if (node.last === null || node.last < cut) return [root, null];
        if (node.first >= cut) return [null, root];
      }
      if (node.base) {
        const base = handle(node.base, await ownerBase(node, signal));
        const [a, b] = await split(base, cut - node.shift, kind, depth + 1);
        return [await shifted(a, node.shift), await shifted(b, node.shift)];
      }
      if (!node.left) {
        const rows = node.rows ?? [node],
          index = kind === "units" ? cut : rows.findIndex((row) => row.first !== null && row.first >= cut);
        if (index < 0) throw invalid();
        return [await packed(rows.slice(0, index), kind), await packed(rows.slice(index), kind)];
      }
      const [left, right] = await children(node, kind, signal),
        a = handle(node.left, left),
        b = handle(node.right, right);
      if (kind === "units" ? cut <= left.count : left.last !== null && cut <= left.last) {
        const [x, y] = await split(a, cut, kind, depth + 1);
        return [x, await join(y, b, kind)];
      }
      const [x, y] = await split(b, kind === "units" ? cut - left.count : cut, kind, depth + 1);
      return [await join(a, x, kind), y];
    };
    const unitRows = [],
      ownerRows = [];
    for (const [index, row] of replacements.entries()) {
      const ordinal = from + index;
      const unit = {
        version: 1,
        kind: "units",
        count: 1,
        htmlUnits: row.htmlUnits,
        shards: row.shards,
        ...(row.literal
          ? { literal: true }
          : {
              reference: contentReference(row.reference ?? {}),
              occurrence: row.occurrence,
              block: { ...row.block, sourcePosition: null },
              palette: row.palette,
            }),
      };
      validateNode(unit, "units");
      unitRows.push(unit);
      if (!row.literal) {
        const owner = {
          version: 1,
          kind: "owners",
          count: 1,
          indexRows: row.search.length,
          first: ordinal,
          last: ordinal,
          ordinal,
          edits: row.edits,
          search: row.search,
          ...(row.searchContext === undefined ? {} : { searchContext: row.searchContext }),
          searchScope: row.searchScope,
        };
        // Insertions use the normal native occurrence/owner namespace. Dense
        // legacy numbering cannot be inherited through an arbitrary insertion.
        if (!scopedParagraphSearchIdentity({ ...row, ordinal })) throw boundary();
        validateNode(owner, "owners");
        ownerRows.push(owner);
      }
    }
    const build = async (rows, kind) => {
      if (rows.length <= 32) return packed(rows, kind);
      const mid = rows.length >>> 1;
      return branch(await build(rows.slice(0, mid), kind), await build(rows.slice(mid), kind), kind);
    };
    const [unitLeft, unitTail] = await split(handle(header.units, units), from, "units");
    const [, unitRight] = await split(unitTail, removed, "units");
    const [ownerLeft, ownerTail] = await split(handle(header.owners, owners), from, "owners");
    const [, ownerRight] = await split(ownerTail, from + removed, "owners");
    const nextUnits = await join(
      await join(unitLeft, await build(unitRows, "units"), "units"),
      unitRight,
      "units",
    );
    const nextOwners = await join(
      await join(ownerLeft, await build(ownerRows, "owners"), "owners"),
      await shifted(ownerRight, delta),
      "owners",
    );
    if (
      !nextUnits ||
      !nextOwners ||
      nextUnits.value.count !== header.count + delta ||
      nextOwners.value.last >= header.count + delta
    )
      throw invalid();
    // A scoped insertion no longer has a complete legacy FNV count tree.
    // Future legacy edits take their ordinary full producer path.
    const { hashCounts: _counts, ...facts } = header;
    const nextHeader = {
      ...facts,
      identity: digest(canonical(nextIdentity)),
      count: header.count + delta,
      units: nextUnits.body,
      owners: nextOwners.body,
    };
    const result = await write(nextHeader, "article-delivery-directory", signal);
    return { version: 1, kind: nextHeader.kind, body: result.body, identity: nextHeader.identity };
  };
  const authenticate = async ({ signal, onUnit } = {}) => {
    const walk = async (node, kind, depth = 0) => {
      signal?.throwIfAborted();
      if (depth > 64) throw invalid();
      if (node.base) await walk(await ownerBase(node, signal), kind, depth + 1);
      else if (node.left) {
        const [left, right] = await children(node, kind, signal);
        await walk(left, kind, depth + 1);
        await walk(right, kind, depth + 1);
      } else if (kind === "units")
        for (const row of node.rows ?? [node]) if (!row.literal) await onUnit?.(row);
    };
    await walk(units, "units");
    await walk(owners, "owners");
    if (header.version === 2) {
      for await (const _ of sectionRows({ signal })) signal?.throwIfAborted();
      for await (const _ of paletteChunks({ signal })) signal?.throwIfAborted();
      for await (const _ of collisionRows({ signal })) signal?.throwIfAborted();
    }
    if (header.hashCounts) await authenticateArticleSearchHashCounts(store, header.hashCounts, { signal });
  };
  return Object.freeze({
    count: header.count,
    indexRows: owners.indexRows,
    sectionCount,
    sectionRows,
    sectionAt,
    readSections,
    readPaletteHtml,
    collisionRows,
    readCollisionIds,
    shards: units.shards,
    work,
    at,
    hashCounts,
    replace,
    splice,
    authenticate,
  });
}

/** Export through the existing placement and resource-verification boundary.
 * Missing derived data uses the selected semantic block's ordinary producer. */
export async function selectStoredUnitDeliveries(
  store,
  directory,
  selection,
  { signal, unitReader, analysisKey } = {},
) {
  const ordinals = validateUnitSelection(selection, directory.count),
    selectedUnits = [],
    payloads = new Map();
  for (const ordinal of ordinals) {
    const row = await directory.at(ordinal, { signal });
    if (analysisKey && row.reference.analysisKey !== analysisKey) throw invalid();
    const unit = row.block
      ? await readSemanticPageUnit(row.block, row.reference, {
          store,
          cacheRoot: store.root,
          unitReader,
          deliveryReader: unitReader.deliveryReader,
          purpose: "page",
          inline: true,
          signal,
          analysisKey,
          palette: row.palette.map((rule) => [rule, codeTokenClass(rule)]),
        })
      : await unitReader.deliveryReader.read(row.reference, { signal, purpose: "page" });
    if (
      !unit ||
      unit.reference.digest !== row.reference.digest ||
      unit.htmlUnits !== row.htmlUnits ||
      unit.delivery.parts.filter((part) => part.kind === "shard").length !== row.shards ||
      !unitOwnerBindingsAvailable(unit.delivery, row.edits)
    )
      throw invalid();
    const resources = [];
    const placed = placeUnitDelivery(unit.delivery, {
      edits: row.edits,
      firstShard: row.firstShard,
      emitReference: (body, bytes, kind) => {
        const file = kind + "/" + body + ".bin";
        resources.push({ file, body, bytes });
        return file;
      },
    });
    for (const resource of resources) {
      const ticket = unit.resource(resource.body);
      if (!(await unitDeliveryResource(ticket))) throw invalid();
      payloads.set(resource.file, ticket);
    }
    selectedUnits.push({
      ordinal,
      occurrence: row.occurrence,
      htmlOffset: row.htmlOffset,
      firstShard: row.firstShard,
      html: placed.html,
      shards: placed.shards,
      search: row.search,
      resources,
      reference: row.reference,
    });
  }
  return {
    version: 1,
    scope: "selected-units",
    totalUnits: directory.count,
    selectedUnits,
    sections: await directory.readSections({ signal }),
    paletteHtml: await directory.readPaletteHtml({ signal }),
    payloads,
    work: {
      ...directory.work,
      unitDeliverySelected: selectedUnits.length,
      unitDeliveryPlaced: selectedUnits.length,
      unitDeliveryBodyReads: 0,
    },
  };
}
