import { boundedJsonSize } from "../../../platform/json-size.mjs";
/** Storage-only representation. Recipe identity remains owned by the verifier.
 * Large JSON branches are shared by content, not copied under each recipe key. */
import path from "node:path";
import { readFile, mkdir, link, unlink, lstat, realpath } from "node:fs/promises";
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { atomicWrite, ContentStore } from "../../content/content-store-host.mjs";
import { fileStamp, stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";
import {
  persistSourceMetadata,
  readStoredSourceMetadata,
  authenticateStoredSourceMetadata,
  contextSourceTargets,
  isSourceMetadataReference,
} from "../metadata/source-metadata-reference.mjs";
const decoded = new Map();
let decodedBytes = 0;
export const sourceProofStorageMetrics = { compressedReads: 0, residentHits: 0 };
function forget(file) {
  const previous = decoded.get(file);
  if (previous) {
    decodedBytes -= previous.bytes;
    decoded.delete(file);
  }
}
async function readNode(file, hash, bytes, { privateValue = false } = {}) {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || (await realpath(file)) !== file) throw Error("redirected source proof object");
  const known = decoded.get(file),
    stamp = fileStamp(before);
  if (
    known &&
    known.stamp === stamp &&
    stableTimestamp(before) &&
    known.hash === hash &&
    known.bytes === bytes
  ) {
    decoded.delete(file);
    decoded.set(file, known);
    sourceProofStorageMetrics.residentHits++;
    return privateValue ? (known.value ??= JSON.parse(known.text)) : JSON.parse(known.text);
  }
  forget(file);
  const plain = await unzip(await readFile(file), { maxOutputLength: bytes });
  sourceProofStorageMetrics.compressedReads++;
  if (plain.length !== bytes || digest(plain) !== hash) throw Error("corrupt source proof object");
  const text = plain.toString("utf8"),
    value = JSON.parse(text),
    after = await lstat(file, { bigint: true });
  if (bytes <= 64 * 2 ** 20 && stableTimestamp(after) && stamp === fileStamp(after)) {
    decoded.set(file, { stamp, hash, bytes, text, ...(privateValue ? { value } : {}) });
    decodedBytes += bytes;
    while (decoded.size > 512 || decodedBytes > 64 * 2 ** 20) forget(decoded.keys().next().value);
  }
  return value;
}
const zip = promisify(gzip),
  unzip = promisify(gunzip),
  limit = 64 * 1024;
const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
async function realFile(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || (await realpath(file)) !== file) throw Error("redirected source proof object");
  return readFile(file);
}
/** The proof owns its encoded metadata independently of disposable renderer
 * state. The ordinary typed reader still authenticates every reachable edge;
 * copying owned bytes never grants authority from a pathname or saved flag. */
