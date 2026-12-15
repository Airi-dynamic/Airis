import { searchFileMirrors } from "./search-file-mirrors.mjs";
import { currentObservation } from "../../../platform/task-progress.mjs";
import { buildCachedSearch } from "./search.mjs";
import { buildSearchBlockOverlays } from "./search-block-overlays.mjs";
import { ContentStore } from "../../storage/storage-access.mjs";

const releaseFile = (hash) => `search-release-${hash}.json`;

function absorbCounts(target, values) {
  for (const [name, value] of Object.entries(values))
    if (typeof value === "number") target[name] = (target[name] ?? 0) + value;
}

/** A collection is a current base plus disjoint block patches. Legacy
 * document overlays remain readable but are never extended on write. */
export async function buildSearchWithOverlays(options) {
  const result = await buildSearchCore(options);
  const mirrors = await searchFileMirrors(
    result.outputs,
    options.indexFile,
    options.cacheRoot,
    options.signal,
  );
  return { ...result, outputs: { ...result.outputs, ...mirrors } };
}

async function buildSearchCore({
  collection,
  directory,
  indexFile,
  previousIndexFile = indexFile,
  pageRefs,
  deltaHints,
  previous,
  cacheRoot,
  algorithmKey,
  force = false,
  blockOverlayBase = true,
  compressionCache,
  signal,
  recoverProjection,
  onPhase,
  resolveVersions,
  preparedDocuments,
}) {
  signal?.throwIfAborted();
  const store = new ContentStore(cacheRoot);
  const references = pageRefs.map((ref) => ({ ...ref }));
  let versions;
  const finalVersions = resolveVersions
    ? () =>
        (versions ??=
          currentObservation()?.waiting("等待导航资源和页面版本", collection, resolveVersions) ??
          Promise.resolve().then(resolveVersions))
    : undefined;
  const previousDocs = previous?.docs ?? {};
  const current = new Set(references.map((ref) => ref.relative));
  if (current.size !== references.length) throw Error("duplicate search document identity");
  const changed = references.filter((ref) => previousDocs[ref.relative]?.search?.body !== ref.body);
  const deleted = Object.keys(previousDocs).filter((id) => !current.has(id));
  const rootHash = previous?.outputs?.[`${collection}/${previousIndexFile}`];
  const full = async () => {
    const { outputs, ...counts } = await buildCachedSearch({
      collection,
      directory,
      indexFile,
      pageRefs: references,
      recoverProjection,
      cacheRoot,
      algorithmKey,
      force,
      compressionCache,
      materialize: false,
      signal,
      onPhase,
      resolveVersions: finalVersions,
      preparedDocuments,
    });
    if (!blockOverlayBase) return { outputs, counts: { ...counts, searchOverlaysBuilt: 0 }, references };
    // A real full producer first incorporates every current document. Its v5
    // release is a complete base, so publish it through the existing v8 empty
    // patch path. Never relabel a v7 base that still needs document overlays.
    const baseHash = outputs[indexFile];
    const rebased = await buildSearchBlockOverlays({
      collection,
      directory,
      indexFile,
      references,
      previous: {
        docs: Object.fromEntries(references.map((ref) => [ref.relative, { search: ref }])),
        outputs: Object.fromEntries(
          Object.entries(outputs).map(([file, hash]) => [`${collection}/${file}`, hash]),
        ),
      },
      previousRoot: {
        v: 8,
        collection,
        base: { file: releaseFile(baseHash), digest: baseHash },
        patches: [],
        removed: [],
      },
      rootHash: baseHash,
      cacheRoot,
      algorithmKey,
      compressionCache,
      recoverProjection,
      signal,
    });
    absorbCounts(counts, rebased.counts);
    return { ...rebased, counts: { ...counts, searchOverlaysBuilt: 0, searchBlockBasesRebased: 1 } };
  };
  // A document tombstone only hides the old occurrences. Reusing the path
  // would unmask every old ID absent from its replacement. Retire the old
  // document's packs and metadata together, including legacy tombstones.
  if (force || deleted.length || !rootHash || previous?.searchAlgorithmKey !== algorithmKey) return full();
  const rootBytes = await store.get(rootHash);
  if (!rootBytes) return full();
  const previousRoot = JSON.parse(rootBytes);
  if (previousRoot.collection !== collection || ![5, 6, 7, 8].includes(previousRoot.v))
    throw Error("incompatible search index; rebuild complete collection");
  if (previousRoot.removed?.length || (previousRoot.v === 5 && !changed.length)) return full();
  // Old document overlays cannot serve as a block base: their masking is per
  // document. Rebase once from the current projections, including deletions.
  if (previousRoot.v === 6 || previousRoot.v === 7) return full();
  // Overlay kernels retain their existing complete-version contract. Full
  // bodies above can prepare independently and join only their publication.
  if (finalVersions) {
    const currentVersions = new Map(await finalVersions());
    signal?.throwIfAborted();
    for (const reference of references) reference.version = currentVersions.get(reference.relative);
  }
  // Existing overlay kernels use bounded nested posting/compression children
  // throughout their task. Preserve that lease, but do not charge it to a
  // cached full-body read or a publication-only cache hit above.
  if (onPhase) await onPhase(1 + JSON.parse(process.env.AIRI_COMPILER_RESOURCES).workers);
  let block;
  try {
    block = await buildSearchBlockOverlays({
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
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code !== "SEARCH_RELEASE_UNAVAILABLE") throw error;
    return full();
  }
  return block && !block.fallbackFull ? block : full();
}
