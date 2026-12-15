import { batchObservation } from "../../platform/task-adapters.mjs";
import { task, progressEnabled, withTask, setObservationPhase } from "../../platform/task-progress.mjs";
import { outputPath } from "./output-path.mjs";
import { isCompilerResource } from "./gc/output-gc.mjs";
export { outputPath } from "./output-path.mjs";
import { mapBoundedIO } from "../execution/resources/bounded-io.mjs";
import {
  PublicationPool,
  publicationWorkerCount,
  publicationWorkerBytes,
} from "../publication/delivery/publication-pool.mjs";
import { isUtf8 } from "node:buffer";
import { nativeStat } from "../execution/native/native-stat.mjs";
import { joinReceiptMetadata, splitReceiptMetadata, DERIVED_RECEIPT } from "./receipts/receipt-metadata.mjs";
import {
  readReceiptStats,
  writeReceiptStats,
  forkReceiptStats,
  receiptStatsParts,
  receiptStatsSize,
  receiptStatsMembershipRevision,
} from "./receipts/receipt-stats.mjs";
import { readFile, lstat, mkdir, rm, chmod } from "node:fs/promises";
import { lstatSync } from "node:fs";
import path from "node:path";
import { digest } from "../storage/content-identity.mjs";
import { atomicWrite, ContentStore } from "../storage/store.mjs";
import { ioConcurrency, mapPool } from "../../scripts/config/hardware.mjs";
import { randomUUID } from "node:crypto";
import {
  composeOutputManifests,
  outputManifestParts,
  outputManifestRecord,
  outputManifestEntries,
  rememberVerifiedOutputPart,
} from "./output-manifest.mjs";
import { fileStamp, stableTimestamp } from "../storage/dependencies/file-stamp.mjs";
import { withDiagnosticContext } from "../execution/diagnostics.mjs";
import { fileDigest } from "../storage/dependencies/file-digest.mjs";
import { deferMaintenance } from "../authoring/maintenance-task.mjs";
import { queueReceiptPartRetirements } from "./receipts/receipt-part-maintenance.mjs";
import {
  mirrorOutputReceipt,
  outputReceiptPath,
  readOutputReceiptRoot,
  receiptPartNames,
  receiptProducerOwners,
} from "./output-receipt.mjs";

