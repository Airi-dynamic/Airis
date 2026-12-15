/** Persistent private catalog; never changes a surviving semantic member's location. */
import { setImmediate as yieldIO } from "node:timers/promises";
import { IndexTree } from "../../index/index-tree.mjs";
import { buildColdIndexTree } from "../../index/cold-index-tree.mjs";
import { NavigationIndexTree } from "./navigation-index-read-session.mjs";
import { prepareIndexValue } from "../../../src/shared/search/index-tree.mjs";
import { nativeIndexCodec } from "../../index/index-codec.mjs";
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { validateRef } from "../navigation-protocol.mjs";
import { consumeBoundedIO } from "../../execution/resources/bounded-io.mjs";
import {
  NAVIGATION_RECORD_PROTOCOL,
  NAVIGATION_RECORD_TARGET_BYTES,
  NAVIGATION_RECORD_MAX_PACK_BYTES,
  navigationRecordLocation,
} from "../../../src/shared/navigation/navigation-record-codec.mjs";
import {
  encodeNavigationRecord,
  unwrapNavigationRecordSource,
  wrapNavigationRecordPack,
} from "./navigation-record-native-codec.mjs";
import {
  NAVIGATION_RECORD_BATCH_BYTES,
  NAVIGATION_RECORD_BATCH_MEMBERS,
} from "./navigation-record-workers.mjs";
const limits = { maxEntries: 4096, maxBytes: 256 * 1024, inlineBytes: 4096 };
const implementation = keyOf(
  NAVIGATION_RECORD_PROTOCOL,
  NAVIGATION_RECORD_TARGET_BYTES,
  limits,
  "exact-owner-groups/1",
);
const file = (hash) => `symbol-records/${hash}.js`;
const equalRef = (a, b) => a.hash === b.hash && a.data === b.data && a.bytes === b.bytes;
// Fresh catalog rows are private producer values. Project their validated
// reference and finalized location into canonical field order once; unchanged
// legacy catalog values never pass through this closed-schema encoder.
export const navigationRecordCatalogCodec = {
  ...nativeIndexCodec,
  canonical: (value) =>
    JSON.stringify({
      location: {
        bytes: value.location.bytes,
        hash: value.location.hash,
        offset: value.location.offset,
        pack: value.location.pack,
      },
      ref: { bytes: value.ref.bytes, data: value.ref.data, hash: value.ref.hash },
    }),
};
function row(input, validate) {
  const ref = validate(input.ref),
    edges = [];
  let ordered = true;
  for (const edge of input.edges ?? []) {
    const next = validate(edge);
    if (edges.length && edges.at(-1).hash >= next.hash) ordered = false;
    edges.push(next);
  }
  if (ordered) return { ref, edges };
  const distinct = new Map();
  for (const next of edges) {
    const previous = distinct.get(next.hash);
    if (previous && !equalRef(previous, next)) throw Error("Conflicting navigation DAG edge");
    distinct.set(next.hash, next);
  }
  return { ref, edges: [...distinct.values()].sort((a, b) => a.hash.localeCompare(b.hash)) };
}
export const navigationRecordCatalogTree = (store, options) =>
  new (options?.readSession ? NavigationIndexTree : IndexTree)(store, limits, options);
