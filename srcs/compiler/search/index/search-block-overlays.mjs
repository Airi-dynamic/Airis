import { loadSearchBaseRelease } from "./search-release.mjs";
import { retireBaseOccurrences } from "./search-base-retirement.mjs";
import path from "node:path";
import { assetsOf, buildCachedSearch } from "./search.mjs";
import { readSearchProjection, saveSearchProjection } from "../projection/search-projection.mjs";
import { searchBlockDelta } from "./search-block-delta.mjs";
import { validGramFilter } from "../../../src/shared/search/search-gram-filter.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { atomicWrite, ContentStore } from "../../storage/storage-access.mjs";

const HASH = /^[a-f0-9]{64}$/;
const releaseFile = (hash) => `search-release-${hash}.json`;
const MAX_PATCHES = 4;
// Hundreds of blocks already cost perceptible time to tokenize after a one-block edit.
const MIN_FIRST_PATCH_BLOCKS = 256;
const MAX_TOUCHED = 256;
const MAX_ROOT_TOUCHED = 4096;
const touchedCount = (entry) => Object.values(entry.touched).reduce((total, ids) => total + ids.length, 0);

function validRelease(entry) {
  return entry && HASH.test(entry.digest) && entry.file === releaseFile(entry.digest);
}

function validPatch(entry) {
  return (
    validRelease(entry) &&
    validGramFilter(entry.filter) &&
    entry.touched &&
    typeof entry.touched === "object" &&
    !Array.isArray(entry.touched) &&
    Object.keys(entry.touched).length > 0 &&
    Object.entries(entry.touched).every(
      ([document, ids]) =>
        document &&
        !document.includes("\0") &&
        Array.isArray(ids) &&
        ids.length > 0 &&
        ids.every(
          (id, index) =>
            typeof id === "string" && id && !id.includes("\0") && (!index || ids[index - 1] < id),
        ),
    )
  );
}

function validRoot(root, collection) {
  return (
    root?.v === 8 &&
    root.collection === collection &&
    validRelease(root.base) &&
    Array.isArray(root.patches) &&
    root.patches.length <= MAX_PATCHES &&
    root.patches.every(validPatch) &&
    root.patches.reduce((total, patch) => total + touchedCount(patch), 0) <= MAX_ROOT_TOUCHED &&
    Array.isArray(root.removed) &&
    root.removed.every((id) => typeof id === "string" && id) &&
    new Set(root.removed).size === root.removed.length
  );
}

function addCounts(target, values) {
  for (const [name, value] of Object.entries(values))
    if (typeof value === "number") target[name] = (target[name] ?? 0) + value;
}

/** v8: edit unique records in the base and detach replaced occurrences
 * before emitting their patch. Rebuild overlapping patches from the current
 * union of touched blocks. Reader exclusions remain backwards compatible.
 *
 * A v5 base without an eligible delta takes the normal full producer.
 * Return { fallbackFull: true } when an existing v8 root cannot prove a safe
 * block delta and must be rebased by a complete v5 collection build.
 */
