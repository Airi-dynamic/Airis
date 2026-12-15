import { readPreparedMetadata } from "../units/prepared-unit-metadata.mjs";
import { deserialize } from "node:v8";
import { gzipSync, gunzipSync } from "node:zlib";
import { restoreReadingPresentation } from "../../../render/reader/reading-presentation.mjs";
import { searchFoldDependenciesValid } from "../../../src/shared/search/search-projection.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import { parseImmutableJson } from "./immutable-json.mjs";

export const PREPARED_WEB_UNIT_ENCODING = 6;

// The producers build these record fields in source order. JSON encodes the
// resulting values independently of V8 string widths and object sharing.
export const encodePreparedWebMetadata = (value) => Buffer.from(JSON.stringify(value));
export function decodePreparedWebMetadata(bytes, { frozen = false } = {}) {
  if (bytes[0] === 0x7b) return frozen ? parseImmutableJson(bytes) : JSON.parse(bytes);
  const value = deserialize(bytes);
  return frozen ? immutable(value) : value;
}

// The size bound applies to both record encodings. Legacy bare and compressed
// V8 records keep the same read contract.
const compressedAnalysisMagic = Buffer.from("airi-prepared-web-analysis/gzip-1\0", "ascii");
export function encodePreparedWebAnalysis(bytes) {
  const compressed = gzipSync(bytes, { level: 1 });
  return compressed.length + compressedAnalysisMagic.length < bytes.length
    ? Buffer.concat([compressedAnalysisMagic, compressed])
    : bytes;
}
function decodePreparedWebAnalysis(bytes, logicalBytes) {
  let raw = bytes;
  if (
    bytes.length >= compressedAnalysisMagic.length &&
    compressedAnalysisMagic.every((value, index) => bytes[index] === value)
  ) {
    try {
      raw = gunzipSync(bytes.subarray(compressedAnalysisMagic.length), {
        maxOutputLength: Math.max(1, logicalBytes),
      });
    } catch (error) {
      invalid("encoding", "invalid compressed analysis encoding", error);
    }
  }
  if (raw.length !== logicalBytes) invalid("length", "analysis byte length mismatch");
  return raw;
}

const address = /^[a-f0-9]{64}$/u;
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class PreparedWebUnitError extends Error {
  constructor(stage, message, cause) {
    super(`prepared Web unit ${stage}: ${message}`, cause ? { cause } : undefined);
    this.name = "PreparedWebUnitError";
    this.code = "PREPARED_WEB_UNIT_INVALID";
    this.stage = stage;
  }
}
const invalid = (stage, message, cause) => {
  throw new PreparedWebUnitError(stage, message, cause);
};

/** Validate the existing compact search/shard projection without parsing HTML
 * again or constructing another reading representation. Offsets are local
 * UTF-16 units; callers own relocation into their document occurrence. */
