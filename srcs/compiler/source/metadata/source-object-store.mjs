/** Durable shared provenance objects. Packs are append-only; document locks publish references last. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { digest, canonical } from "../../storage/content-identity.mjs";
import { fileStamp, stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";
const caches = new Map();
// Native writers put a plain hash first. Index those lines without decoding
// historical values; uncommon legal JSON headers keep the ordinary parser.
const missingObject = Symbol("missing source object");
const sourceRowHeader = /^[ \t\r]*\[[ \t\r]*"([a-f0-9]{64})"[ \t\r]*,/u;
const sourceRow = (value) => Array.isArray(value) && value.length === 2 && /^[a-f0-9]{64}$/u.test(value[0]);
class SourceObjectTable {
  constructor(bytes) {
    this.raw = bytes;
    this.locations = new Map();
    this.decoded = new Map();
    this.decodedBytes = 0;
    this.charges = new Map();
    for (let from = 0; from < bytes.length;) {
      const newline = bytes.indexOf(10, from),
        to = newline < 0 ? bytes.length : newline;
      let at = from;
      while (at < to && (bytes[at] === 32 || bytes[at] === 9 || bytes[at] === 13)) at++;
      if (at < to) {
        const header = sourceRowHeader.exec(bytes.toString("utf8", from, Math.min(to, at + 80)));
        if (header) this.add(header[1], { from, to });
        else {
          // Escaped hash strings and other generic JSON arrays remain valid.
          // A malformed unrelated line does not force parsing other values.
          const row = this.parse(from, to);
          if (sourceRow(row)) this.add(row[0], { value: row[1], parsed: true, bytes: to - from });
        }
      }
      from = to + 1;
    }
  }
  parse(from, to) {
    try {
      return JSON.parse(this.raw.toString("utf8", from, to));
    } catch {
      return null;
    }
  }
  add(key, row) {
    row.older = this.locations.get(key);
    this.locations.set(key, row);
  }
  remember(key, value, bytes = 0) {
    this.decodedBytes += bytes - (this.charges.get(key) ?? 0);
    this.charges.set(key, bytes);
    this.decoded.set(key, value);
    return value;
  }
  select(key) {
    if (this.decoded.has(key)) return this.decoded.get(key);
    for (let row = this.locations.get(key); row; row = row.older) {
      if (row.parsed) return this.remember(key, row.value, row.bytes * 4);
      const record = this.parse(row.from, row.to);
      if (sourceRow(record) && record[0] === key)
        return this.remember(key, record[1], (row.to - row.from) * 4);
    }
    return this.remember(key, missingObject);
  }
  has(key) {
    return this.select(key) !== missingObject;
  }
  get(key) {
    const value = this.select(key);
    return value === missingObject ? undefined : value;
  }
  set(key, value) {
    if (!this.locations.has(key)) this.locations.set(key, null);
    this.remember(key, value, 64 + Buffer.byteLength(canonical(value)) * 4);
    return this;
  }
  // Unconsumed candidate headers can overcount invalid rows. This is a memory
  // charge, never an existence proof; has/get perform the original selection.
  get size() {
    return this.locations.size;
  }
  retainedBytes() {
    return this.raw.length + this.locations.size * 224 + this.decodedBytes;
  }
}

// Successful authenticate-only reads retain small filesystem witnesses, never
// decoded metadata. Logical roots stay distinct even when summaries coincide.
const authenticatedSummaries = new Map(),
  summaryBudget = 32 * 2 ** 20;
let summaryBytes = 0;
function forgetSummary(key) {
  const previous = authenticatedSummaries.get(key);
  if (previous) {
    summaryBytes -= previous.bytes;
    authenticatedSummaries.delete(key);
  }
}
function trimSummaries(maxBytes = summaryBudget) {
  const limit = Math.max(0, Math.min(summaryBudget, maxBytes));
  while (authenticatedSummaries.size > 256 || summaryBytes > limit)
    forgetSummary(authenticatedSummaries.keys().next().value);
}
function rememberSummary(key, witnesses) {
  const bytes =
    512 +
    key.length * 2 +
    witnesses.reduce((sum, [prefix, stamp]) => sum + 96 + (prefix.length + stamp.length) * 2, 0);
  forgetSummary(key);
  if (bytes > summaryBudget) return;
  authenticatedSummaries.set(key, { witnesses, bytes });
  summaryBytes += bytes;
  trimSummaries();
}
function repositoryRoot(root) {
  if (root) return path.resolve(root);
  for (const start of [process.cwd(), path.dirname(fileURLToPath(import.meta.url))]) {
    let directory = start;
    for (;;) {
      if (fs.existsSync(path.join(directory, "project.yaml"))) return directory;
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  throw Error("来源对象需要对应文档项目根目录");
}
function observe(file) {
  const info = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
  return {
    stamp: info ? fileStamp(info) : "missing",
    reusable: !info || stableTimestamp(info),
    bytes: Number(info?.size ?? 0n),
  };
}
function bucket(root, key, { refresh = false, writer = false } = {}) {
  if (!/^[a-f0-9]{64}$/u.test(key)) throw Error("invalid source object address");
  const file = path.join(repositoryRoot(root), "config/source-objects", key.slice(0, 2) + ".jsonl");
  for (;;) {
    const { stamp, reusable, bytes } = observe(file),
      cached = caches.get(file);
    if (!refresh && (writer || (reusable && cached?.reusable)) && cached?.stamp === stamp) {
      caches.delete(file);
      caches.set(file, cached);
      return cached;
    }
    let contents = Buffer.alloc(0);
    try {
      if (stamp !== "missing") contents = fs.readFileSync(file);
    } catch (error) {
      if (error.code === "ENOENT" && observe(file).stamp !== stamp) continue;
      throw error;
    }
    if (observe(file).stamp !== stamp) continue;
    const objects = new SourceObjectTable(contents);
    // A cache born inside the timestamp race window cannot become trusted
    // merely because the same timestamp is older on a later load.
    // Hash proofs belong to this exact parsed pack and stable file witness.
    // A refresh or changed witness creates a new pack, never inheriting them.
    const value = { file, stamp, objects, bytes, reusable, authenticated: reusable ? new Set() : null };
    caches.set(file, value);
    return value;
  }
}

function put(root, value) {
  const text = canonical(value),
    key = digest(text),
    pack = bucket(root, key, { writer: true });
  if (pack.objects.has(key)) {
    if (canonical(pack.objects.get(key)) !== text) throw Error("corrupt immutable source object: " + key);
    return key;
  }
  // Even a partial append can change this file's witness. A subsequent reader
  // must reload and authenticate its own parsed records before reusing proofs.
  pack.authenticated = null;
  pack.reusable = false;
  fs.mkdirSync(path.dirname(pack.file), { recursive: true });
  const bytes = Buffer.from("\n" + JSON.stringify([key, value]) + "\n"),
    fd = fs.openSync(pack.file, "a", 0o644);
  try {
    if (fs.writeSync(fd, bytes) !== bytes.length) throw Error("incomplete source object write");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  pack.objects.set(key, JSON.parse(text));
  const after = observe(pack.file);
  pack.stamp = after.stamp;
  pack.bytes = after.bytes;
  // Other writers may have appended or replaced records before this stat.
  // Keep the local write table useful, but reload disk before a future read.
  pack.reusable = false;
  return key;
}
/** One load owns its decoded DAG and witnesses. Shared hash proofs certify only
 * parsed pack records; a later load must observe the file again before reuse. */