async function realDirectory(dir, create, message) {
  try {
    if (!(await lstat(dir)).isDirectory()) throw Error(`${message}: ${dir}`);
    return false;
  } catch (error) {
    if (!create || error.code !== "ENOENT") throw error;
    await mkdir(dir);
    return true;
  }
}
// One commit checks each parent once; its concurrent writes share the check.
function checkedDirectory(dir, create, message, parents) {
  if (!parents) return realDirectory(dir, create, message);
  let pending = parents.get(dir);
  if (!pending) parents.set(dir, (pending = realDirectory(dir, create, message)));
  return pending;
}
/** True when this call (or its commit) created a parent: nothing can be there yet. */
async function safeParents(root, relative, parents = null) {
  await checkedDirectory(root, false, "output root is not a real directory", parents);
  let dir = root,
    created = false;
  for (const segment of relative.split("/").slice(0, -1)) {
    dir = path.join(dir, segment);
    if (await checkedDirectory(dir, true, "output parent is not a real directory", parents)) created = true;
  }
  return created;
}
// A cold commit touches about 10^5 files, each a few dependent syscalls.
// After a failure no further item starts, and every started one settles
// before the error reaches the caller's rollback.
async function eachBounded(items, visit) {
  let next = 0,
    failed = false,
    failure;
  const lane = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        await visit(items[index], index);
      } catch (error) {
        if (!failed) [failed, failure] = [true, error];
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ioConcurrency(items.length), items.length) }, lane));
  if (failed) throw failure;
}
// Observations belong to the bytes actually read, not a later directory scan.
const partEvidence = new Map();
// Receipt generations share content-named parts. Do not deserialize the
// unchanged 100+ MiB inventory again for every one-document transaction.
// Reuse is resident-only, byte-budgeted, and bound to the authenticated inode;
// a full audit still reads and hashes each part through the ordinary path.
const parsedParts = new Map();
let parsedPartBytes = 0;
const dropParsedPart = (file) => {
  const known = parsedParts.get(file);
  if (known) {
    parsedPartBytes -= known.bytes;
    parsedParts.delete(file);
  }
};
const retainParsedPart = (file, value, proof, bytes) => {
  dropParsedPart(file);
  if (bytes > 160 * 2 ** 20) return;
  parsedParts.set(file, { value, proof: { ...proof }, bytes });
  parsedPartBytes += bytes;
  while (parsedParts.size > 1024 || parsedPartBytes > 160 * 2 ** 20)
    dropParsedPart(parsedParts.keys().next().value);
};
async function receiptBytes(file, observations) {
  if (!observations) return readFile(file);
  const before = await lstat(file, { bigint: true });
  const bytes = await readFile(file);
  const after = await lstat(file, { bigint: true });
  const stamp = fileStamp(after);
  if (!before.isFile() || !after.isFile() || fileStamp(before) !== stamp) observations.valid = false;
  else
    observations.set(file, {
      stamp,
      digest: digest(bytes),
      stable: stableTimestamp(before) && stableTimestamp(after),
    });
  return bytes;
}
async function evidenceMatches(file, proof) {
  if (!proof) return false;
  const before = await lstat(file, { bigint: true }).catch((error) =>
    error.code === "ENOENT" ? null : Promise.reject(error),
  );
  if (!before?.isFile() || fileStamp(before) !== proof.stamp) return false;
  if (proof.stable) return true;
  const bytes = await readFile(file).catch((error) =>
    error.code === "ENOENT" ? null : Promise.reject(error),
  );
  if (!bytes || digest(bytes) !== proof.digest) return false;
  const after = await lstat(file, { bigint: true }).catch((error) =>
    error.code === "ENOENT" ? null : Promise.reject(error),
  );
  if (!after?.isFile() || fileStamp(after) !== proof.stamp) return false;
  // A proof established inside the timestamp race window must be read again
  // after that window; elapsed time alone cannot certify the older bytes.
  proof.stable = stableTimestamp(before) && stableTimestamp(after);
  return true;
}
const receiptPartSets = new Map();
function rememberReceiptParts(file, state, observations) {
  const value = {
    generation: state.generation,
    parts: receiptPartNames(state),
    ...(observations ? { observations } : {}),
  };
  receiptPartSets.delete(file);
  if (receiptPartSets.size >= 128) receiptPartSets.delete(receiptPartSets.keys().next().value);
  receiptPartSets.set(file, value);
  return value;
}
export async function readState(
  file,
  { partitionedStats = false, observations, ownershipOnly = false } = {},
) {
  let state;
  // Writable derived projections preserve the complete serialized closure,
  // while establishing observations only for parts they actually consume.
  const writable = !ownershipOnly || ownershipOnly === "derived";
  const scope = observations ?? (writable ? new Map() : undefined);
  try {
    state = JSON.parse((await receiptBytes(file, scope)).toString("utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (state && typeof state === "object") {
    const parts = writable ? rememberReceiptParts(file, state) : null;
    const joined = await joinReceiptParts(
      file,
      state,
      partitionedStats,
      scope,
      ownershipOnly,
      Boolean(observations),
    );
    if (parts && scope.valid !== false) parts.observations = scope;
    return joined;
  }
  return state;
}

/** The output-maintenance consumer needs the committed ownership closure,
 * never document receipts, symbol planning metadata or inode observations.
 * Project the same receipt before loading its independently named parts. */
export async function readOutputReceipt(file) {
  let state;
  try {
    state = JSON.parse((await receiptBytes(file)).toString("utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (
    !state ||
    typeof state.generation !== "string" ||
    !state.root ||
    (typeof state.root.outputs !== "object" && state.root.outputsParts === undefined)
  )
    throw Error("invalid committed output receipt");
  rememberReceiptParts(file, state);
  const outputOwner = (owner) =>
    Object.fromEntries(
      ["outputs", "outputsParts"].filter((key) => Object.hasOwn(owner, key)).map((key) => [key, owner[key]]),
    );
  return joinReceiptParts(file, {
    generation: state.generation,
    root: outputOwner(state.root),
    collections: Object.fromEntries(
      Object.entries(state.collections ?? {}).map(([name, owner]) => [name, outputOwner(owner)]),
    ),
  });
}

// Planning records, persistent stat nodes and immutable output leaves live
// beside the accepted pointer as content-named parts. Edits replace only the
// changed producer values; readers authenticate the parts they actually use.
const partsDirectory = (file) => file + ".parts";
const partNames = new WeakMap();
const setOwn = (object, key, value) =>
  key === "__proto__"
    ? Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true })
    : (object[key] = value);
async function readPart(file, name, observations, cacheParsed = Boolean(observations)) {
  if (!/^[a-f0-9]{64}\.json$/.test(name)) throw Error(`invalid receipt part: ${name}`);
  try {
    const target = path.join(partsDirectory(file), name);
    const known = cacheParsed && observations && parsedParts.get(target);
    if (known && (await evidenceMatches(target, known.proof))) {
      observations.set(target, { ...known.proof });
      partEvidence.set(target, observations.get(target));
      // LRU order, without rebuilding or copying the immutable JSON value.
      parsedParts.delete(target);
      parsedParts.set(target, known);
      return known.value;
    }
    if (known) dropParsedPart(target);
    // Bind cold reads to the same inode evidence as resident reads. A later
    // write can reuse this immutable part without rescanning its directory.
    const evidence = observations ?? new Map();
    const bytes = await receiptBytes(target, evidence);
    if (digest(bytes) + ".json" !== name || !isUtf8(bytes)) throw Error("corrupt receipt part: " + name);
    if (evidence.has(target)) {
      if (partEvidence.size >= 4096) partEvidence.clear();
      partEvidence.set(target, evidence.get(target));
    }
    const value = JSON.parse(bytes.toString("utf8"));
    if (value && typeof value === "object") {
      Object.freeze(value);
      rememberVerifiedOutputPart(value, name.slice(0, -5));
    }
    if (observations?.has(target)) {
      if (partEvidence.size >= 4096) partEvidence.clear();
      partEvidence.set(target, observations.get(target));
      Object.freeze(value);
      if (cacheParsed) retainParsedPart(target, value, observations.get(target), bytes.length);
    }
    return value;
  } catch (error) {
    if (error.code === "ENOENT") throw Error(`missing receipt part: ${name}`, { cause: error });
    throw error;
  }
}
async function joinReceiptParts(
  file,
  state,
  partitionedStats,
  observations,
  ownershipOnly,
  cacheParsed = Boolean(observations),
) {
  const loads = [];
  const loadPart = (name) => readPart(file, name, observations, cacheParsed);
  await joinReceiptMetadata(state, loadPart, ownershipOnly);
  if (ownershipOnly === "inputs") {
    delete state.root;
    delete state.collections;
    delete state.stats;
    delete state.statsParts;
    delete state.statsLayout;
    return state;
  }
  // Publishers consume collection ownership, never compiler observation stamps
  // or per-document planning. Missing private cache parts cannot invalidate a
  // successful delivery, but every consumed output part remains authenticated.
  if (ownershipOnly && ownershipOnly !== "derived") {
    delete state.stats;
    delete state.statsParts;
    delete state.statsLayout;
  }
  if (Array.isArray(state.statsParts)) {
    const names = state.statsParts;
    const layout = state.statsLayout;
    delete state.statsParts;
    delete state.statsLayout;
    loads.push(
      readReceiptStats(names, layout, loadPart, {
        concurrency: ioConcurrency(names.length),
      }).then((stats) => {
        state.stats = stats;
      }),
    );
  }
  const loaded = new Map();
  const loadManifest = (name) => {
    if (!loaded.has(name))
      loaded.set(
        name,
        loadPart(name).then((value) => {
          Object.freeze(value);
          partNames.set(value, name);
          return value;
        }),
      );
    return loaded.get(name);
  };
  const joinOutputs = (owner, field) => {
    const descriptor = owner[field + "Parts"];
    if (descriptor === undefined) {
      // Output maps are replaced by producers, never edited in place. Keep
      // legacy inline maps as immutable leaves too, so a later composition
      // shares their identity with the document receipt.
      if (owner[field] && typeof owner[field] === "object") Object.freeze(owner[field]);
      return;
    }
    if (descriptor?.version !== 1 || !Array.isArray(descriptor.parts) || Object.hasOwn(owner, field))
      throw Error("invalid output manifest parts");
    delete owner[field + "Parts"];
    loads.push(
      Promise.all(
        descriptor.parts.map((part) =>
          typeof part === "string" ? loadManifest(part) : Promise.resolve(part),
        ),
      ).then((parts) => {
        const manifest = composeOutputManifests(...parts);
        owner[field] = parts.length === 1 && Object.isFrozen(parts[0]) ? parts[0] : manifest;
      }),
    );
  };
  if (state.root) joinOutputs(state.root, "outputs");
  const producers = receiptProducerOwners(state.root);
  if (producers !== null) {
    for (const owner of Object.values(producers)) joinOutputs(owner, "outputs");
  }
  for (const minimap of Object.values(state.minimap ?? {})) joinOutputs(minimap, "outputs");
  if (ownershipOnly === "root") delete state.collections;
  for (const collection of Object.values(state.collections ?? {})) {
    if (ownershipOnly && ownershipOnly !== "derived" && collection && typeof collection === "object") {
      if (ownershipOnly === "publication" && collection.docs) {
        collection.docs = Object.fromEntries(
          Object.entries(collection.docs).map(([id, document]) => [
            id,
            {
              sourceHash: document.sourceHash,
              sourceStatus: document.sourceStatus,
              quality: document.quality,
            },
          ]),
        );
      } else delete collection.docs;
      delete collection.symbolRootOutputs;
      delete collection.symbolRootOutputsPart;
    }
    const name = collection?.symbolRootOutputsPart;
    if (ownershipOnly !== "derived" && typeof name === "string") {
      delete collection.symbolRootOutputsPart;
      loads.push(
        loadManifest(name).then((value) => {
          collection.symbolRootOutputs = value;
        }),
      );
    }
    joinOutputs(collection, "outputs");
    if (ownershipOnly !== "derived")
      for (const doc of Object.values(collection.docs ?? {})) {
        joinOutputs(doc, "outputs");
        joinOutputs(doc, "symbolOutputs");
      }
  }
  await Promise.all(loads);
  if (producers !== null) {
    state.root.producerOutputs = Object.fromEntries(
      Object.entries(producers).map(([name, owner]) => [name, owner.outputs]),
    );
    delete state.root.producerOutputsParts;
  }
  return state;
}
async function splitReceiptParts(
  file,
  state,
  threshold,
  manifestThreshold,
  observations,
  forceParts = false,
  sourceObservations,
) {
  const directory = partsDirectory(file);
  // Only actual part consumers establish existence/content evidence. Historical
  // directory membership is maintenance work, never an input to serialization.
  const verified = new Map(),
    pendingParts = new Map();
  const writePart = async (value, name) => {
    let json;
    if (!name) {
      json = JSON.stringify(value);
      name = digest(json) + ".json";
    }
    const target = path.join(directory, name);
    let pending = pendingParts.get(target);
    if (pending) return pending;
    pending = (async () => {
      let proof = verified.get(target);
      if (!proof && !forceParts) {
        // Current-generation evidence survives eviction of the global cache;
        // a matching content name still needs exact file evidence below.
        const known = sourceObservations?.get(target) ?? partEvidence.get(target);
        if (known?.digest === name.slice(0, -5) && (await evidenceMatches(target, known))) proof = known;
        else {
          const evidence = new Map();
          const bytes = await receiptBytes(target, evidence).catch((error) => {
            if (error.code !== "ENOENT") throw error;
            return null;
          });
          if (bytes && digest(bytes) + ".json" === name) proof = evidence.get(target);
        }
      }
      if (!proof || forceParts) {
        json ??= JSON.stringify(value);
        if (digest(json) + ".json" !== name) throw Error("changed immutable receipt part");
        await atomicWrite(target, json);
        proof = {
          stamp: fileStamp(await lstat(target, { bigint: true })),
          digest: name.slice(0, -5),
          stable: false,
        };
      }
      verified.set(target, proof);
      if (partEvidence.size >= 4096) partEvidence.clear();
      partEvidence.set(target, proof);
      observations?.set(target, proof);
      return name;
    })();
    pendingParts.set(target, pending);
    return pending;
  };
  const persisted = { ...state };
  if (state.stats && typeof state.stats === "object" && receiptStatsSize(state.stats) > threshold) {
    const stats = await writeReceiptStats(state.stats, writePart, {
      reuseParts: receiptPartSets.get(file)?.parts,
      forceParts,
      concurrency: ioConcurrency(receiptStatsSize(state.stats)),
    });
    delete persisted.stats;
    Object.assign(persisted, stats);
  }
  // Owners are independent, but each walks its leaves in declared order.
  // One IO envelope overlaps their immutable-part observations; shared leaves
  // join the same pending write instead of repeating checks in nested pools.
  const outputJobs = [];
  const splitOutputs = (owner, copy, field, leafThreshold = manifestThreshold) => {
    const value = owner?.[field];
    if (!value || typeof value !== "object") return;
    const parts = outputManifestParts.get(value) ?? [value];
    if (!parts.some((part) => partNames.has(part) || Object.keys(part).length > leafThreshold)) return;
    outputJobs.push(async () => {
      const references = [];
      for (const part of parts) {
        let name = partNames.get(part);
        if (name || Object.keys(part).length > leafThreshold) {
          name = await writePart(part, name);
          if (Object.isFrozen(part)) partNames.set(part, name);
          references.push(name);
        } else references.push(part);
      }
      return { copy, field, references };
    });
  };
  const flushOutputJobs = async () => {
    const jobs = outputJobs.splice(0);
    const results = await mapBoundedIO(jobs, ioConcurrency(jobs.length), (run) => run());
    // Property order participates in the metadata part digest. Apply completed
    // descriptors in producer order rather than filesystem completion order.
    for (const { copy, field, references } of results) {
      delete copy[field];
      copy[field + "Parts"] = { version: 1, parts: references };
    }
  };
  // Address every minimap page leaf before the aggregate owners, including small pages.
  if (state.minimap) {
    persisted.minimap = {};
    for (const [page, record] of Object.entries(state.minimap)) {
      const copy = { ...record };
      await splitOutputs(record, copy, "outputs", 0);
      setOwn(persisted.minimap, page, copy);
    }
  }
  await flushOutputJobs();
  if (state.collections && typeof state.collections === "object") {
    persisted.collections = { ...state.collections };
    for (const [id, collection] of Object.entries(state.collections)) {
      const copy = { ...collection };
      persisted.collections[id] = copy;
      const value = collection?.symbolRootOutputs;
      if (!state[DERIVED_RECEIPT] && value && typeof value === "object") {
        let name = partNames.get(value);
        if (name || Object.keys(value).length > manifestThreshold) {
          name = await writePart(value, name);
          if (Object.isFrozen(value)) partNames.set(value, name);
          delete copy.symbolRootOutputs;
          copy.symbolRootOutputsPart = name;
        }
      }
      if (!state[DERIVED_RECEIPT] && collection.docs) {
        copy.docs = { ...collection.docs };
        for (const [name, doc] of Object.entries(collection.docs)) {
          const document = { ...doc };
          copy.docs[name] = document;
          await splitOutputs(doc, document, "outputs");
          await splitOutputs(doc, document, "symbolOutputs");
        }
      }
      // Shared frozen leaves have one address across document and collection
      // receipts. Editing one document never serializes unchanged giant maps.
      await splitOutputs(collection, copy, "outputs");
    }
  }
  if (state.root) {
    persisted.root = { ...state.root };
    await splitOutputs(state.root, persisted.root, "outputs");
    if (state.root.producerOutputs) {
      const producers = {};
      for (const [name, outputs] of Object.entries(state.root.producerOutputs)) {
        const owner = { outputs };
        const copy = { ...owner };
        setOwn(producers, name, copy);
        await splitOutputs(owner, copy, "outputs");
      }
      delete persisted.root.producerOutputs;
      persisted.root.producerOutputsParts = { version: 1, producers };
    }
  }
  await flushOutputJobs();
  await splitReceiptMetadata(state, persisted, writePart, (docs) =>
    receiptPartNames({ collections: { planning: { docs } } }),
  );
  return { persisted };
}

// Reuse both adopted and freshly written receipts only while every observed
// inode still matches. Reading an unchanged receipt must not require a write
// before its parsed state can be retained. Parts remain independently checked.
const residentReceipts = new Map();
export async function readReceipt(file, { resident = false, ownershipOnly = false } = {}) {
  // Never cache a projected receipt as a complete compiler checkpoint.
  if (ownershipOnly) return readState(file, { ownershipOnly });
  const kept = residentReceipts.get(file);
  if (resident && kept) {
    const matches = await mapBoundedIO(
      [...kept.observations],
      ioConcurrency(kept.observations.size),
      ([name, stamp]) => evidenceMatches(name, stamp),
    );
    if (matches.every(Boolean)) return kept.state;
  }
  residentReceipts.delete(file);
  if (!resident) return readState(file);
  const observations = new Map();
  const state = await readState(file, { partitionedStats: true, observations });
  if (state && observations.valid !== false) residentReceipts.set(file, { observations, state });
  return state;
}
export async function writeReceipt(
  file,
  state,
  {
    resident = false,
    partThreshold = 4096,
    manifestPartThreshold = Math.min(partThreshold, 128),
    forceParts = false,
    outputRoot,
    outputQueueFile,
    outputs,
  } = {},
) {
  const previousObservations = residentReceipts.get(file)?.observations;
  residentReceipts.delete(file);
  // Preserve write witnesses for subsequent nonresident page transactions.
  const observations = new Map();
  let prior = receiptPartSets.get(file);
  if (!prior) {
    const bytes = await readFile(file).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (bytes) prior = rememberReceiptParts(file, JSON.parse(bytes));
  }
  const { persisted } = await splitReceiptParts(
    file,
    state,
    partThreshold,
    manifestPartThreshold,
    observations,
    forceParts,
    prior?.observations ?? previousObservations,
  );
  const encoded = JSON.stringify(persisted);
  // Reused radix subtrees are not visited by writePart. Keep every declared
  // stat node in the new generation's validation scope, without re-reading
  // the full tree on each page commit. Only missing evidence needs IO.
  const missing = [];
  for (const name of persisted.statsParts ?? []) {
    const target = path.join(partsDirectory(file), name);
    if (observations.has(target)) continue;
    const proof =
      prior?.observations?.get(target) ?? previousObservations?.get(target) ?? partEvidence.get(target);
    if (proof?.digest === name.slice(0, -5)) observations.set(target, { ...proof });
    else missing.push(name);
  }
  await mapBoundedIO(missing, ioConcurrency(missing.length), (name) =>
    readPart(file, name, observations, resident),
  );
  await queueReceiptPartRetirements(file, {
    generation: state.generation ?? digest(encoded),
    previousGeneration: prior?.generation,
    previous: prior?.parts ?? new Set(),
    current: receiptPartNames(persisted),
  });
  // An observation-only pass can serialize exactly the accepted header again.
  // Keep its inode witness when the current regular file has identical bytes;
  // all part verification, retirement intent and output mirroring still run.
  let sameHeader = false;
  if (!forceParts) {
    try {
      const before = await lstat(file, { bigint: true });
      if (before.isFile()) {
        const current = await readFile(file),
          after = await lstat(file, { bigint: true });
        sameHeader =
          after.isFile() && fileStamp(before) === fileStamp(after) && current.equals(Buffer.from(encoded));
      }
    } catch {
      /* A failed optional comparison retains the original atomic write. */
    }
  }
  if (!sameHeader) await atomicWrite(file, encoded);
  rememberReceiptParts(file, persisted, observations);
  if (outputRoot)
    await mirrorOutputReceipt({ root: outputRoot, file, current: outputs ?? {}, queueFile: outputQueueFile });
  if (resident && !state[DERIVED_RECEIPT]) {
    observations.set(file, {
      stamp: fileStamp(await lstat(file, { bigint: true })),
      digest: digest(encoded),
      stable: false,
    });
    if (observations.valid !== false) residentReceipts.set(file, { observations, state });
  }
  // The retirement intent is durable before the accepted pointer. The bounded
  // maintenance consumer checks the newest pointer under the producer lock.
}
/** Cache metadata can be reconstructed from the dist copy of this exact
 * receipt schema. Restoring parts is explicit cold work, never a hot scan. */
export async function readRecoverableReceipt(file, root, options = {}) {
  let state, failure;
  try {
    state = await readReceipt(file, options);
  } catch (error) {
    failure = error;
  }
  if (state) return state;
  const mirror = await readOutputReceiptRoot(root);
  if (!mirror) {
    if (failure) throw failure;
    return null;
  }
  // Restoring to another part directory needs every source value available for
  // forceParts. This exceptional path uses the existing full restoration;
  // ordinary same-file derived reads/writes never open planning metadata.
  const recovered = await readReceipt(
    outputReceiptPath(root),
    options.ownershipOnly === "derived" ? { ...options, ownershipOnly: false } : options,
  );
  await writeReceipt(file, recovered, { ...options, forceParts: true });
  return recovered;
}
export async function restoreFile(root, relative, hash, store, mode, parents = null, verify = true) {
  const file = outputPath(root, relative);
  await safeParents(root, relative, parents);
  if (hash === null) {
    await rm(file, { force: true });
    return;
  }
  if (typeof store.copyTo === "function") {
    if (!(await store.copyTo(hash, file, mode, { verify })))
      throw Error("missing/corrupt transaction blob: " + relative);
  } else {
    const bytes = await store.get(hash);
    if (!bytes) throw Error("missing/corrupt transaction blob: " + relative);
    await atomicWrite(file, bytes);
    if (mode !== undefined) await chmod(file, mode);
  }
}
export async function recoverTransaction({ root, stateFile, store }) {
  const journalFile = stateFile + ".journal";
  const journal = await readState(journalFile);
  if (!journal) return;
  const rollbackStore = journal.rollbackStore === 1 ? new ContentStore(journalFile + ".rollback") : store;
  let committed, failure;
  try {
    committed = await readState(stateFile);
  } catch (error) {
    failure = error;
  }
  if (journal.outputReceipt && committed?.transaction !== journal.transaction) {
    const mirror = await readOutputReceiptRoot(root);
    if (mirror && (!committed || mirror.value.transaction === journal.transaction)) {
      committed = await readReceipt(outputReceiptPath(root));
      await writeReceipt(stateFile, committed, { forceParts: true });
      failure = null;
    }
  }
  if (failure) throw failure;
  if (!journal.transaction || committed?.transaction !== journal.transaction) {
    for (const [relative, hash] of Object.entries(journal.before))
      await restoreFile(root, relative, hash, rollbackStore, journal.beforeModes?.[relative]);
  } else if (journal.outputReceipt) {
    await mirrorOutputReceipt({
      root,
      file: stateFile,
      queueFile: path.join(path.dirname(stateFile), "output-gc-queue.json"),
      current: composeOutputManifests(
        committed.root?.outputs ?? {},
        ...Object.values(committed.collections ?? {}).map((c) => c.outputs),
      ),
    });
  }
  await rm(journalFile);
  if (journal.rollbackStore === 1) await rm(journalFile + ".rollback", { recursive: true, force: true });
}
/** Caller holds the output lock. Resources precede pages; catalogs commit last. */
const cleanStats = new WeakMap();
const statKeys = (stats) => (receiptStatsParts(stats) ?? [stats]).flatMap(Object.keys);
const hasCleanStats = (stats) => {
  const proof = cleanStats.get(stats),
    revision = receiptStatsMembershipRevision(stats);
  return revision !== undefined && proof?.revision === revision;
};
const markCleanStats = (stats, outputs) =>
  cleanStats.set(stats, {
    revision: receiptStatsMembershipRevision(stats),
    outputs,
  });
/** Enumerate on an untrusted receipt, then reuse its membership proof while
 * both the immutable output manifest and the stat key set are unchanged. */
export function pruneOutputStats(stats, outputs) {
  if (!stats) return [];
  if (hasCleanStats(stats) && cleanStats.get(stats).outputs === outputs) return [];
  const live = outputManifestRecord(outputs);
  const retired = statKeys(stats).filter((file) => !Object.hasOwn(live, file));
  for (const file of retired) delete stats[file];
  markCleanStats(stats, outputs);
  return retired;
}
export function commitOutputs(options) {
  return withTask(
    { action: "执行产物事务", actionId: "outputs.commit", object: options.root, capability: "aggregate" },
    () => commitOutputsCore(options),
  );
}
async function commitOutputsCore(options) {
  const { publicationPlan, updates, store, signal } = options;
  const publicationWorkers =
    publicationPlan &&
    store.constructor === ContentStore &&
    store.get === ContentStore.prototype.get &&
    store.copyTo === ContentStore.prototype.copyTo &&
    store.file === ContentStore.prototype.file
      ? publicationWorkerCount(
          publicationPlan,
          Object.keys(updates).length,
          process.env.AIRI_COMPILER_PUBLICATION_WORKERS === undefined
            ? undefined
            : Number(process.env.AIRI_COMPILER_PUBLICATION_WORKERS),
        )
      : 0;
  const pool = publicationWorkers ? new PublicationPool({ workers: publicationWorkers, signal }) : null;
  let phase;
  const nextPhase = (action, reason) => {
    phase?.end();
    if (!progressEnabled()) return;
    phase = task(action, {
      kind: "phase",
      action,
      object: options.root,
      capability: reason ? "opaque" : "aggregate",
      reason,
    });
    setObservationPhase(phase);
  };
  try {
    nextPhase("固定事务前代引用");
    return await commitOutputsWithPool(options, pool, publicationWorkers, nextPhase);
  } catch (error) {
    phase?.end(error?.name === "AbortError" ? "cancelled" : "failed");
    throw error;
  } finally {
    // An abort during inspection precedes the journal and its rollback scope.
    phase?.end();
    setObservationPhase(undefined);
    await pool?.close();
  }
}
// Addressed releases share the same immutable ownership rule as blob leaves.
// This only admits inspection; backup still authenticates the visible bytes.
function immutableOutputAddress(relative, hash) {
  if (!isCompilerResource(relative) || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return false;
  const name = path.basename(relative);
  return name.startsWith(hash + ".") || name === `search-release-${hash}.json`;
}
async function commitOutputsWithPool(
  {
    root,
    stateFile,
    store,
    previous,
    next,
    updates,
    deletions = [],
    commitLast = [],
    liveOutputs,
    retiredOutputs,
    previousOutputs,
    fault = () => {},
    signal,
    resident = false,
    onTiming,
    removeJournal = rm,
    outputReceipt = false,
    verifyRollback = false,
  },
  pool,
  publicationWorkers,
  nextPhase,
) {
  let checkpoint = performance.now();
  const mark = (phase) => {
    const now = performance.now();
    try {
      onTiming?.(phase, now - checkpoint);
    } catch (error) {
      console.warn(`[transaction:timing] ${error.message}`);
    }
    checkpoint = now;
  };
  signal?.throwIfAborted();
  await mkdir(root, { recursive: true });
  const journalFile = stateFile + ".journal";
  await rm(journalFile + ".rollback", { recursive: true, force: true });
  const rollbackStore = new ContentStore(journalFile + ".rollback");
  let rollbackReferences = 0,
    rollbackBackups = 0;
  const before = {};
  const beforeModes = {};
  const parents = new Map();
  const touched = [...new Set([...Object.keys(updates), ...deletions])];
  const priorOutputs =
    previousOutputs ??
    composeOutputManifests(
      previous?.root?.outputs ?? {},
      ...Object.values(previous?.collections ?? {}).map((collection) => collection.outputs),
    );
  const rollbackObjects = new Map();
  let rollbackBytes = 0;
  const rollbackObject = (hash) => {
    if (!rollbackObjects.has(hash))
      rollbackObjects.set(
        hash,
        verifyRollback
          ? store.get(hash).then((bytes) => {
              rollbackBytes += bytes?.length ?? 0;
              return bytes;
            })
          : lstat(store.file(hash))
              .then((info) => info.isFile())
              .catch((error) => {
                if (error.code === "ENOENT") return false;
                throw error;
              }),
      );
    return rollbackObjects.get(hash);
  };
  const backup = async (relative, info, hash) => {
    const file = outputPath(root, relative);
    if (info && hash === null) {
      const expected = updates[relative];
      // Re-adopt exact immutable bytes left by deferred retirement. Their
      // observed bytes remain the rollback identity for this transaction.
      if (immutableOutputAddress(relative, expected) && digest(await readFile(file)) === expected)
        hash = expected;
      else throw Error(`output collision outside the committed manifest: ${relative}`);
    }
    let repairedRollback = false;
    if (hash !== null && !(await rollbackObject(hash))) {
      // Repair a lost/corrupt rollback object from its still-visible file before
      // admitting any mutation. Recovery never depends on overwritten bytes.
      const bytes = info && (await readFile(file));
      if (!bytes || digest(bytes) !== hash) throw Error(`rollback object is unavailable: ${relative}`);
      await store.put(bytes);
      rollbackBackups++;
      repairedRollback = true;
    }
    if (hash !== null) {
      await mkdir(path.dirname(rollbackStore.file(hash)), { recursive: true });
      await rollbackStore.adopt(hash, store.file(hash));
      if (!repairedRollback) rollbackReferences++;
    }
    before[relative] = hash;
    if (hash !== null)
      beforeModes[relative] = previous?.modes?.[relative] ?? (info ? info.mode & 0o777 : 0o644);
  };
  if (pool) {
    // Parent identity is shared by every target in that directory. Inspect
    // every target even in newly created parents, retaining collision checks.
    const directories = [
      ...new Set(
        touched.map((relative) => {
          outputPath(root, relative);
          return path.posix.dirname(relative);
        }),
      ),
    ];
    await eachBounded(directories, (directory) => {
      signal?.throwIfAborted();
      return safeParents(root, directory === "." ? ".parent-check" : directory + "/.parent-check", parents);
    });
    await pool.run(
      touched.map((relative) => ({
        relative,
        target: outputPath(root, relative),
        owned:
          (priorOutputs[relative] ?? null) !== null || immutableOutputAddress(relative, updates[relative]),
      })),
      ({ relative }, _index, info) => {
        const hash = priorOutputs[relative] ?? null;
        if (hash === null && !info) {
          before[relative] = null;
          return;
        }
        return backup(relative, info, hash);
      },
      { operation: "inspect" },
    );
  } else {
    await eachBounded(touched, async (relative) => {
      signal?.throwIfAborted();
      const file = outputPath(root, relative);
      await safeParents(root, relative, parents);
      const info = await lstat(file).catch((error) =>
        error.code === "ENOENT" ? null : Promise.reject(error),
      );
      if (info && !info.isFile()) throw Error(`refusing non-file output: ${relative}`);
      const hash = priorOutputs[relative] ?? null;
      await backup(relative, info, hash);
    });
  }
  mark("backup");
  nextPhase("写入事务日志", "日志编码与原子写入是单次操作，没有内部完成量");
  const transaction = randomUUID();
  signal?.throwIfAborted();
  await atomicWrite(
    journalFile,
    JSON.stringify({
      generation: next.generation,
      previousGeneration: previous?.generation ?? null,
      transaction,
      before,
      beforeModes,
      rollbackStore: 1,
      ...(outputReceipt ? { outputReceipt: true } : {}),
    }),
  );
  mark("journal");
  nextPhase("发布提交产物");
  try {
    const order = (relative) =>
      /(?:^|\/)(?:search-release-)?[a-f0-9]{64}\.(?:bin|json|css|js)$/.test(relative)
        ? 0
        : /(?:^|\/)symbol-resources(?:\.batch-[a-f0-9]{64})?\.js$/u.test(relative)
          ? 2
          : relative.endsWith(".html")
            ? 1
            : relative.endsWith(".json")
              ? relative.includes("/")
                ? 2
                : 3
              : 0;
    // Each class completes before the next starts; within one, order is free.
    // Explicit pointers share this journal, each behind its own barrier.
    const terminal = [...new Set(commitLast)].filter((relative) => Object.hasOwn(updates, relative));
    const terminalSet = new Set(terminal),
      classes = [];
    for (const relative of Object.keys(updates))
      if (!terminalSet.has(relative)) (classes[order(relative)] ??= []).push(relative);
    const groups = [...classes.filter(Boolean), ...terminal.map((relative) => [relative])];
    let publicationWorkerFiles = 0,
      publicationSerialFiles = 0;
    let stats = previous?.stats ? forkReceiptStats(previous.stats) : Object.create(null);
    for (const group of groups) {
      if (pool) {
        // All parents were checked during backup, before the journal. A
        // group barrier preserves resources -> pages -> catalog publication.
        const rows = group.map((relative) => ({
          relative,
          source: store.file(updates[relative]),
          target: outputPath(root, relative),
          hash: updates[relative],
          verify: verifyRollback,
          observe: true,
          mode: next.modes?.[relative] ?? beforeModes[relative] ?? 0o666 & ~process.umask(),
        }));
        publicationWorkerFiles += await pool.run(rows, ({ relative }, _index, observation) => {
          stats[relative] = observation;
          return fault(relative);
        });
      } else {
        await eachBounded(group, async (relative) => {
          signal?.throwIfAborted();
          await restoreFile(
            root,
            relative,
            updates[relative],
            store,
            next.modes?.[relative] ?? beforeModes[relative],
            parents,
            verifyRollback,
          );
          publicationSerialFiles++;
          await fault(relative);
        });
      }
    }
    await eachBounded(deletions, async (relative) => {
      signal?.throwIfAborted();
      await restoreFile(root, relative, null, store, undefined, parents);
    });
    mark("publish");
    nextPhase("核验已提交产物身份");
    if (pool) await pool.close();
    // Publishing workers already observed the final renamed inode. Only the
    // portable writer needs a separate observation pass.
    const written = pool ? [] : Object.keys(updates);
    const observed = new Array(written.length);
    await eachBounded(written, async (relative, index) => {
      observed[index] = await lstat(outputPath(root, relative), { bigint: true });
    });
    for (const [index, relative] of written.entries()) {
      const info = observed[index];
      stats[relative] = { stamp: fileStamp(info), stable: stableTimestamp(info) };
    }
    for (const relative of deletions) delete stats[relative];
    if (liveOutputs) {
      if (retiredOutputs && hasCleanStats(previous?.stats)) {
        for (const relative of retiredOutputs) delete stats[relative];
      } else {
        const live = new Set(Object.keys(outputManifestRecord(liveOutputs)));
        for (const relative of statKeys(stats)) if (!live.has(relative)) delete stats[relative];
      }
    }
    // Bulk observations from the first generation have no tree to preserve.
    // Build their persistent directory once, after collection and pruning.
    if (!previous?.stats) stats = forkReceiptStats(stats);
    if (liveOutputs) markCleanStats(stats, liveOutputs);
    next.stats = stats;
    next.transaction = transaction;
    mark("stats");
    nextPhase("写入构建回执", "回执序列化与原子写入没有内部完成量");
    // Commit admission is the cancellation linearization boundary. A signal
    // observed earlier rolls back; one arriving after admission belongs to the
    // next generation and cannot retroactively cancel an already admitted commit.
    signal?.throwIfAborted();
    await writeReceipt(stateFile, next, {
      resident,
      ...(outputReceipt
        ? {
            outputRoot: root,
            outputQueueFile: path.join(path.dirname(stateFile), "output-gc-queue.json"),
            outputs: liveOutputs,
          }
        : {}),
    });
    mark("receipt");
    nextPhase("清理事务日志", "单次原子清理操作");
    await removeJournal(journalFile)
      .then(() => rm(journalFile + ".rollback", { recursive: true, force: true }))
      .catch((error) =>
        deferMaintenance(path.dirname(stateFile), "transaction-journal-cleanup", error, {
          generation: next.generation,
          journal: journalFile,
        }),
      );
    mark("cleanup");
    return {
      rollbackObjectsValidated: verifyRollback ? rollbackObjects.size : 0,
      rollbackBytesValidated: rollbackBytes,
      publicationWorkers,
      publicationReservedBytes: publicationWorkers * publicationWorkerBytes,
      publicationWorkerFiles,
      rollbackReferences,
      rollbackBackups,
      outputFilesWritten: publicationWorkerFiles + publicationSerialFiles,
    };
  } catch (error) {
    await pool?.close();
    await recoverTransaction({ root, stateFile, store });
    throw error;
  }
}
/** Per-output validity for a whole receipt. Each proven stable stamp costs one
 * synchronous lstat instead of a threadpool round trip; any other entry takes
 * the exact outputsValid read-and-digest path. */
export async function outputsValidEach(root, entries, stats, full = false, failures) {
  const valid = new Array(entries.length);
  const probe = batchObservation(entries.length, {
    action: "核验产物完整性",
    unit: "产物",
    name: (row) => row[0],
  });
  const finishEntry = (index) => {
    const finish = probe?.enter(entries[index], index);
    finish?.();
  };
  try {
    const slow = [];
    if (nativeStat && !full) {
      for (let offset = 0; offset < entries.length; offset += 1024) {
        const selected = [],
          records = [];
        for (let index = offset; index < Math.min(offset + 1024, entries.length); index++) {
          const relative = entries[index][0],
            known = stats?.[relative];
          const file = outputPath(root, relative);
          if (
            !known?.stable ||
            typeof known.stamp !== "string" ||
            file.includes("\0") ||
            known.stamp.includes("\0")
          ) {
            slow.push(index);
            continue;
          }
          selected.push(index);
          records.push(file, known.stamp);
        }
        if (selected.length) {
          const bytes = Buffer.from(records.join("\0") + "\0");
          if (bytes.length <= 32 * 1024 * 1024) {
            const matches = nativeStat.matching(bytes, selected.length);
            for (let i = 0; i < selected.length; i++)
              if (matches[i]) valid[selected[i]] = true;
              else slow.push(selected[i]);
          } else slow.push(...selected);
        }
        if (probe)
          for (let index = offset; index < Math.min(offset + 1024, entries.length); index++)
            if (valid[index] !== undefined) finishEntry(index);
        if ((offset + 1024) % 8192 === 0) await new Promise(setImmediate);
      }
    } else {
      for (const [index, [relative]] of entries.entries()) {
        if (index % 8192 === 8191) await new Promise(setImmediate);
        const known = stats?.[relative];
        const file = outputPath(root, relative);
        if (full || !known?.stable) {
          slow.push(index);
          continue;
        }
        const s = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!s?.isFile()) valid[index] = false;
        else if (fileStamp(s) === known.stamp) valid[index] = true;
        else slow.push(index);
        if (valid[index] !== undefined) finishEntry(index);
      }
    }
    const checked = await mapPool(slow, ioConcurrency(slow.length), (index) =>
      outputValid(root, entries[index][0], entries[index][1], stats, full, failures),
    );
    for (const [position, index] of slow.entries()) {
      valid[index] = checked[position];
      finishEntry(index);
    }
    return valid;
  } catch (error) {
    probe?.end(error);
    throw error;
  } finally {
    probe?.end();
  }
}

/** A whole receipt is valid iff each output is. Resident builds validate
 * about 10^5 unchanged outputs per run; the per-output fast path above keeps
 * that a synchronous stat sweep instead of 10^5 threadpool round trips. */
export async function outputsValid(root, outputs, stats, full = false) {
  return (await outputsValidEach(root, outputManifestEntries(outputs), stats, full)).every(Boolean);
}

/** Strict verification collects the exact first-pass reason for every damaged output. */
export async function verifyOutputs(root, outputs, stats) {
  const failures = [];
  const entries = outputManifestEntries(outputs);
  await outputsValidEach(root, entries, stats, true, failures);
  if (failures.length)
    throw new AggregateError(failures, `output verification failed: ${failures.length} outputs`);
}

async function outputValid(root, relative, hash, stats, full, failures) {
  const file = outputPath(root, relative);
  const invalid = (message, cause) => {
    if (failures)
      failures.push(
        withDiagnosticContext(new Error(message, cause ? { cause } : undefined), {
          stage: "verify",
          code: "OUTPUT_INVALID",
          file,
          hint: "用原范围重跑 make build。核对时以集合为 SCOPE，保留原输出目录并指定 BUILD_ARGS=--verify-only。",
        }),
      );
    return false;
  };
  try {
    const s = await lstat(file, { bigint: true });
    if (!s.isFile()) return invalid("产物路径不是普通文件");
    const known = stats?.[relative];
    const stamp = fileStamp(s),
      stable = stableTimestamp(s);
    if (full || !known?.stable || known.stamp !== stamp) {
      const actual = await fileDigest(file, { size: Number(s.size) });
      if (actual !== hash) return invalid(`产物摘要不匹配：期望 ${hash}，实际 ${actual}`);
      if (fileStamp(await lstat(file, { bigint: true })) !== stamp) return invalid("校验期间产物发生变化");
      if (stats) {
        stats[relative] = { stamp, stable };
        statsRevisions.set(stats, statsRevision(stats) + 1);
      }
    }
  } catch (error) {
    if (error.code === "ENOENT") return invalid("产物文件缺失", error);
    if (failures) return invalid("无法读取产物进行校验", error);
    throw withDiagnosticContext(error, { file });
  }
  return true;
}

const statsRevisions = new WeakMap();
/** Number of observations output validation has recorded into `stats`. */
export const statsRevision = (stats) => (stats ? (statsRevisions.get(stats) ?? 0) : 0);