function validateProjection(value, htmlUnits) {
  if (!value || value.version !== 1 || !natural(value.htmlUnits) || value.htmlUnits !== htmlUnits)
    invalid("length", "analysis/html UTF-16 length mismatch");
  if (
    !Array.isArray(value.owners) ||
    !Array.isArray(value.events) ||
    !value.root ||
    !Number.isSafeInteger(value.minShardBudget) ||
    value.minShardBudget <= 0
  )
    invalid("analysis", "missing projection structure or shard budget");
  if (typeof value.closedMarkup !== "boolean") invalid("analysis", "invalid prepared HTML closure proof");
  const counts = value.counts;
  if (
    !counts ||
    ![counts.originalNodes, counts.retainedNodes, counts.pruned].every(natural) ||
    counts.originalNodes < counts.retainedNodes ||
    counts.pruned > counts.originalNodes ||
    counts.retainedNodes < 1
  )
    invalid("analysis", "invalid projection counts");
  const range = (location) => {
    if (
      !location ||
      !natural(location.startOffset) ||
      !natural(location.endOffset) ||
      location.startOffset > location.endOffset ||
      location.endOffset > htmlUnits
    )
      invalid("coordinates", "projection range is outside the prepared HTML");
    for (const tag of [location.startTag, location.endTag].filter(Boolean)) {
      if (
        !natural(tag.startOffset) ||
        !natural(tag.endOffset) ||
        tag.startOffset < location.startOffset ||
        tag.endOffset > location.endOffset ||
        tag.startOffset > tag.endOffset
      )
        invalid("coordinates", "tag range is outside its node");
    }
  };
  const node = (item) => {
    if (
      !item ||
      typeof item.nodeName !== "string" ||
      (item.tagName !== undefined && (typeof item.tagName !== "string" || !Array.isArray(item.attrs))) ||
      (item.attrs !== undefined && !Array.isArray(item.attrs)) ||
      (item.value !== undefined && typeof item.value !== "string") ||
      (item.data !== undefined && typeof item.data !== "string")
    )
      invalid("analysis", "invalid compact node");
    if (item.attrs?.some((attr) => !attr || typeof attr.name !== "string" || typeof attr.value !== "string"))
      invalid("analysis", "invalid node attributes");
    if (item.sourceCodeLocation !== undefined) range(item.sourceCodeLocation);
  };
  node(value.root);
  if (
    value.root.sourceCodeLocation?.startOffset !== 0 ||
    value.root.sourceCodeLocation?.endOffset !== htmlUnits ||
    !value.root.sourceCodeLocation?.endTag
  )
    invalid("coordinates", "root does not cover the closed prepared HTML");
  for (const owner of value.owners) node(owner);
  for (const event of value.events) {
    if (
      !event ||
      typeof event.text !== "string" ||
      (event.visibility != null &&
        (typeof event.visibility !== "string" || !/^(?:visible|hidden|collapse)$/iu.test(event.visibility)))
    )
      invalid("analysis", "invalid search event text or visibility");
    if (event.kind === "heading") {
      if (!/^h[1-6]$/u.test(event.tag) || typeof event.id !== "string")
        invalid("analysis", "invalid heading event");
    } else if (event.kind === "segment") {
      if (
        !natural(event.owner) ||
        event.owner >= value.owners.length ||
        typeof event.folded !== "boolean" ||
        (event.folds !== undefined && !searchFoldDependenciesValid(event.folds)) ||
        !Array.isArray(event.path) ||
        !event.path.every(natural) ||
        !event.metadata ||
        !["prose", "code", "dsl"].includes(event.metadata.kind) ||
        (event.metadata.source !== undefined && typeof event.metadata.source !== "string")
      )
        invalid("analysis", "invalid search owner, locator or metadata");
    } else invalid("analysis", "unknown search event kind");
  }
  return { value, node, counts };
}

/** Page placement and search own only this projection. The full sharding tree
 * belongs to explicit HTML materialization, not to metadata recovery. */
export function validatePreparedWebFacts(value, htmlUnits) {
  validateProjection(value, htmlUnits);
  if (Object.hasOwn(value, "shard")) invalid("analysis", "facts contain a full shard projection");
  return value;
}

export function validatePreparedWebAnalysis(value, htmlUnits) {
  const { node, counts } = validateProjection(value, htmlUnits);
  if (!value.shard) invalid("analysis", "missing shard projection");
  const seen = new Set();
  const enter = (item) => {
    if (seen.has(item)) invalid("analysis", "cyclic or repeated shard projection");
    seen.add(item);
    node(item);
    if (item.childNodes !== undefined && !Array.isArray(item.childNodes))
      invalid("analysis", "invalid shard children");
    return { children: item.childNodes ?? [], next: 0 };
  };
  // Identity and every retained node remain validated. Native content depth
  // does not stand in for cycle detection or consume the JavaScript stack.
  const frontier = [enter(value.shard)];
  while (frontier.length) {
    const frame = frontier.at(-1);
    if (frame.next === frame.children.length) frontier.pop();
    else frontier.push(enter(frame.children[frame.next++]));
  }
  if (seen.size !== counts.retainedNodes) invalid("analysis", "retained shard count mismatch");
  return value;
}

/** Both page consumers use this boundary. Every read returns an owned decoded
 * projection: relocation may mutate it, so duplicate occurrences must not
 * share the same deserialized object even when they share CAS bytes. */