async function proofMetadataStore(file, store, onWork) {
  if (typeof store?.root !== "string" || typeof store.get !== "function" || typeof store.put !== "function")
    return store;
  const root = path.join(path.dirname(path.resolve(file)), "metadata");
  if (path.resolve(store.root) === root) return store;
  await mkdir(root, { recursive: true });
  if ((await realpath(root)) !== root) throw Error("redirected source proof metadata");
  const archive = new ContentStore(root);
  return {
    root: store.root,
    async get(hash) {
      const current = await store.get(hash);
      if (current) {
        const bytes = Buffer.from(current);
        // The typed reader rejects a corrupt source. Do not archive it first.
        if (digest(bytes) !== hash) return bytes;
        if ((await archive.put(bytes)) !== hash) throw Error("source proof metadata identity changed");
        return bytes;
      }
      const archived = await archive.get(hash);
      if (!archived) return null;
      const bytes = Buffer.from(archived);
      if (digest(bytes) !== hash) return null;
      if ((await store.put(bytes)) !== hash)
        throw Error("source proof metadata restoration changed identity");
      onWork?.({ sourceMetadataArchiveRestores: 1, sourceMetadataArchiveRestoreBytes: bytes.length });
      return bytes;
    },
  };
}
export async function writeSourceProof(
  file,
  key,
  sources,
  { metadataStore, lazyMetadata = false, projectionKey } = {},
) {
  const original = sources;
  let abi = "source-proof-storage/1";
  if (metadataStore && Object.hasOwn(sources, "metadata")) {
    if (!hex(projectionKey)) throw TypeError("source metadata storage requires a captured projection key");
    const {
      metadata,
      metadataReference: _priorReference,
      contextTargetsKey: _priorProjection,
      ...rest
    } = sources;
    sources = {
      ...rest,
      ...(metadata === null
        ? { metadata: null }
        : { metadataReference: await persistSourceMetadata(metadataStore, metadata, sources.hash) }),
      contextTargets: contextSourceTargets(metadata),
      contextTargetsKey: projectionKey,
    };
    if (sources.metadataReference)
      await authenticateStoredSourceMetadata(
        await proofMetadataStore(file, metadataStore),
        sources.metadataReference,
        { sourceHash: sources.hash },
      );
    abi = "source-proof-storage/2";
  } else if (isSourceMetadataReference(sources.metadataReference)) {
    if (!metadataStore || !hex(projectionKey) || !Object.hasOwn(sources, "contextTargets"))
      throw TypeError("source metadata reuse requires captured storage and target projection");
    await authenticateStoredSourceMetadata(
      await proofMetadataStore(file, metadataStore),
      sources.metadataReference,
      { sourceHash: sources.hash },
    );
    sources = { ...sources, contextTargetsKey: projectionKey };
    abi = "source-proof-storage/2";
  }
  const directory = path.join(path.dirname(file), "results");
  await mkdir(directory, { recursive: true });
  if ((await realpath(directory)) !== directory) throw Error("redirected source proof results");
  const inflight = new Map();

  async function encode(value) {
    if (boundedJsonSize(value, limit) <= limit) return ["inline", value];
    let node;
    if (Array.isArray(value)) node = ["array", await sequential(value, encode)];
    else if (value && typeof value === "object")
      node = [
        "object",
        await sequential(
          Object.entries(value)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          async ([k, v]) => [k, await encode(v)],
        ),
      ];
    else node = ["value", value];
    return publishNode(node);
  }
  async function publishNode(node) {
    const plain = Buffer.from(canonical(node)),
      hash = digest(plain),
      target = path.join(directory, hash + ".json.gz");
    if (inflight.has(hash)) return inflight.get(hash);
    const work = (async () => {
      let repair;
      try {
        const existing = await realFile(target);
        try {
          repair = digest(await unzip(existing)) !== hash;
        } catch {
          repair = true;
        }
        if (repair) await atomicWrite(target, await zip(plain, { level: 1 }));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        const bytes = await zip(plain, { level: 1 }),
          temporary = target + "." + randomUUID() + ".tmp";
        try {
          await atomicWrite(temporary, bytes);
          try {
            await link(temporary, target);
          } catch (e) {
            if (e.code !== "EEXIST") throw e;
          }
        } finally {
          await unlink(temporary).catch((e) => {
            if (e.code !== "ENOENT") throw e;
          });
        }
      }
      return ["ref", hash, plain.length];
    })();
    inflight.set(hash, work);
    return work;
  }
  const { metadataReference, ...values } = sources;
  let root;
  if (metadataReference?.kind === "source-proof-metadata" && values.metadata === undefined) {
    if (path.dirname(metadataReference.file) !== path.dirname(file))
      throw Error("source proof metadata splice requires the same immutable object directory");
    const metadata = await createSourceProofReadSession().reference(metadataReference);
    const entries = [...Object.entries(values).filter(([, v]) => v !== undefined), ["metadata", null]].sort(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
    );
    root = await publishNode([
      "object",
      await sequential(entries, async ([name, value]) => [
        name,
        name === "metadata" ? metadata : await encode(value),
      ]),
    ]);
  } else root = await encode(sources);
  await atomicWrite(file, JSON.stringify({ abi, key, root, checksum: digest(canonical(root)) }));
  if (abi === "source-proof-storage/2" && !lazyMetadata) {
    return original;
  }
  return sources;
}
async function sequential(values, fn) {
  const result = [];
  for (const value of values) result.push(await fn(value));
  return result;
}
export async function readSourceProofRecord(
  file,
  key,
  record,
  { metadataStore, lazyMetadata = false, onWork } = {},
) {
  if (
    !["source-proof-storage/1", "source-proof-storage/2"].includes(record?.abi) ||
    record.key !== key ||
    record.checksum !== digest(canonical(record.root))
  )
    throw Error("invalid source proof storage head");
  const directory = path.join(path.dirname(file), "results"),
    active = new Set();
  let total = 0;
  async function decode(node, depth = 0) {
    if (depth > 128 || !Array.isArray(node)) throw Error("invalid source proof tree");
    if (node[0] === "inline" && node.length === 2) return node[1];
    if (
      node[0] === "ref" &&
      node.length === 3 &&
      hex(node[1]) &&
      Number.isSafeInteger(node[2]) &&
      node[2] > 0
    ) {
      if (active.has(node[1])) throw Error("cyclic source proof tree");
      total += node[2];
      if (total > 1024 * 2 ** 20) throw Error("source proof expansion exceeds safety budget");
      const value = await readNode(path.join(directory, node[1] + ".json.gz"), node[1], node[2]);
      active.add(node[1]);
      try {
        return await decode(value, depth + 1);
      } finally {
        active.delete(node[1]);
      }
    }
    if (node[0] === "value" && node.length === 2) return node[1];
    if (node[0] === "array" && node.length === 2 && Array.isArray(node[1]))
      return sequential(node[1], (item) => decode(item, depth + 1));
    if (node[0] === "object" && node.length === 2 && Array.isArray(node[1])) {
      const entries = await sequential(node[1], async (item) => {
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string")
          throw Error("invalid source proof entry");
        return [item[0], await decode(item[1], depth + 1)];
      });
      if (new Set(entries.map(([key]) => key)).size !== entries.length)
        throw Error("duplicate source proof field");
      return Object.fromEntries(entries);
    }
    throw Error("invalid source proof node");
  }
  const sources = await decode(record.root);
  if (record.abi === "source-proof-storage/2") {
    if (
      !sources ||
      typeof sources !== "object" ||
      !Object.hasOwn(sources, "contextTargets") ||
      !hex(sources.contextTargetsKey)
    )
      throw Error("invalid lazy source proof");
    if (sources.metadataReference) {
      if (!metadataStore || Object.hasOwn(sources, "metadata"))
        throw Error("invalid lazy source metadata storage");
      const options = { sourceHash: sources.hash, onWork };
      const storage = await proofMetadataStore(file, metadataStore, onWork);
      if (lazyMetadata) await authenticateStoredSourceMetadata(storage, sources.metadataReference, options);
      else {
        const {
          metadataReference,
          contextTargets: _targets,
          contextTargetsKey: _projection,
          ...rest
        } = sources;
        return { ...rest, metadata: await readStoredSourceMetadata(storage, metadataReference, options) };
      }
    } else if (sources.metadata !== null || sources.contextTargets !== null)
      throw Error("invalid null source proof");
    if (!lazyMetadata) {
      const { contextTargets: _targets, contextTargetsKey: _projection, ...rest } = sources;
      return rest;
    }
  }
  return sources;
}

