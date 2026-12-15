import { canonical } from "../../storage/content-identity.mjs";
import { nativeSearchProjectionPlan } from "./search-projection-plan.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import {
  storeLogicalRangeEntries,
  readStoredLogicalRange,
} from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRefValid, logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import {
  searchRecordTree,
  persistSearchRecordTree,
  readSearchRecordTree,
  newSearchTreeWork,
} from "../index/search-record-tree.mjs";

export const SECTION_TABLE = 1;
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const unavailableProjection = (relative, cause) =>
  Object.assign(Error(`missing/corrupt search projection: ${relative}`, { cause }), {
    code: "SEARCH_PROJECTION_UNAVAILABLE",
  });
function checkComposedProjection(header) {
  if (
    header?.format !== 3 ||
    typeof header.relative !== "string" ||
    typeof header.t !== "string" ||
    !(typeof header.n === "string" || header.n === null) ||
    typeof header.includeInSite !== "boolean" ||
    typeof header.metadataOk !== "boolean" ||
    !natural(header.count) ||
    !logicalRangeRefValid(header.parts) ||
    Boolean(header.parts.count) !== Boolean(header.count)
  )
    throw Error("invalid composed search projection");
  return header;
}
function checkProjectionPart(part) {
  const projection = part?.projection;
  if (
    ![2, 3].includes(projection?.storage) ||
    !/^[a-f0-9]{64}$/u.test(projection?.body) ||
    typeof projection.relative !== "string" ||
    !natural(part.count) ||
    projection.blockCount !== part.count
  )
    throw Error("invalid composed search projection part");
  return part;
}

/** Contribution/source assembly stores only closed local projection references.
 * Text and each local section dictionary remain in their original products. */
export async function storeComposedSearchProjection({
  store,
  parts,
  relative,
  n,
  t,
  includeInSite,
  metadataOk,
  signal,
}) {
  let count = 0;
  const sources = new Set(),
    entries = async function* () {
      for await (const candidate of parts) {
        signal?.throwIfAborted();
        const part = checkProjectionPart(candidate);
        if (!part.count) continue;
        count += part.count;
        for (const source of part.projection.sources ?? []) sources.add(source);
        // HTML freshness is attached by the eventual page consumer. A CSS or
        // runtime publication cannot change this local text composition.
        const { version: _version, ...projection } = part.projection;
        yield { projection, count: part.count };
      }
    },
    directory = await storeLogicalRangeEntries(store, entries(), signal),
    header = checkComposedProjection({
      format: 3,
      relative,
      n,
      t,
      includeInSite,
      metadataOk,
      count,
      parts: directory,
    }),
    body = await store.put(canonical(header));
  signal?.throwIfAborted();
  return {
    relative,
    body,
    storage: 3,
    title: count ? t : null,
    sources: [...sources].sort(),
    indexed: Boolean(count),
    blockCount: count,
  };
}

/** Typed ownership readers do not materialize searchable rows during restore. */
export async function readStoredSearchProjectionHeader(store, reference, { signal } = {}) {
  signal?.throwIfAborted();
  const bytes = await store.get(reference.body);
  signal?.throwIfAborted();
  if (!bytes) throw unavailableProjection(reference.relative);
  const header = JSON.parse(bytes);
  if (header.format === 3 || reference.storage === 3) {
    checkComposedProjection(header);
    if (reference.storage !== 3 || header.count !== reference.blockCount)
      throw Error("composed search projection reference differs");
  }
  return header;
}

export async function* readStoredSearchProjectionParts(store, header, { signal } = {}) {
  checkComposedProjection(header);
  let count = 0;
  try {
    for await (const row of logicalRangeRows(
      header.parts,
      (ref) => readStoredLogicalRange(store, ref, signal),
      { signal },
    )) {
      const part = checkProjectionPart(row.value);
      if (!part.count || row.extent !== 1) throw Error("invalid composed search projection part range");
      count += part.count;
      yield part;
    }
  } catch (cause) {
    if (cause.code !== "LOGICAL_RANGE_UNAVAILABLE") throw cause;
    throw unavailableProjection(header.relative, cause);
  }
  if (count !== header.count) throw Error("composed search projection record count differs");
}
const PROJECTION_KEYS = [
  "blocks",
  "crumb",
  "d",
  "folded",
  "format",
  "id",
  "includeInSite",
  "kind",
  "metadataOk",
  "n",
  "relative",
  "role",
  "s",
  "sections",
  "slug",
  "source",
  "t",
  "title",
  "txt",
];
const rootKeys = new Set([
  "blocks",
  "format",
  "includeInSite",
  "metadataOk",
  "n",
  "relative",
  "sections",
  "t",
]);
const sectionKeys = new Set(["crumb", "d", "slug", "title"]);
const blockKeys = new Set(["folded", "id", "kind", "role", "s", "source", "txt"]);