export function validatePreparedWebReference(reference) {
  if (
    !reference ||
    (reference.metadataEncoding !== undefined && reference.metadataEncoding !== "json") ||
    (reference.analysisKey !== undefined && !address.test(reference.analysisKey)) ||
    ![reference.body, reference.analysis, reference.digest].every(
      (value) => typeof value === "string" && address.test(value),
    ) ||
    !natural(reference.analysisBytes)
  )
    invalid("reference", "missing content addresses or analysis size");
  // Content reads authenticate each blob. The advertised HTML digest must
  // therefore agree with its content address; no second body hash is needed.
  if (reference.body !== reference.digest) invalid("digest", "HTML digest differs from its content address");
  return reference;
}
function preparedAnalysisValue(analysis, reference, htmlUnits, compatibleAnalysis = false) {
  const serialized = decodePreparedWebAnalysis(analysis, reference.analysisBytes);
  let decoded;
  try {
    decoded = decodePreparedWebMetadata(serialized);
  } catch (error) {
    invalid("encoding", "invalid analysis encoding", error);
  }
  if (
    !decoded ||
    decoded.version !== PREPARED_WEB_UNIT_ENCODING ||
    typeof decoded.engine !== "string" ||
    (!compatibleAnalysis && decoded.engine !== process.versions.v8)
  )
    invalid("encoding", "incompatible analysis encoding");
  if (decoded.htmlDigest !== reference.digest)
    invalid("binding", "analysis belongs to a different prepared HTML body");
  if (decoded.presentation !== reference.presentation)
    invalid("binding", "analysis belongs to a different reading presentation");
  return { value: validatePreparedWebAnalysis(decoded.value, htmlUnits), logicalBytes: serialized.length };
}

/** Logical structure needs the accepted shard tree, not a complete HTML body
 * or colour runs. Keep the same analysis decoding and binding validation as
 * explicit Web materialization, and release this one-unit view after export. */
export async function readPreparedWebStructure(store, reference, { signal } = {}) {
  signal?.throwIfAborted();
  reference = { ...reference };
  validatePreparedWebReference(reference);
  const { analysis } = await readPreparedMetadata(store, reference, ["analysis"], { signal });
  if (!analysis) invalid("read", "missing prepared structure");
  const { value, logicalBytes } = preparedAnalysisValue(analysis, reference, reference.htmlUnits);
  signal?.throwIfAborted();
  return { shard: value.shard, bytes: analysis.length, logicalBytes };
}

export async function readPreparedWebUnit(store, reference, { signal, compatibleAnalysis = false } = {}) {
  signal?.throwIfAborted();
  reference = { ...reference };
  validatePreparedWebReference(reference);
  const read = (body) =>
    typeof store.getAuthenticated === "function" ? store.getAuthenticated(body) : store.get(body);
  const start = performance.now();
  const pending = [
    read(reference.body),
    readPreparedMetadata(store, reference, ["analysis", "presentation"], { signal }),
  ];
  let body, metadata;
  try {
    [body, metadata] = await Promise.all(pending);
  } catch (error) {
    // A body failure must not leave a required metadata operation (and its
    // temporary FD owner) running after the caller releases its build lease.
    await Promise.allSettled(pending);
    throw error;
  }
  const { analysis, presentation } = metadata;
  const readMs = performance.now() - start;
  signal?.throwIfAborted();
  if (!body || !analysis) invalid("read", "missing or corrupt prepared block");
  const decoding = performance.now();
  let html;
  try {
    html = utf8.decode(body);
  } catch (error) {
    invalid("encoding", "prepared HTML is not valid UTF-8", error);
  }
  // Retention reads may authenticate a decodable older V8 envelope. Ordinary
  // materialization still requires the current engine; both paths validate the
  // storage schema, HTML binding and complete reading presentation.
  const { value, logicalBytes } = preparedAnalysisValue(analysis, reference, html.length, compatibleAnalysis);
  if (!presentation) invalid("read", "missing reading presentation");
  try {
    restoreReadingPresentation(value, decodePreparedWebMetadata(presentation));
  } catch (error) {
    invalid("binding", "invalid reading presentation", error);
  }
  signal?.throwIfAborted();
  return {
    html,
    digest: reference.digest,
    value,
    work: {
      readMs,
      decodeMs: performance.now() - decoding,
      analysisBytes: logicalBytes,
      bytesRead: body.length + analysis.length + presentation.length,
      // Residency still accounts for the full decoded projection, even when
      // the authenticated storage bytes are much smaller.
      logicalBytesRead: body.length + logicalBytes + presentation.length,
    },
  };
}