function sourceObjectReader(root) {
  let sourceRoot;
  const readBucket = (key, options) => bucket((sourceRoot ??= repositoryRoot(root)), key, options);
  const packs = new Map(),
    decoded = new Map(),
    active = new Set();
  const packFor = (key) => {
    if (!/^[a-f0-9]{64}$/u.test(key)) throw Error("invalid source object address");
    const prefix = key.slice(0, 2);
    let entry = packs.get(prefix);
    if (!entry) {
      const pack = readBucket(key);
      // Keep this load's witness independent from a later shared-cache writer.
      entry = { pack, stamp: pack.stamp, keys: new Set() };
      packs.set(prefix, entry);
    }
    return entry;
  };
  const authenticate = (pack, key) => {
    const value = pack.objects.get(key);
    if (value === undefined) throw Error("missing/corrupt source object: " + key);
    if (pack.reusable && pack.authenticated?.has(key)) return value;
    if (digest(canonical(value)) !== key) throw Error("missing/corrupt source object: " + key);
    if (pack.reusable) pack.authenticated?.add(key);
    return value;
  };
  const readObject = (entry, key) => {
    // A concurrent append may have introduced this address since our first
    // bucket read. Both decoding and raw verification retain that retry.
    if (!entry.pack.objects.has(key)) {
      entry.pack = readBucket(key, { refresh: true });
      entry.changed = true;
    }
    return authenticate(entry.pack, key);
  };
  const addressed = (value) =>
    value !== null &&
    typeof value === "object" &&
    Object.keys(value).length === 1 &&
    typeof value.$object === "string";
  const verify = (value) => {
    if (value === null || typeof value !== "object") return;
    if (addressed(value)) {
      const key = value.$object;
      if (active.has(key)) throw Error("cyclic source object");
      const entry = packFor(key);
      if (entry.keys.has(key)) return;
      active.add(key);
      try {
        verify(readObject(entry, key));
        // Only a completed subtree can certify subsequent occurrences. The
        // existing consumed-key sets also drive finish() reauthentication.
        entry.keys.add(key);
      } finally {
        active.delete(key);
      }
      return;
    }
    if (Array.isArray(value)) value.forEach(verify);
    else for (const key of Object.keys(value)) verify(value[key]);
  };
  const raw = (value) => {
    while (addressed(value)) {
      const key = value.$object,
        entry = packFor(key);
      // Used only after verify() closed this complete graph. Keep the actual
      // authenticated raw nodes; do not construct a second historical tree.
      value = entry.keys.has(key) ? entry.pack.objects.get(key) : readObject(entry, key);
    }
    return value;
  };
  const resolve = (value) => {
    if (value === null || typeof value !== "object") return value;
    if (Object.keys(value).length === 1 && typeof value.$object === "string") {
      const key = value.$object;
      if (active.has(key)) throw Error("cyclic source object");
      if (decoded.has(key)) return decoded.get(key);
      const entry = packFor(key);
      active.add(key);
      try {
        const result = resolve(readObject(entry, key));
        entry.keys.add(key);
        decoded.set(key, result);
        return result;
      } finally {
        active.delete(key);
      }
    }
    return Array.isArray(value)
      ? value.map(resolve)
      : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item)]));
  };
  // Internal decoded nodes can share immutable subtrees. Each occurrence in a
  // returned record still gets a fresh tree, including repeated nested refs;
  // mutating one binding must not mutate another binding or a subsequent load.
  const copy = (value) =>
    value === null || typeof value !== "object"
      ? value
      : Array.isArray(value)
        ? value.map(copy)
        : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
  return {
    verify,
    field(value, keys = []) {
      for (const key of keys) value = raw(value)?.[key];
      return raw(value);
    },
    decode: (value) => copy(resolve(value)),
    inspect: (value) => resolve(value),
    decodeBuildReference(value) {
      // Resolve and authenticate the entire object graph first. Only the
      // returned build record omits maintenance-only historical project data.
      const record = resolve(value);
      if (
        !record?.binding ||
        !Object.hasOwn(record.binding, "priorProject") ||
        record.binding.priorProjectEvidence !== undefined
      )
        return copy(record);
      const { priorProject: _historicalProject, ...binding } = record.binding;
      return copy({ ...record, binding });
    },
    finish() {
      let changed = false;
      for (const entry of packs.values()) {
        while (entry.changed || observe(entry.pack.file).stamp !== entry.stamp) {
          changed = true;
          // Appending another document's immutable objects is harmless. If a
          // bucket changed during this load, re-read it and authenticate exactly
          // the objects consumed here instead of rejecting directory activity.
          const key = entry.keys.values().next().value;
          const current = readBucket(key, { refresh: true });
          for (const address of entry.keys) authenticate(current, address);
          entry.pack = current;
          entry.stamp = current.stamp;
          entry.changed = false;
        }
      }
      return changed;
    },
    authenticationWitnesses() {
      const result = [];
      for (const [prefix, entry] of packs) {
        const current = observe(entry.pack.file);
        // A proof born in the timestamp race window cannot become trusted by
        // aging. A later successful ordinary read must establish it afresh.
        if (!entry.pack.reusable || !current.reusable || current.stamp !== entry.stamp) return null;
        result.push([prefix, current.stamp]);
      }
      return result;
    },
  };
}
function encode(root, value, force = false) {
  if (typeof value === "string") return value.length >= 256 ? { $object: put(root, value) } : value;
  if (value === null || typeof value !== "object") return value;
  const result = Array.isArray(value)
    ? value.map((item) => encode(root, item))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(root, item)]));
  return force || canonical(result).length >= 512 ? { $object: put(root, result) } : result;
}
export function storeSourceMetadata(metadata, root) {
  const value = { version: 4, references: {}, retiredReferences: {} };
  for (const [id, entry] of Object.entries(metadata.references ?? {})) {
    const target = entry.targets[0],
      resolution = target.resolution;
    value.references[id] = {
      source: target.source,
      lines: target.lines,
      ...(resolution
        ? { project: resolution.project, revision: resolution.revision ?? resolution.treeDigest }
        : {}),
      object: encode(root, entry, true).$object,
    };
  }
  for (const [id, archive] of Object.entries(metadata.retiredReferences ?? {}))
    value.retiredReferences[id] = { object: encode(root, archive, true).$object };
  for (const [key, item] of Object.entries(metadata))
    if (!["version", "references", "retiredReferences", "evidence", "resolutions", "storage"].includes(key))
      value[key] = encode(root, item);
  if (!Object.keys(value.retiredReferences).length) delete value.retiredReferences;
  return value;
}
function readSourceMetadata(
  value,
  root,
  { buildOnly = false, authenticateOnly = false, onAuthenticated } = {},
) {
  if (value.version !== 4) return value;
  const reader = sourceObjectReader(root);
  const decode = (value) => (authenticateOnly ? reader.inspect(value) : reader.decode(value));
  const hydrated = { version: 3, storage: "shared-source-objects/1", references: {}, retiredReferences: {} };
  for (const [id, entry] of Object.entries(value.references ?? {})) {
    const record = authenticateOnly
      ? reader.inspect({ $object: entry.object })
      : buildOnly
        ? reader.decodeBuildReference({ $object: entry.object })
        : reader.decode({ $object: entry.object });
    if (
      record.targets?.[0]?.source !== entry.source ||
      record.targets?.[0]?.lines !== entry.lines ||
      record.targets?.[0]?.resolution?.project !== entry.project ||
      (record.targets?.[0]?.resolution?.revision ?? record.targets?.[0]?.resolution?.treeDigest) !==
        entry.revision
    )
      throw Error("source lock summary differs from its binding: " + id);
    hydrated.references[id] = record;
  }
  for (const [id, entry] of Object.entries(value.retiredReferences ?? {}))
    hydrated.retiredReferences[id] = decode({ $object: entry.object });
  for (const [key, item] of Object.entries(value))
    if (!["version", "references", "retiredReferences"].includes(key)) hydrated[key] = decode(item);
  if (!Object.keys(hydrated.retiredReferences).length) delete hydrated.retiredReferences;
  const changed = reader.finish();
  if (authenticateOnly && !changed && onAuthenticated) {
    const witnesses = reader.authenticationWitnesses();
    if (witnesses) onAuthenticated(witnesses);
  }
  return authenticateOnly && changed ? false : hydrated;
}

