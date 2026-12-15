import { boundedJsonSize } from "../../../platform/json-size.mjs";
import {
  compileSourceMetadataChildPath,
  omitCompileSourceMetadataField,
  projectCompileSourceMetadataAtPath,
  projectCompileSourceMetadata,
} from "./compile-source-metadata.mjs";
/** Host-only, lossless storage of the verifier's returned metadata. References
 * are transport, never source authority or compiler resource identities. */
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { canonical, digest } from "../../storage/content-identity.mjs";
const zip = promisify(gzip),
  unzip = promisify(gunzip),
  limit = 64 * 1024;
const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const objectRef = (value) =>
  value &&
  hex(value.hash) &&
  Number.isSafeInteger(value.bytes) &&
  value.bytes > 0 &&
  Number.isSafeInteger(value.plainBytes) &&
  value.plainBytes > 0;
const invalid = () =>
  Object.assign(Error("invalid stored source metadata"), { code: "SOURCE_METADATA_STORAGE_INVALID" });
export const isSourceMetadataReference = (value) =>
  value?.version === 1 && value.kind === "source-metadata" && hex(value.sourceHash) && objectRef(value.body);
export { contextSourceTargets } from "./source-metadata-projection.mjs";

export async function persistSourceMetadata(store, metadata, sourceHash) {
  if (!hex(sourceHash) || !metadata || typeof metadata !== "object") throw invalid();
  const written = new Map();
  const put = async (value) => {
    // Reference enumeration can be meaningful for legacy implicit ordinals.
    const plain = Buffer.from(JSON.stringify(value)),
      key = digest(plain);
    if (written.has(key)) return written.get(key);
    const bytes = await zip(plain, { level: 1 }),
      reference = { hash: await store.put(bytes), bytes: bytes.length, plainBytes: plain.length };
    written.set(key, reference);
    return reference;
  };
  async function encode(value, depth = 0) {
    if (depth > 128) throw invalid();
    if (boundedJsonSize(value, limit) <= limit) return ["inline", value];
    let node;
    if (Array.isArray(value)) {
      const children = [];
      for (const item of value) children.push(await encode(item, depth + 1));
      node = ["array", children];
    } else if (value && typeof value === "object") {
      const children = [];
      for (const [key, item] of Object.entries(value).filter(([, item]) => item !== undefined))
        children.push([key, await encode(item, depth + 1)]);
      node = ["object", children];
    } else node = ["value", value];
    return ["ref", await put(node)];
  }
  const node = await encode(metadata),
    body = await put({ version: 1, kind: "source-metadata-tree", sourceHash, node });
  return { version: 1, kind: "source-metadata", sourceHash, body };
}
async function consume(store, reference, { hydrate = false, compileInput = false, sourceHash, onWork } = {}) {
  if (
    !isSourceMetadataReference(reference) ||
    (sourceHash !== undefined && reference.sourceHash !== sourceHash)
  )
    throw invalid();
  const active = new Set(),
    verified = new Set(),
    nodes = hydrate ? new Map() : null;
  const work = {
    sourceMetadataObjectsRead: 0,
    sourceMetadataBytesRead: 0,
    sourceMetadataPlainBytesRead: 0,
    sourceMetadataHydrations: Number(hydrate),
    sourceMetadataExpandedReferenceBytes: 0,
  };
  if (compileInput)
    Object.assign(work, { sourceMetadataCompileProjections: 1, sourceMetadataHistoryFieldsOmitted: 0 });
  let total = 0;
  async function read(ref) {
    if (!objectRef(ref)) throw invalid();
    const bytes = await store.get(ref.hash);
    if (!bytes || bytes.length !== ref.bytes || digest(bytes) !== ref.hash) throw invalid();
    total += ref.plainBytes;
    if (total > 1024 * 2 ** 20) throw invalid();
    const plain = await unzip(bytes, { maxOutputLength: ref.plainBytes });
    if (plain.length !== ref.plainBytes) throw invalid();
    work.sourceMetadataObjectsRead++;
    work.sourceMetadataBytesRead += bytes.length;
    work.sourceMetadataPlainBytesRead += plain.length;
    try {
      return JSON.parse(plain);
    } catch {
      throw invalid();
    }
  }
  async function walk(node, depth = 0, path = [], materialize = hydrate) {
    if (depth > 128 || !Array.isArray(node)) throw invalid();
    if (node[0] === "inline" && node.length === 2) {
      if (!materialize) return;
      const value = compileInput
        ? projectCompileSourceMetadataAtPath(node[1], path, () => work.sourceMetadataHistoryFieldsOmitted++)
        : node[1];
      return structuredClone(value);
    }
    if (node[0] === "value" && node.length === 2 && (node[1] === null || typeof node[1] !== "object"))
      return materialize ? node[1] : undefined;
    if (node[0] === "ref" && node.length === 2 && objectRef(node[1])) {
      const ref = node[1],
        key = canonical(ref);
      // The encoded closure is shared, but each hydrated occurrence owns a tree.
      // Full reads keep the old per-occurrence ceiling, including cached nodes.
      // Compile projection charges only materialized refs; omitted history still
      // receives the complete unique-byte/hash/depth authentication below.
      if (materialize) {
        work.sourceMetadataExpandedReferenceBytes += ref.plainBytes;
        if (work.sourceMetadataExpandedReferenceBytes > 1024 * 2 ** 20) throw invalid();
      }
      if (active.has(ref.hash)) throw invalid();
      if (!materialize && verified.has(key)) return;
      let value = nodes?.get(key);
      if (!value) {
        value = await read(ref);
        nodes?.set(key, value);
      }
      active.add(ref.hash);
      try {
        const result = await walk(value, depth + 1, path, materialize);
        verified.add(key);
        return result;
      } finally {
        active.delete(ref.hash);
      }
    }
    if (node[0] === "array" && node.length === 2 && Array.isArray(node[1])) {
      const result = materialize ? [] : undefined;
      for (let index = 0; index < node[1].length; index++) {
        const child = node[1][index];
        const next = compileInput && materialize ? compileSourceMetadataChildPath(path, index) : path;
        const value = await walk(child, depth + 1, next, materialize);
        result?.push(value);
      }
      return result;
    }
    if (node[0] === "object" && node.length === 2 && Array.isArray(node[1])) {
      const entries = materialize ? [] : undefined,
        keys = new Set();
      for (const item of node[1]) {
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string" || keys.has(item[0]))
          throw invalid();
        keys.add(item[0]);
        const omit = compileInput && materialize && omitCompileSourceMetadataField(path, item[0]);
        const next = compileInput && materialize ? compileSourceMetadataChildPath(path, item[0]) : path;
        const value = await walk(item[1], depth + 1, next, omit ? false : materialize);
        if (omit) work.sourceMetadataHistoryFieldsOmitted++;
        else entries?.push([item[0], value]);
      }
      return materialize ? Object.fromEntries(entries) : undefined;
    }
    throw invalid();
  }
  try {
    const header = await read(reference.body);
    if (hydrate) work.sourceMetadataExpandedReferenceBytes = reference.body.plainBytes;
    if (
      header?.version !== 1 ||
      header.kind !== "source-metadata-tree" ||
      header.sourceHash !== reference.sourceHash
    )
      throw invalid();
    return await walk(header.node);
  } finally {
    onWork?.(work);
  }
}
/** Authenticates the typed encoded closure without constructing the expanded
 * occurrence tree. A missing derived object remains a proof-cache miss. */
export const authenticateStoredSourceMetadata = (store, reference, options) =>
  consume(store, reference, { ...options, compileInput: false });
export const readStoredSourceMetadata = (store, reference, options) =>
  consume(store, reference, { ...options, hydrate: true, compileInput: false });
/** Authenticate every encoded edge, but materialize only the explicit compiler
 * projection. Historical archives and generic full readers remain complete. */
export const readCompileSourceMetadata = (store, reference, options) =>
  consume(store, reference, { ...options, hydrate: true, compileInput: true });
export async function hydrateSourceTask(store, task, { onWork } = {}) {
  if (task.sourceMetadataReference === undefined) {
    const sourceMetadata = projectCompileSourceMetadata(task.sourceMetadata);
    return sourceMetadata === task.sourceMetadata ? task : { ...task, sourceMetadata };
  }
  if (task.sourceMetadata != null || task.sourceMetadataHash !== task.sourceMetadataReference.sourceHash)
    throw invalid();
  const sourceMetadata = await readCompileSourceMetadata(store, task.sourceMetadataReference, {
    sourceHash: task.sourceMetadataHash,
    onWork,
  });
  return { ...task, sourceMetadata };
}