/** For the closed page-projection schema, one sorted property list produces
 * exactly canonical()'s bytes without sorting/allocating every block object.
 * Unknown fields or nested values retain the general serializer. */
export function canonicalSearchProjection(body) {
  if (
    body.format !== SECTION_TABLE ||
    Object.keys(body).some((key) => !rootKeys.has(key)) ||
    typeof body.relative !== "string" ||
    typeof body.t !== "string" ||
    !(typeof body.n === "string" || body.n === null) ||
    typeof body.includeInSite !== "boolean" ||
    typeof body.metadataOk !== "boolean" ||
    body.sections.some((section) => Object.keys(section).some((key) => !sectionKeys.has(key))) ||
    body.blocks.some(
      (block) =>
        Object.keys(block).some((key) => !blockKeys.has(key)) ||
        typeof block.id !== "string" ||
        typeof block.txt !== "string" ||
        typeof block.folded !== "boolean" ||
        !(block.kind === undefined || typeof block.kind === "string") ||
        !(block.role === undefined || typeof block.role === "string") ||
        !(block.source === undefined || block.source === null || typeof block.source === "string"),
    )
  )
    return canonical(body);
  return JSON.stringify(body, PROJECTION_KEYS);
}

/** Persist a per-document section dictionary instead of serializing the same
 * heading ancestry once for every searchable block. Legacy/sparse projections
 * stay readable and are only packed when their section shape is unambiguous. */
export function packSearchProjection(body) {
  if (body.format === SECTION_TABLE) {
    if (!validSectionTable(body)) throw Error("invalid search projection section table");
    return body;
  }
  if (Object.hasOwn(body, "format")) throw Error("incompatible search projection format");
  if (
    !body.blocks.length ||
    Object.hasOwn(body, "sections") ||
    body.blocks.some(
      (block) =>
        !block ||
        typeof block.slug !== "string" ||
        (block.title !== undefined && typeof block.title !== "string") ||
        !Number.isSafeInteger(block.d) ||
        !(
          typeof block.crumb === "string" ||
          (Array.isArray(block.crumb) && block.crumb.every((item) => typeof item === "string"))
        ) ||
        Object.hasOwn(block, "s"),
    )
  )
    return body;
  const sections = [],
    bySection = new Map();
  const blocks = body.blocks.map(({ slug, d, crumb, title, ...block }) => {
    const key = JSON.stringify([slug, d, crumb, title]);
    let s = bySection.get(key);
    if (s === undefined) {
      s = sections.length;
      bySection.set(key, s);
      sections.push({ slug, d, crumb, ...(title !== undefined ? { title } : {}) });
    }
    return { ...block, s };
  });
  return { ...body, format: SECTION_TABLE, sections, blocks };
}

function validSectionTable(body) {
  if (!(
    body.format === SECTION_TABLE &&
    Array.isArray(body.blocks) &&
    Array.isArray(body.sections) &&
    body.sections.every(
      (section) =>
        section &&
        typeof section.slug === "string" &&
        Number.isSafeInteger(section.d) &&
        (section.title === undefined || typeof section.title === "string") &&
        (typeof section.crumb === "string" ||
          (Array.isArray(section.crumb) && section.crumb.every((item) => typeof item === "string"))),
    ) &&
    body.blocks.every(
      (block) =>
        block &&
        Number.isSafeInteger(block.s) &&
        block.s >= 0 &&
        block.s < body.sections.length &&
        !["slug", "d", "crumb", "title"].some((name) => Object.hasOwn(block, name)),
    )
  ))
    return false;
  const keys = new Set();
  for (const section of body.sections) {
    const key = JSON.stringify([section.slug, section.d, section.crumb, section.title]);
    if (keys.has(key)) return false;
    keys.add(key);
  }
  const visited = new Uint8Array(body.sections.length);
  let next = 0;
  for (const block of body.blocks)
    if (!visited[block.s]) {
      if (block.s !== next++) return false;
      visited[block.s] = 1;
    }
  return next === body.sections.length;
}

export function expandSearchProjection(body) {
  if (body.format !== SECTION_TABLE) return body;
  if (!validSectionTable(body)) throw Error("invalid search projection section table");
  const { format: _format, sections, ...rest } = body;
  return {
    ...rest,
    blocks: body.blocks.map(({ s, ...block }) => ({ ...block, ...sections[s] })),
  };
}