export function loadSourceMetadata(value, root, options) {
  return readSourceMetadata(value, root, options);
}

function authenticateRawSourceMetadata(value, root, onAuthenticated) {
  const reader = sourceObjectReader(root);
  for (const [id, entry] of Object.entries(value.references ?? {})) {
    const encoded = { $object: entry.object };
    reader.verify(encoded);
    const record = reader.field(encoded),
      target = reader.field(record.targets, [0]);
    const resolution = reader.field(target?.resolution);
    if (
      reader.field(target?.source) !== entry.source ||
      reader.field(target?.lines) !== entry.lines ||
      reader.field(resolution?.project) !== entry.project ||
      (reader.field(resolution?.revision) ?? reader.field(resolution?.treeDigest)) !== entry.revision
    )
      throw Error("source lock summary differs from its binding: " + id);
  }
  for (const entry of Object.values(value.retiredReferences ?? {})) reader.verify({ $object: entry.object });
  for (const [key, item] of Object.entries(value))
    if (!["version", "references", "retiredReferences"].includes(key)) reader.verify(item);
  const changed = reader.finish();
  if (!changed && onAuthenticated) {
    const witnesses = reader.authenticationWitnesses();
    if (witnesses) onAuthenticated(witnesses);
  }
  return !changed;
}

/** Only successful complete reads certify a summary. Every hit still observes
 * its actual consumed bucket files; changes use the full reader and finish.
 * Ordinary decode/full source verification never consults this shortcut. */
export function authenticateSourceMetadataObjects(text, root, readAddressedSummary) {
  root = repositoryRoot(root);
  // Match the exact parser input, including whitespace and UTF-16 code units.
  // A warm hit still observes every consumed object pack before returning.
  const key = root + "\0" + digest(Buffer.from(text, "utf16le")),
    known = authenticatedSummaries.get(key);
  // Drop before observation: failed reads or exceptions never leave an old
  // success available. Symlink redirection must retain every exact file inode
  // and timestamp to qualify, just like any other namespace replacement.
  forgetSummary(key);
  if (
    known &&
    known.witnesses.every(([prefix, stamp]) => {
      const current = observe(path.join(root, "config/source-objects", prefix + ".jsonl"));
      return current.reusable && current.stamp === stamp;
    })
  ) {
    rememberSummary(key, known.witnesses);
    return true;
  }
  const value = readAddressedSummary(text);
  if (!value) return false;
  return authenticateRawSourceMetadata(value, root, (witnesses) => rememberSummary(key, witnesses));
}