export async function buildSearchBlockOverlays({
  collection,
  directory,
  indexFile,
  references,
  deltaHints,
  previous,
  previousRoot,
  rootHash,
  cacheRoot,
  algorithmKey,
  compressionCache,
  recoverProjection,
  signal,
}) {
  signal?.throwIfAborted();
  if (![5, 8].includes(previousRoot.v)) return null;
  if (previousRoot.v === 8 && !validRoot(previousRoot, collection))
    throw Error("invalid block search index; rebuild complete collection");
  const store = new ContentStore(cacheRoot);
  const priorDocs = previous.docs ?? {};
  const byId = new Map(references.map((ref) => [ref.relative, ref]));
  const changed = references.filter((ref) => priorDocs[ref.relative]?.search?.body !== ref.body);
  if (previousRoot.v === 5 && !changed.length) return null;
  if (
    previousRoot.v === 5 &&
    changed.every(
      (ref) =>
        Number.isSafeInteger(ref.blockCount) &&
        ref.blockCount < MIN_FIRST_PATCH_BLOCKS &&
        Number.isSafeInteger(priorDocs[ref.relative]?.search?.blockCount ?? 0) &&
        (priorDocs[ref.relative]?.search?.blockCount ?? 0) < MIN_FIRST_PATCH_BLOCKS,
    )
  )
    return null;
  let base = previousRoot.v === 5 ? { file: releaseFile(rootHash), digest: rootHash } : previousRoot.base;
  const patches = previousRoot.v === 8 ? [...previousRoot.patches] : [];
  const nextTouched = Object.create(null);
  const partials = new Map();
  const counts = { searchBlockPatchesBuilt: 0, searchBlockPatchesMerged: 0, searchBlocksTouched: 0 };
  let largeChange = previousRoot.v === 8;
  for (const ref of changed) {
    signal?.throwIfAborted();
    const prior = priorDocs[ref.relative]?.search;
    const hint = deltaHints?.get(ref.relative);
    const validHint =
      prior &&
      hint?.from === prior.body &&
      hint.to === ref.body &&
      hint.header?.relative === ref.relative &&
      (typeof hint.header.n === "string" || hint.header.n === null) &&
      typeof hint.header.t === "string" &&
      typeof hint.header.includeInSite === "boolean" &&
      typeof hint.header.metadataOk === "boolean" &&
      hint.delta?.eligible === true &&
      hint.delta.document === ref.relative &&
      Array.isArray(hint.delta.touched) &&
      hint.delta.touched.length <= MAX_TOUCHED &&
      hint.delta.touched.every(
        (id, index) => typeof id === "string" && id && (!index || hint.delta.touched[index - 1] < id),
      ) &&
      Array.isArray(hint.delta.added) &&
      hint.delta.added.length <= MAX_TOUCHED &&
      hint.delta.added.every((block) => hint.delta.touched.includes(block?.id)) &&
      Number.isSafeInteger(prior.blockCount) &&
      Number.isSafeInteger(ref.blockCount);
    let current, delta, beforeCount, currentCount;
    if (validHint) {
      current = hint.header;
      delta = hint.delta;
      beforeCount = prior.blockCount;
      currentCount = ref.blockCount;
      counts.searchBlockHintsUsed = (counts.searchBlockHintsUsed ?? 0) + 1;
    } else {
      const readStarted = performance.now();
      current = await readSearchProjection(store, ref, recoverProjection, { signal });
      let before;
      try {
        // The old page cannot be reconstructed from the newly changed HTML.
        // If its private projection was retired, rebase from current inputs.
        before = prior
          ? await readSearchProjection(store, prior, undefined, { signal })
          : { ...current, blocks: [] };
      } catch (error) {
        signal?.throwIfAborted();
        if (error.code !== "SEARCH_PROJECTION_UNAVAILABLE") throw error;
        return { fallbackFull: true };
      }
      counts.searchBlockProjectionReadMs =
        (counts.searchBlockProjectionReadMs ?? 0) + performance.now() - readStarted;
      beforeCount = before.blocks.length;
      currentCount = current.blocks.length;
      const deltaStarted = performance.now();
      delta = searchBlockDelta(before, current, { maxTouched: MAX_TOUCHED });
      counts.searchBlockDeltaMs = (counts.searchBlockDeltaMs ?? 0) + performance.now() - deltaStarted;
    }
    largeChange ||= Math.max(beforeCount, currentCount) >= MIN_FIRST_PATCH_BLOCKS;
    if (!delta.eligible) return previousRoot.v === 8 ? { fallbackFull: true } : null;
    counts.searchBlocksTouched += delta.touched.length;
    if (!delta.touched.length) continue;
    nextTouched[ref.relative] = delta.touched;
    partials.set(ref.relative, { ...current, version: ref.version, blocks: delta.added });
  }
  if (!largeChange) return null;
  if (
    patches.reduce((total, entry) => total + touchedCount(entry), 0) +
      Object.values(nextTouched).reduce((total, ids) => total + ids.length, 0) >
    MAX_ROOT_TOUCHED
  )
    return { fallbackFull: true };

  const fresh = new Map();
  const pending = new Map(Object.entries(nextTouched).map(([doc, ids]) => [doc, new Set(ids)]));
  // An existing patch already detached these occurrences from the base.
  // Fold overlapping patches now so a withdrawn paragraph is not shipped
  // through an older release until the next level carry.
  let overlap = false;
  for (const patch of patches)
    for (const [doc, ids] of Object.entries(patch.touched)) {
      const remaining = pending.get(doc);
      if (!remaining) continue;
      for (const id of ids) if (remaining.delete(id)) overlap = true;
      if (!remaining.size) pending.delete(doc);
    }
  if (pending.size) {
    const retired = await retireBaseOccurrences({
      store,
      collection,
      directory,
      base,
      touched: pending,
      partials,
      signal,
      compressionCache,
      counts,
    });
    if (!retired) return { fallbackFull: true };
    base = retired.base;
    if (retired.outputs) fresh.set(base.file, retired.outputs);
    for (const [doc, updated] of retired.updated ?? []) {
      const ids = nextTouched[doc].filter((id) => !updated.has(id));
      if (!ids.length) {
        delete nextTouched[doc];
        partials.delete(doc);
      } else {
        nextTouched[doc] = ids;
        const partial = partials.get(doc);
        partial.blocks = partial.blocks.filter(({ id }) => !updated.has(id));
      }
    }
  }
  const buildPatch = async (refs, touched) => {
    if (!refs.length) return null;
    signal?.throwIfAborted();
    const { outputs, ...work } = await buildCachedSearch({
      collection,
      directory,
      indexFile,
      pageRefs: refs,
      recoverProjection,
      cacheRoot,
      algorithmKey,
      materialize: false,
      gramFilter: true,
      compressionCache,
      signal,
    });
    const hash = outputs[indexFile];
    const manifest = await loadSearchBaseRelease(store, hash, collection);
    if (!validGramFilter(manifest.gramFilter)) throw Error("missing block search gram filter");
    const entry = { file: releaseFile(hash), digest: hash, filter: manifest.gramFilter, touched };
    fresh.set(entry.file, outputs);
    addCounts(counts, work);
    counts.searchBlockPatchesBuilt++;
    return entry;
  };
  const patchStarted = performance.now();
  if (overlap || (partials.size && patches.length >= MAX_PATCHES)) {
    const union = new Map();
    for (const entry of [...patches, { touched: nextTouched }])
      for (const [id, ids] of Object.entries(entry.touched)) {
        if (!union.has(id)) union.set(id, new Set());
        for (const block of ids) union.get(id).add(block);
      }
    const mergedRefs = [];
    const mergedTouched = Object.create(null);
    for (const [id, ids] of union) {
      const ref = byId.get(id);
      if (!ref) continue;
      const projection = await readSearchProjection(store, ref, recoverProjection, { signal });
      mergedRefs.push(
        await saveSearchProjection(
          store,
          {
            ...projection,
            version: ref.version,
            blocks: projection.blocks.filter((block) => ids.has(block.id)),
          },
          id,
        ),
      );
      mergedTouched[id] = [...ids].sort();
    }
    patches.splice(0, patches.length);
    const merged = await buildPatch(mergedRefs, mergedTouched);
    if (merged) patches.push(merged);
    counts.searchBlockPatchesMerged++;
  } else {
    const partialRefs = [];
    for (const [doc, partial] of partials) partialRefs.push(await saveSearchProjection(store, partial, doc));
    counts.searchBlockPartialStoreMs = performance.now() - patchStarted;
    const patch = await buildPatch(partialRefs, nextTouched);
    if (patch) patches.push(patch);
  }
  counts.searchBlockPatchBuildMs = performance.now() - patchStarted;

  for (const ref of references) {
    if (
      Array.isArray(ref.sources) &&
      typeof ref.indexed === "boolean" &&
      (!ref.indexed || typeof ref.title === "string")
    )
      continue;
    const projection = await readSearchProjection(store, ref, recoverProjection, { signal });
    ref.sources = [
      ...new Set(
        projection.blocks
          .map((block) => block.source)
          .filter((source) => typeof source === "string" && source),
      ),
    ].sort();
    ref.indexed = projection.blocks.length > 0;
    ref.title = ref.indexed ? (projection.t ?? ref.relative) : null;
  }

  const outputs = {};
  const releaseStarted = performance.now();
  for (const release of [base, ...patches]) {
    signal?.throwIfAborted();
    const manifest = await loadSearchBaseRelease(store, release.digest, collection);
    outputs[release.file] = release.digest;
    for (const [file, hash] of assetsOf(manifest)) {
      const committed = previous.outputs[`${collection}/${file}`];
      const built = fresh.get(release.file)?.[file];
      if (committed !== hash && built !== hash) throw Error(`missing block search dependency: ${file}`);
      outputs[file] = hash;
    }
  }
  counts.searchBlockReleaseMs = performance.now() - releaseStarted;
  const complete = {
    v: 8,
    collection,
    base,
    patches,
    removed: [],
    documents: references.filter((ref) => ref.indexed).map((ref) => ref.relative),
    catalog: Object.fromEntries(
      references.filter((ref) => ref.indexed).map((ref) => [ref.relative, ref.title]),
    ),
    versions: Object.fromEntries(references.map((ref) => [ref.relative, ref.version])),
    sources: [...new Set(references.flatMap((ref) => ref.sources))].sort(),
  };
  const serialized = JSON.stringify({ ...complete, version: digest(JSON.stringify(complete)) });
  const rootStarted = performance.now();
  outputs[indexFile] = await store.put(serialized);
  await atomicWrite(path.join(directory, indexFile), serialized);
  counts.searchBlockRootMs = performance.now() - rootStarted;
  return { outputs, counts, references };
}