/** Freshness is a small independent projection, not part of searchable text. */
export async function saveSearchProjection(
  store,
  page,
  relative = page.relative,
  { encoding, force = false, onWork, signal } = {},
) {
  signal?.throwIfAborted();
  const native = nativeSearchProjectionPlan(page);
  if ((native && page.format === SECTION_TABLE) || encoding === "tree") {
    const packed = native ? page : packSearchProjection(page);
    if (
      packed.format !== SECTION_TABLE ||
      typeof relative !== "string" ||
      typeof packed.relative !== "string" ||
      typeof packed.t !== "string" ||
      !(typeof packed.n === "string" || packed.n === null) ||
      typeof packed.includeInSite !== "boolean" ||
      typeof packed.metadataOk !== "boolean" ||
      Object.keys(packed).some((key) => key !== "version" && !rootKeys.has(key))
    )
      throw Error("tree search recovery requires a closed section-table projection");
    const work = newSearchTreeWork(),
      root = searchRecordTree(packed, work),
      version = page.version;
    const header = {
      format: 2,
      relative: packed.relative,
      n: packed.n,
      t: packed.t,
      includeInSite: packed.includeInSite,
      metadataOk: packed.metadataOk,
      sections: native ? packed.sections : immutable(JSON.parse(canonical(packed.sections))),
      count: root?.count ?? 0,
      root: await persistSearchRecordTree(store, root, work, { force, signal }),
    };
    const bytes = canonical(header),
      body = await store.put(bytes);
    signal?.throwIfAborted();
    work.searchTreeEncodedBytes += Buffer.byteLength(bytes);
    onWork?.(work);
    return {
      relative,
      version,
      body,
      storage: 2,
      title: root?.count ? (header.t ?? relative) : null,
      sources: root?.sources ?? [],
      indexed: Boolean(root?.count),
      blockCount: root?.count ?? 0,
    };
  }
  const { version, ...body } = page;
  if (typeof relative !== "string" || !Array.isArray(body.blocks)) throw Error("invalid search projection");
  const packed = packSearchProjection(body);
  const sources = [
    ...new Set(
      body.blocks.map((block) => block.source).filter((source) => typeof source === "string" && source),
    ),
  ].sort();
  return {
    relative,
    version,
    body: await store.put(canonicalSearchProjection(packed)),
    title: body.blocks.length ? (body.t ?? relative) : null,
    sources,
    indexed: body.blocks.length > 0,
    blockCount: body.blocks.length,
  };
}

export async function readStoredSearchProjection(store, reference, recover, { signal } = {}) {
  let tree = reference.storage === 2,
    composed = reference.storage === 3;
  const materialize = async (body) => {
    if (body.format === 2) {
      tree = true;
      const { root, count, ...header } = body;
      const blocks = await readSearchRecordTree(store, root, count, { signal });
      body = { ...header, format: SECTION_TABLE, blocks };
    }
    if (!Array.isArray(body.blocks)) throw Error(`invalid search projection body: ${reference.relative}`);
    if (body.format !== undefined && !validSectionTable(body))
      throw Error(`invalid search projection section table: ${reference.relative}`);
    return body;
  };
  const read = async () => {
    const header = await readStoredSearchProjectionHeader(store, reference, { signal });
    if (header.format !== 3) return materialize(header);
    composed = true;
    const blocks = [],
      rows = async function* (header) {
        for await (const part of readStoredSearchProjectionParts(store, header, { signal })) {
          const child = await readStoredSearchProjectionHeader(store, part.projection, { signal });
          if (child.format === 3) yield* rows(child);
          else {
            const body = expandSearchProjection(await materialize(child));
            if (body.blocks.length !== part.count) throw Error("search projection part count differs");
            yield* body.blocks;
          }
        }
      };
    for await (const block of rows(header)) {
      signal?.throwIfAborted();
      blocks.push(block);
    }
    const { format: _format, count: _count, parts: _parts, ...metadata } = header;
    return { ...metadata, blocks };
  };
  try {
    return await read();
  } catch (error) {
    signal?.throwIfAborted();
    // I/O/permission failures are not corrupt-cache fallbacks.
    // A flat delivered page cannot recreate a composition's local products.
    // Its source producer repairs that closed reference graph; never encode
    // the full page into a different tree and call it the original body.
    if (composed || !recover || error.code !== "SEARCH_PROJECTION_UNAVAILABLE") throw error;
    const page = await recover(reference);
    signal?.throwIfAborted();
    const repaired = await saveSearchProjection(store, page, reference.relative, {
      encoding: tree ? "tree" : undefined,
      force: true,
      signal,
    });
    if (repaired.body !== reference.body)
      throw Error(`search projection recovery mismatch: ${reference.relative}`, { cause: error });
    return read();
  }
}

export async function readSearchProjection(store, reference, recover, options) {
  return expandSearchProjection(await readStoredSearchProjection(store, reference, recover, options));
}