export async function navigationRecordLocations({ store, checkpoint, refs }) {
  if (!checkpoint || checkpoint.implementation !== implementation)
    throw Error("Incompatible navigation record catalog");
  const requested = [...refs].map(validateRef);
  const rows = await new IndexTree(store, limits).getMany(
    checkpoint.catalog,
    requested.map((ref) => ref.hash),
  );
  return new Map(
    requested.map((ref) => {
      const value = rows.get(ref.hash);
      if (!value || !equalRef(ref, value.ref))
        throw Error("Missing/conflicting navigation record identity: " + ref.hash);
      return [ref.hash, navigationRecordLocation(value.location)];
    }),
  );
}
export const navigationRecordImplementation = () => implementation;
export async function advanceNavigationRecords({
  meters,
  source,
  store,
  previous,
  members,
  added = [],
  removed = [],
  concurrency = 32,
  signal,
  external,
  locationRefs,
  reconcile,
  targetBytes = NAVIGATION_RECORD_TARGET_BYTES,
  recordWorkers,
} = {}) {
  signal?.throwIfAborted();
  if (previous && previous.implementation !== implementation)
    throw Error("Incompatible navigation record baseline");
  // Callers that only publish a few roots need not retain a second location
  // object/Map entry for every member. Default callers keep the full result.
  const requestedLocations =
    locationRefs === undefined ? undefined : [...locationRefs].map((ref) => ({ ...validateRef(ref) }));
  const tree = new IndexTree(store, limits, { concurrency }),
    inputs = new Map();
  // Cold ownership shares reference objects throughout the DAG. The first
  // synchronous admission validates each object; later edges can reuse it.
  const validated = !previous && !reconcile ? new WeakSet() : null;
  const validate = validated
    ? (ref) => {
        if (validated.has(ref)) return ref;
        validateRef(ref);
        validated.add(ref);
        return ref;
      }
    : validateRef;
  for (const input of reconcile ? members : previous ? added : (members ?? added)) {
    const value = row(input, validate),
      prior = inputs.get(value.ref.hash);
    if (prior && canonical(prior) !== canonical(value)) throw Error("Conflicting navigation DAG member");
    inputs.set(value.ref.hash, value);
  }
  for (const ref of requestedLocations ?? []) {
    const input = inputs.get(ref.hash);
    if (!input || !equalRef(input.ref, ref))
      throw Error("Missing/conflicting requested navigation record identity: " + ref.hash);
  }
  const deletions = [
    ...new Set(removed.map((value) => (typeof value === "string" ? value : validateRef(value).hash))),
  ];
  if (previous && !inputs.size && !deletions.length)
    return {
      checkpoint: previous,
      delta: { outputs: {}, retired: [] },
      work: {
        sourceObjects: 0,
        sourceBytes: 0,
        recordBytes: 0,
        packsProduced: 0,
        livePacks: Object.keys(previous.packCounts).length,
      },
      locations: new Map(),
    };
  const wanted = new Set(deletions);
  for (const value of inputs.values()) {
    wanted.add(value.ref.hash);
    for (const edge of value.edges) wanted.add(edge.hash);
  }
  const previousRows = reconcile
      ? reconcile.previousRows
      : previous?.catalog
        ? await tree.getMany(previous.catalog, wanted)
        : new Map(),
    prior = new Map(previousRows),
    locations = new Map(),
    fresh = new Map();
  // A member that moved to another owner group is now an external child.
  // Preserve its old row for retirement, but never use its old scoped location.
  for (const hash of deletions) if (!inputs.has(hash)) prior.delete(hash);
  if (external)
    for (const [hash, value] of await external(wanted)) {
      if (prior.get(hash)) throw Error("Conflicting external navigation identity");
      prior.set(hash, value);
    }
  for (const [hash, value] of prior) if (value) locations.set(hash, navigationRecordLocation(value.location));
  for (const [hash, value] of inputs) {
    const retained = prior.get(hash);
    if (retained && !equalRef(retained.ref, value.ref))
      throw Error("Conflicting retained navigation identity");
    if (!retained && !reconcile) fresh.set(hash, value);
    for (const edge of value.edges) {
      const old = prior.get(edge.hash);
      if (inputs.has(edge.hash) && !equalRef(inputs.get(edge.hash).ref, edge))
        throw Error("Conflicting new child identity");
      if (old && !equalRef(old.ref, edge)) throw Error("Conflicting retained child identity");
      if (!old && !inputs.has(edge.hash)) throw Error("Navigation DAG is not closed: " + edge.hash);
    }
  }
  const scheduled = reconcile ? inputs : fresh;
  const parallelRecords =
    recordWorkers && !previous && !reconcile && scheduled.size > NAVIGATION_RECORD_BATCH_MEMBERS;
  const ranks = parallelRecords ? new Uint32Array(scheduled.size) : null;
  let rankId = 0;
  // Stable child-before-parent order; local links can name earlier open-pack records.
  const parents = new Map(),
    waiting = new Map(),
    ordered = [],
    queue = [];
  for (const [hash, value] of [...scheduled].sort(([a], [b]) => a.localeCompare(b))) {
    if (ranks) value.rankId = rankId++;
    let count = 0;
    for (const edge of value.edges)
      if (scheduled.has(edge.hash)) {
        count++;
        const list = parents.get(edge.hash) ?? [];
        list.push(hash);
        parents.set(edge.hash, list);
      }
    waiting.set(hash, count);
    if (!count) queue.push(hash);
  }
  for (let at = 0; at < queue.length; at++) {
    const hash = queue[at];
    ordered.push(hash);
    for (const parent of parents.get(hash) ?? []) {
      if (ranks) {
        const childId = inputs.get(hash).rankId,
          parentId = inputs.get(parent).rankId;
        ranks[parentId] = Math.max(ranks[parentId], ranks[childId] + 1);
      }
      const count = waiting.get(parent) - 1;
      waiting.set(parent, count);
      if (!count) queue.push(parent);
    }
  }
  if (ordered.length !== scheduled.size) throw Error("Cyclic navigation DAG");
  const counts = { ...(previous?.packCounts ?? {}) },
    produced = {},
    mutations = [];
  let parts = [],
    drafts = [],
    size = 0,
    sourceBytes = 0,
    recordBytes = 0,
    sourceObjects = 0;
  // Reuse the already charged eight maximum pack buffers. Pending puts can
  // retain input+CAS snapshot+an existing-file verification read. The open
  // next pack stays reserved; encoding additionally owns parts+raw and a
  // conservative two-byte Base64 string+wrapped payload (2 raw + 3 wire).
  const writeLimit = 8 * NAVIGATION_RECORD_MAX_PACK_BYTES;
  const pendingWrites = new Set();
  let pendingBytes = 0,
    writeFailure;
  const check = () => {
    if (writeFailure) throw writeFailure;
    signal?.throwIfAborted();
  };
  const writeRoom = async (bytes) => {
    check();
    while (pendingWrites.size >= concurrency || pendingBytes + bytes > writeLimit) {
      await Promise.race(pendingWrites);
      check();
    }
  };
  const seal = () => {
    const payload = wrapNavigationRecordPack(Buffer.concat(parts, size));
    return { payload, hash: digest(payload) };
  };
  const flush = async () => {
    if (!size) return;
    const wireBytes = 16 + 4 * Math.ceil(size / 3);
    await writeRoom(Math.max(2 * size + 3 * wireBytes, 3 * wireBytes + NAVIGATION_RECORD_MAX_PACK_BYTES));
    const { payload, hash } = seal();
    // A child's location depends on these immutable bytes, not CAS latency.
    // No catalog is published until every put has returned this exact hash.
    produced[file(hash)] = hash;
    meters?.records.add(drafts.length);
    for (const location of drafts) {
      location.pack = hash;
      counts[hash] = (counts[hash] ?? 0) + 1;
    }
    parts = [];
    drafts = [];
    size = 0;
    const bytes = 3 * payload.length;
    pendingBytes += bytes;
    const job = Promise.resolve()
      .then(async () => {
        check();
        if ((await store.put(payload)) !== hash) throw Error("Navigation record pack CAS mismatch");
        check();
      })
      .then(
        () => {
          pendingBytes -= bytes;
          pendingWrites.delete(job);
        },
        (error) => {
          writeFailure ??= error;
          pendingBytes -= bytes;
          pendingWrites.delete(job);
        },
      );
    // Every job has a rejection handler immediately, including failures
    // occurring while the ordered reader/encoder is busy with another pack.
    pendingWrites.add(job);
  };
  const readSource = async (hash) => {
    check();
    const authenticated = typeof source.getAuthenticated === "function";
    const payload = await (authenticated ? source.getAuthenticated(hash) : source.get(hash));
    check();
    if (!payload || (!authenticated && digest(payload) !== hash))
      throw Error("Missing/corrupt navigation record source: " + hash);
    const gzip = unwrapNavigationRecordSource(payload);
    return { gzip, size: payload.length };
  };
  const append = async ({ gzip, size: originalBytes }, index) => {
    check();
    const hash = ordered[index],
      value = inputs.get(hash);
    const children = () => value.edges.map((edge) => locations.get(edge.hash));
    let raw = encodeNavigationRecord(gzip, children());
    if (size && size + Math.ceil(raw.length / 3) * 3 > targetBytes) {
      await flush();
      raw = encodeNavigationRecord(gzip, children());
    }
    const location = { pack: null, hash: digest(raw), offset: size, bytes: raw.length };
    locations.set(hash, location);
    drafts.push(location);
    parts.push(raw);
    const padding = (3 - (raw.length % 3)) % 3;
    if (padding) parts.push(Buffer.alloc(padding));
    size += raw.length + padding;
    sourceObjects++;
    sourceBytes += originalBytes;
    recordBytes += raw.length;
    mutations.push([hash, { ref: value.ref, location }]);
  };
  const retire = (value) => {
    const pack = value.location.pack;
    counts[pack]--;
    if (!counts[pack]) delete counts[pack];
  };
  try {
    if (reconcile) {
      const visit = (index, preparedSource) => {
        check();
        const hash = ordered[index],
          value = inputs.get(hash),
          old = previousRows.get(hash);
        let retained = !!old;
        if (retained)
          for (const edge of value.edges) {
            const before = reconcile.previousLocations.get(edge.hash),
              current = locations.get(edge.hash);
            if (!before || !equalRef(before.ref, edge) || !current) {
              retained = false;
              break;
            }
            // Most changed records differ before the pack hash is needed. Only an
            // otherwise identical open-pack child requires sealing to decide exactly.
            if (
              current.hash !== before.location.hash ||
              current.offset !== before.location.offset ||
              current.bytes !== before.location.bytes
            ) {
              retained = false;
              break;
            }
            if (current.pack === null) return flush().then(() => visit(index, preparedSource));
            if (current.pack !== before.location.pack) {
              retained = false;
              break;
            }
          }
        if (retained) return;
        if (old) retire(old);
        return preparedSource
          ? append(preparedSource, index)
          : readSource(hash).then((payload) => append(payload, index));
      };
      // Newly owned members are certainly dirty before any dependency is read.
      // Prefetch only that exact frontier; retained rows never trigger source IO.
      const addedIndices = [];
      for (let index = 0; index < ordered.length; index++)
        if (!previousRows.has(ordered[index])) addedIndices.push(index);
      let at = 0;
      const advanceUntil = async (end) => {
        while (at < end) {
          const pending = visit(at++);
          if (pending) await pending;
          if (!(at % 4096)) {
            await yieldIO();
            check();
          }
        }
      };
      await consumeBoundedIO(
        addedIndices,
        concurrency,
        (index) => readSource(ordered[index]),
        async (payload, freshIndex) => {
          const index = addedIndices[freshIndex];
          await advanceUntil(index);
          const pending = visit(at++, payload);
          if (pending) await pending;
        },
        { signal },
      );
      await advanceUntil(ordered.length);
    } else if (parallelRecords) {
      // Parent locations are physical dependencies. A complete lower rank is
      // sealed before this rank enters independent worker slices; no worker
      // receives the complete graph or refers to another open pack.
      const levels = [];
      for (const hash of ordered) (levels[ranks[inputs.get(hash).rankId]] ??= []).push(hash);
      recordWorkers.work.recordWorkerRanks += levels.length;
      for (const level of levels) {
        check();
        const batches = [];
        let batch = [],
          charge = 0;
        for (const hash of level) {
          const value = inputs.get(hash),
            bytes = 3 * value.ref.bytes + 512 + 256 * value.edges.length;
          if (
            batch.length &&
            (charge + bytes > NAVIGATION_RECORD_BATCH_BYTES ||
              batch.length === NAVIGATION_RECORD_BATCH_MEMBERS)
          ) {
            batches.push(batch);
            batch = [];
            charge = 0;
          }
          batch.push(hash);
          charge += bytes;
        }
        if (batch.length) batches.push(batch);
        await consumeBoundedIO(
          batches,
          recordWorkers.workers,
          (hashes) =>
            recordWorkers.run(
              hashes.map((hash) => ({
                hash,
                children: inputs
                  .get(hash)
                  .edges.map((edge) => navigationRecordLocation(locations.get(edge.hash))),
              })),
            ),
          (result, index) => {
            const hashes = batches[index];
            if (result.locations.length !== hashes.length)
              throw Error("Navigation record slice result mismatch");
            for (let at = 0; at < hashes.length; at++) {
              const hash = hashes[at],
                location = navigationRecordLocation(result.locations[at]);
              locations.set(hash, location);
              mutations.push([hash, { ref: inputs.get(hash).ref, location }]);
            }
            for (const [hash, count] of result.packs) {
              produced[file(hash)] = hash;
              counts[hash] = (counts[hash] ?? 0) + count;
            }
            sourceObjects += result.work.sourceObjects;
            meters?.records.add(result.work.sourceObjects);
            sourceBytes += result.work.sourceBytes;
            recordBytes += result.work.recordBytes;
          },
          { signal },
        );
      }
    } else await consumeBoundedIO(ordered, concurrency, readSource, append, { signal });
    await flush();
    await Promise.all(pendingWrites);
    check();
  } finally {
    // A failed/cancelled frontier cannot race publication or stage cleanup.
    await Promise.all(pendingWrites);
  }
  for (const hash of deletions)
    if (!inputs.has(hash)) {
      const old = previousRows.get(hash);
      if (old) {
        retire(old);
        mutations.push([hash]);
      }
    }
  signal?.throwIfAborted();
  // Pack hashes are final and every CAS write has drained before capture.
  let applied;
  if (mutations.length && !previous && !reconcile)
    applied = await buildColdIndexTree(tree, mutations, navigationRecordCatalogCodec);
  else {
    for (const mutation of mutations)
      if (mutation.length === 2) mutation[1] = prepareIndexValue(mutation[1], navigationRecordCatalogCodec);
    applied = mutations.length
      ? await tree.apply(previous?.catalog ?? null, mutations)
      : { root: previous?.catalog ?? null };
  }
  const outputs = {},
    changed = {},
    retired = [];
  for (const hash of Object.keys(counts).sort()) {
    outputs[file(hash)] = hash;
    if (!previous?.packCounts?.[hash]) changed[file(hash)] = hash;
  }
  for (const hash of Object.keys(previous?.packCounts ?? {})) if (!counts[hash]) retired.push(file(hash));
  return {
    checkpoint: { version: 1, implementation, catalog: applied.root, packCounts: counts, outputs },
    delta: { outputs: changed, retired },
    work: {
      sourceObjects,
      sourceBytes,
      recordBytes,
      packsProduced: Object.keys(produced).length,
      livePacks: Object.keys(counts).length,
    },
    locations:
      requestedLocations === undefined
        ? new Map([...inputs.keys()].map((hash) => [hash, { ...locations.get(hash) }]))
        : new Map(
            requestedLocations.map((ref) => [ref.hash, navigationRecordLocation(locations.get(ref.hash))]),
          ),
  };
}