/** One captured admission phase owns these private encoded nodes. Every
 * reachable storage object is authenticated, without expanding shared source
 * text once per occurrence. Only explicit consumers receive mutable details. */
export function createSourceProofReadSession() {
  const nodes = new Map(),
    complete = new Map();
  const invalid = () => Error("invalid source proof tree");
  const identity = (directory, hash, bytes) => directory + "\0" + hash + "\0" + bytes;
  const node = (directory, hash, bytes) => {
    const key = identity(directory, hash, bytes);
    let pending = nodes.get(key);
    if (!pending) {
      pending = readNode(path.join(directory, hash + ".json.gz"), hash, bytes, { privateValue: true });
      nodes.set(key, pending);
      pending.catch(() => nodes.delete(key));
    }
    return pending;
  };
  async function validate(directory, value, depth = 0, active = new Set()) {
    if (depth > 128 || !Array.isArray(value)) throw invalid();
    if ((value[0] === "inline" || value[0] === "value") && value.length === 2) return { bytes: 0, height: 0 };
    if (
      value[0] === "ref" &&
      value.length === 3 &&
      hex(value[1]) &&
      Number.isSafeInteger(value[2]) &&
      value[2] > 0
    ) {
      const key = identity(directory, value[1], value[2]);
      if (active.has(value[1])) throw Error("cyclic source proof tree");
      const known = complete.get(key);
      if (known) {
        if (depth + known.height > 128) throw invalid();
        return known;
      }
      active.add(value[1]);
      let child;
      try {
        child = await validate(directory, await node(directory, value[1], value[2]), depth + 1, active);
      } finally {
        active.delete(value[1]);
      }
      const result = { bytes: value[2] + child.bytes, height: 1 + child.height };
      if (result.bytes > 1024 * 2 ** 20) throw Error("source proof expansion exceeds safety budget");
      complete.set(key, result);
      return result;
    }
    let children;
    if (value[0] === "array" && value.length === 2 && Array.isArray(value[1])) children = value[1];
    else if (value[0] === "object" && value.length === 2 && Array.isArray(value[1])) {
      const keys = new Set();
      children = [];
      for (const entry of value[1]) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string")
          throw Error("invalid source proof entry");
        if (keys.has(entry[0])) throw Error("duplicate source proof field");
        keys.add(entry[0]);
        children.push(entry[1]);
      }
    } else throw invalid();
    let bytes = 0,
      height = 0;
    for (const child of children) {
      const result = await validate(directory, child, depth + 1, active);
      bytes += result.bytes;
      height = Math.max(height, result.height + 1);
      if (bytes > 1024 * 2 ** 20) throw Error("source proof expansion exceeds safety budget");
    }
    return { bytes, height };
  }
  async function unwrap(directory, value) {
    while (value[0] === "ref") value = await node(directory, value[1], value[2]);
    return value;
  }
  async function fields(directory, value) {
    const raw = await unwrap(directory, value);
    if (raw[0] === "object") return new Map(raw[1]);
    if (raw[0] === "inline" || raw[0] === "value") {
      if (!raw[1] || typeof raw[1] !== "object" || Array.isArray(raw[1])) throw invalid();
      return new Map(Object.entries(raw[1]).map(([key, value]) => [key, ["inline", value]]));
    }
    throw invalid();
  }
  async function decode(directory, value) {
    const raw = await unwrap(directory, value);
    if (raw[0] === "inline" || raw[0] === "value") return structuredClone(raw[1]);
    if (raw[0] === "array") return sequential(raw[1], (child) => decode(directory, child));
    if (raw[0] === "object")
      return Object.fromEntries(
        await sequential(raw[1], async ([key, value]) => [key, await decode(directory, value)]),
      );
    throw invalid();
  }
  async function targetProjection(directory, value) {
    const metadata = await fields(directory, value),
      referenceNode = metadata.get("references");
    if (!referenceNode) throw invalid();
    const references = {};
    for (const [key, entry] of await fields(directory, referenceNode)) {
      const values = await fields(directory, entry),
        kind = await decode(directory, values.get("kind"));
      if (kind !== "context") continue;
      const targetNode = await unwrap(directory, values.get("targets"));
      let targets;
      if (targetNode[0] === "array") targets = targetNode[1];
      else if ((targetNode[0] === "inline" || targetNode[0] === "value") && Array.isArray(targetNode[1]))
        targets = targetNode[1].map((value) => ["inline", value]);
      else throw invalid();
      references[key] = {
        kind,
        targets: await sequential(targets, async (target) => {
          const values = await fields(directory, target),
            result = {};
          for (const name of ["source", "lines"])
            if (values.has(name)) result[name] = await decode(directory, values.get(name));
          return result;
        }),
      };
    }
    return references;
  }
  function assertHead(key, record) {
    if (
      record?.abi !== "source-proof-storage/1" ||
      record.key !== key ||
      record.checksum !== digest(canonical(record.root))
    )
      throw Error("invalid source proof storage head");
  }
  async function authenticateMetadata(reference) {
    if (
      reference?.version !== 1 ||
      reference.kind !== "source-proof-metadata" ||
      typeof reference.file !== "string" ||
      !hex(reference.key)
    )
      throw Error("invalid source proof metadata reference");
    const record = JSON.parse(await realFile(reference.file));
    assertHead(reference.key, record);
    const directory = path.join(path.dirname(reference.file), "results");
    await validate(directory, record.root);
    const entries = await fields(directory, record.root),
      root = entries.get("metadata");
    if (!root || canonical(root) !== canonical(reference.root))
      throw Error("source proof metadata reference changed");
    return structuredClone(root);
  }
  // Match the existing JSON codec, including every defined object field.
  // No model-wide stringify or hydrated copy of the old metadata is needed.
  const keys = (value) => Object.keys(value).filter((key) => value[key] !== undefined);
  function plainEqual(stored, value) {
    if (stored === value) return true;
    if (Array.isArray(stored))
      return (
        Array.isArray(value) &&
        stored.length === value.length &&
        stored.every((child, index) => plainEqual(child, value[index]))
      );
    if (!stored || typeof stored !== "object" || !value || typeof value !== "object" || Array.isArray(value))
      return false;
    const names = Object.keys(stored);
    return (
      names.length === keys(value).length &&
      names.every((key) => Object.hasOwn(value, key) && plainEqual(stored[key], value[key]))
    );
  }
  async function equal(directory, encoded, value) {
    const raw = await unwrap(directory, encoded);
    if (raw[0] === "inline" || raw[0] === "value") return plainEqual(raw[1], value);
    if (raw[0] === "array") {
      if (!Array.isArray(value) || value.length !== raw[1].length) return false;
      for (let i = 0; i < value.length; i++) if (!(await equal(directory, raw[1][i], value[i]))) return false;
      return true;
    }
    if (raw[0] === "object") {
      if (!value || typeof value !== "object" || Array.isArray(value) || keys(value).length !== raw[1].length)
        return false;
      for (const [key, child] of raw[1])
        if (!Object.hasOwn(value, key) || !(await equal(directory, child, value[key]))) return false;
      return true;
    }
    throw invalid();
  }
  return Object.freeze({
    /** Read admitted projection inputs without restoring/archiving metadata.
     * The complete encoded proof tree is authenticated; these fields alone
     * grant no source admission or syntax authority. */
    async projection(file, key) {
      const record = JSON.parse(await realFile(file));
      if (
        !["source-proof-storage/1", "source-proof-storage/2"].includes(record.abi) ||
        record.key !== key ||
        record.checksum !== digest(canonical(record.root))
      )
        throw invalid();
      const directory = path.join(path.dirname(file), "results");
      await validate(directory, record.root);
      const entries = await fields(directory, record.root),
        result = {};
      for (const name of [
        "hash",
        "metadataReference",
        "diagnostics",
        "excerptAudit",
        "sourceVerificationInput",
        "sourceContextBindings",
      ])
        if (entries.has(name)) result[name] = await decode(directory, entries.get(name));
      return result;
    },
    async read(file, key, record) {
      assertHead(key, record);
      const directory = path.join(path.dirname(file), "results");
      await validate(directory, record.root);
      const result = {};
      for (const [name, value] of await fields(directory, record.root)) {
        if (name !== "metadata") {
          result[name] = await decode(directory, value);
          continue;
        }
        const raw = await unwrap(directory, value);
        if ((raw[0] === "inline" || raw[0] === "value") && raw[1] === null) {
          result.metadata = null;
          continue;
        }
        result.metadataReference = {
          version: 1,
          kind: "source-proof-metadata",
          file,
          key,
          root: structuredClone(value),
          references: await targetProjection(directory, value),
        };
      }
      return result;
    },
    reference: authenticateMetadata,
    async metadata(reference) {
      const root = await authenticateMetadata(reference);
      return decode(path.join(path.dirname(reference.file), "results"), root);
    },
    async sameMetadata(reference, value) {
      const root = await authenticateMetadata(reference),
        directory = path.join(path.dirname(reference.file), "results");
      return equal(directory, root, value);
    },
  });
}

