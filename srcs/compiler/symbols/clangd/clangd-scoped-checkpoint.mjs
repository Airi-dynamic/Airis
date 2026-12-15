/** Storage-only checkpoint v3: stable AST/header bytes are not duplicated when
 * query pages change. Native query identity and returned values are unchanged. */
import { putRawQueryBytes, readRawQueryObject } from "../../storage/query/raw-query-codec.mjs";
import { digest } from "../../storage/content-identity.mjs";

// Only successfully decoded pages seed a resumed writer; caller-created tables
// cannot nominate arbitrary references as already persisted answers.
const restoredPages = new WeakMap();
const plainHash = (ref) => (typeof ref === "string" ? ref : ref.plainHash);

export async function readClangdScopedCheckpoint(store, hash) {
  const bytes = await store.get(hash);
  if (!bytes) throw Error("incomplete scoped checkpoint");
  const manifest = JSON.parse(bytes);
  if (manifest.version === 1) return manifest;
  if (
    ![2, 3].includes(manifest.version) ||
    !Array.isArray(manifest.responsePages) ||
    !Array.isArray(manifest.referencePages)
  )
    throw Error("invalid scoped checkpoint version/pages");
  const { responsePages, referencePages, ...legacyHeader } = manifest;
  const header = manifest.version === 3 ? await readRawQueryObject(store, manifest.header) : legacyHeader;
  if (
    !header ||
    typeof header !== "object" ||
    Array.isArray(header) ||
    header.version !== (manifest.version === 3 ? 1 : 2)
  )
    throw Error("invalid scoped checkpoint header");
  if (
    referencePages.some((row) => !Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string") ||
    new Set(referencePages.map(([key]) => key)).size !== referencePages.length
  )
    throw Error("invalid scoped reference pages");
  const responses = await Promise.all(
    responsePages.map(async (ref) => {
      const value = await readRawQueryObject(store, ref);
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw Error("invalid scoped response page");
      return value;
    }),
  );
  const result = {
    ...header,
    version: 1,
    responses: Object.assign({}, ...responses),
    referenceGroups: Object.fromEntries(
      await Promise.all(
        referencePages.map(async ([key, ref]) => [key, await readRawQueryObject(store, ref)]),
      ),
    ),
  };
  const offsets = responses.flatMap((page) => Object.keys(page));
  if (new Set(offsets).size !== offsets.length) throw Error("duplicate scoped response offsets");
  restoredPages.set(result, {
    store,
    hash,
    header: manifest.version === 3 ? manifest.header : null,
    headerBytes: JSON.stringify({ ...header, version: 1 }),
    pages: responses.map((page, index) => ({ keys: new Set(Object.keys(page)), ref: responsePages[index] })),
    references: new Map(referencePages),
    manifest: manifest.version === 3 ? JSON.stringify(manifest) : null,
  });
  return result;
}

/** Capture the immutable file header once, before the first async admission.
 * Callers pass evolving query tables to save; AST/candidates/compile context
 * are fixed for the already frozen file. Failed admissions remain retryable. */
export function createClangdScopedCheckpointWriter(store, saved) {
  if (saved.version !== 1) throw Error("invalid scoped checkpoint writer version");
  const header = { ...saved };
  delete header.responses;
  delete header.referenceGroups;
  const restored = restoredPages.get(saved);
  const prior = restored?.store === store ? restored : null;
  const pages = prior?.pages.map((page) => ({ ...page, keys: new Set(page.keys) })) ?? [];
  const offsets = new Map(pages.flatMap((page, index) => [...page.keys].map((key) => [key, index])));
  const dirty = new Set();
  let saving = false;
  let references = new Map(prior?.references ?? []),
    lastManifest = prior?.manifest,
    lastHash = prior?.hash;
  let headerBytes = Buffer.from(JSON.stringify(header)),
    headerPending;
  if (prior?.header && headerBytes.toString() === prior.headerBytes) {
    headerPending = Promise.resolve(prior.header);
    headerBytes = null;
  }
  const headerReference = () => {
    if (!headerPending)
      headerPending = putRawQueryBytes(store, headerBytes).then(
        (ref) => {
          headerBytes = null;
          return ref;
        },
        (error) => {
          headerPending = undefined;
          throw error;
        },
      );
    return headerPending;
  };
  return {
    async save(responses, referenceGroups, changes) {
      if (saving) throw Error("overlapping scoped checkpoint saves");
      saving = true;
      try {
        for (const [key, index] of offsets)
          if (!Object.hasOwn(responses, key)) {
            pages[index].keys.delete(key);
            offsets.delete(key);
            dirty.add(index);
          }
        // Membership remains stable even when a later query adds a smaller byte
        // offset. Do not shift/re-encode all following pages on each checkpoint.
        for (const key of Object.keys(responses))
          if (!offsets.has(key)) {
            let index = pages.length - 1;
            if (index < 0 || pages[index].keys.size >= 32) {
              index = pages.length;
              pages.push({ keys: new Set(), ref: null });
            }
            pages[index].keys.add(key);
            offsets.set(key, index);
            dirty.add(index);
          }
        if (changes)
          for (const key of changes.responses ?? []) {
            const index = offsets.get(String(key));
            if (index !== undefined) dirty.add(index);
          }
        else for (let index = 0; index < pages.length; index++) dirty.add(index);
        for (let index = 0; index < pages.length; index++) if (!pages[index].ref) dirty.add(index);
        // Capture changed bytes before the first await. Failed admissions do not
        // update committed refs and remain retryable with the same dirty sets.
        const writes = [...dirty].map((index) => ({
          index,
          bytes: Buffer.from(
            JSON.stringify(Object.fromEntries([...pages[index].keys].map((key) => [key, responses[key]]))),
          ),
        }));
        const changedGroups = changes ? new Set(changes.references ?? []) : null;
        const groupWrites = Object.keys(referenceGroups)
          .filter((key) => !references.has(key) || !changedGroups || changedGroups.has(key))
          .map((key) => ({ key, bytes: Buffer.from(JSON.stringify(referenceGroups[key])) }));
        const header = await headerReference(),
          responsePages = pages.map((page) => page.ref);
        const nextReferences = new Map(
          [...references].filter(([key]) => Object.hasOwn(referenceGroups, key)),
        );
        for (const { index, bytes } of writes)
          if (!responsePages[index] || plainHash(responsePages[index]) !== digest(bytes))
            responsePages[index] = await putRawQueryBytes(store, bytes);
        for (const { key, bytes } of groupWrites)
          if (!nextReferences.has(key) || plainHash(nextReferences.get(key)) !== digest(bytes))
            nextReferences.set(key, await putRawQueryBytes(store, bytes));
        const manifest = JSON.stringify({
          version: 3,
          header,
          responsePages,
          referencePages: [...nextReferences],
        });
        const hash = manifest === lastManifest ? lastHash : await store.put(manifest);
        pages.forEach((page, index) => {
          page.ref = responsePages[index];
        });
        references = nextReferences;
        lastManifest = manifest;
        lastHash = hash;
        dirty.clear();
        return hash;
      } finally {
        saving = false;
      }
    },
  };
}