/** Explicit detail demand reauthenticates the stored subtree before it enters
 * a compiler worker or a self-contained development capsule. */
export async function readSourceProofMetadata(reference, { store, onWork } = {}) {
  if (isSourceMetadataReference(reference))
    return readStoredSourceMetadata(store, reference, { sourceHash: reference.sourceHash, onWork });
  return createSourceProofReadSession().metadata(reference);
}

/** Equality can reuse storage only after the current verifier produced its
 * complete result. The old subtree grants no source or quality admission. */
export async function sourceProofMetadataEqual(reference, value, { store } = {}) {
  if (isSourceMetadataReference(reference)) {
    if (!store) throw TypeError("source metadata comparison requires its captured CAS");
    await authenticateStoredSourceMetadata(store, reference, { sourceHash: reference.sourceHash });
    // The current verifier has already computed every field. Encode its exact
    // ordered JSON into the same immutable CAS; equal roots license storage
    // reuse only, without hydrating or cloning the previous occurrence tree.
    const current = await persistSourceMetadata(store, value, reference.sourceHash);
    return canonical(current) === canonical(reference);
  }
  return createSourceProofReadSession().sameMetadata(reference, value);
}

/** Read-only fields from an existing addressed proof. The caller separately
 * binds the current admitted audit, metadata and closed raw-source edit. */
export const readSourceProofProjection = (file, key) => createSourceProofReadSession().projection(file, key);
