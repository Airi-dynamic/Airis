import path from "node:path";
import { readFile } from "node:fs/promises";
import { atomicWrite } from "../../storage/storage-access.mjs";
import { canonical, keyOf, digest } from "../../storage/content-identity.mjs";
import { persistStoredSyntax, openStoredSyntax, syntaxStoreWork } from "./markdown-syntax-store.mjs";
import { openSyntaxObjectStore, corruptSyntaxStore, busySyntaxStore } from "./syntax-object-store.mjs";
import { readProseInsertion } from "./prose-range.mjs";
const hash = /^[a-f0-9]{64}$/u;
const isSyntaxReference = (value) =>
  value?.version === 1 &&
  hash.test(value.body) &&
  hash.test(value.implementation) &&
  hash.test(value.sourceDigest) &&
  Number.isSafeInteger(value.sourceBytes) &&
  value.sourceBytes >= 0;

/** Host adapter shared by batch, development and portable compilation. The
 * locator addresses one source generation; a late invocation cannot move a
 * latest-generation pointer. Accepted hosts supply their exact previous hash. */
export function syntaxSessionStore(root, implementation) {
  if (implementation === undefined) return undefined;
  if (!/^[a-f0-9]{64}$/u.test(implementation)) throw Error("invalid syntax implementation identity");
  const locator = (document, sourceDigest) =>
    path.join(root, "syntax", keyOf("markdown-syntax/1", implementation, document, sourceDigest) + ".json");
  let repair = false;
  const referenceAt = async (document, sourceDigest) => {
    let bytes;
    try {
      bytes = await readFile(locator(document, sourceDigest));
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
    let reference;
    try {
      reference = JSON.parse(bytes);
    } catch {
      return undefined;
    }
    return isSyntaxReference(reference) &&
      reference.implementation === implementation &&
      reference.sourceDigest === sourceDigest
      ? reference
      : undefined;
  };
  return Object.freeze({
    reference: referenceAt,
    async persistInsertion(document, token, { sourceDigest, signal, onWork, assertCurrent } = {}) {
      const plan = readProseInsertion(token),
        work = syntaxStoreWork();
      let store;
      if (!plan) return undefined;
      try {
        const oldDigest = digest(plan.before),
          reference = await referenceAt(document, oldDigest);
        if (!reference) return undefined;
        store = await openSyntaxObjectStore(root, document, implementation, { write: true, signal });
        const directory = await openStoredSyntax(store, reference, {
          document,
          implementation,
          sourceDigest: oldDigest,
          signal,
          work,
        });
        const next = Object.freeze({
          version: 1,
          ...(await directory.spliceParagraphs(token, { sourceDigest })),
          sourceBytes: Buffer.byteLength(plan.source),
        });
        signal?.throwIfAborted();
        assertCurrent?.();
        await store.commit();
        await atomicWrite(locator(document, sourceDigest), canonical(next), {
          signal,
          beforePublish: assertCurrent,
        });
        return next;
      } catch (error) {
        if (busySyntaxStore(error) || corruptSyntaxStore(error)) return undefined;
        throw error;
      } finally {
        store?.close();
        onWork?.(work);
      }
    },
    async persistParagraph(
      document,
      before,
      source,
      { sourceDigest, ordinal, signal, onWork, assertCurrent } = {},
    ) {
      const work = syntaxStoreWork();
      let store;
      try {
        const oldDigest = digest(before);
        const reference = await referenceAt(document, oldDigest);
        if (!reference) return undefined;
        store = await openSyntaxObjectStore(root, document, implementation, { write: true, signal });
        const directory = await openStoredSyntax(store, reference, {
          document,
          implementation,
          sourceDigest: oldDigest,
          signal,
          work,
        });
        const [row] = await directory.range(ordinal, ordinal + 1);
        const stored = await directory.replaceParagraph(row, before, source, { sourceDigest });
        const next = Object.freeze({ version: 1, ...stored, sourceBytes: Buffer.byteLength(source) });
        signal?.throwIfAborted();
        assertCurrent?.();
        await store.commit();
        await atomicWrite(locator(document, sourceDigest), canonical(next), {
          signal,
          beforePublish: assertCurrent,
        });
        return next;
      } catch (error) {
        if (busySyntaxStore(error) || corruptSyntaxStore(error)) return undefined;
        throw error;
      } finally {
        store?.close();
        onWork?.(work);
      }
    },
    async restore(cache, document, { sourceDigest, reference, signal, onWork } = {}) {
      if (cache.entries.has(document) || !cache.maxEntries || !cache.maxBytes) return false;
      if (!/^[a-f0-9]{64}$/u.test(sourceDigest ?? "")) return false;
      const work = syntaxStoreWork();
      let store;
      try {
        signal?.throwIfAborted();
        reference ??= await referenceAt(document, sourceDigest);
        if (!reference) {
          onWork?.({ syntaxPersistenceMisses: 1 });
          return false;
        }
        if (!isSyntaxReference(reference))
          throw Object.assign(Error("invalid syntax reference"), { code: "MARKDOWN_SYNTAX_INVALID" });
        store = await openSyntaxObjectStore(root, document, implementation, { signal });
        if (!store) {
          onWork?.({ syntaxPersistenceMisses: 1 });
          return false;
        }
        const directory = await openStoredSyntax(store, reference, {
          document,
          implementation,
          sourceDigest,
          signal,
          work,
        });
        if (
          reference.sourceBytes > cache.maxSourceBytes ||
          directory.header.syntax.charge >
            Math.min(cache.maxBytes, cache.residency?.maxBytes ?? cache.maxBytes)
        ) {
          onWork?.({ syntaxPersistenceBudgetMisses: 1 });
          return false;
        }
        const restored = await directory.complete();
        signal?.throwIfAborted();
        const accepted = cache.restore(document, restored.snapshot);
        onWork?.({ syntaxPersistenceRestored: Number(accepted) });
        return accepted;
      } catch (error) {
        if (busySyntaxStore(error)) {
          onWork?.({ syntaxPersistenceBusy: 1 });
          return false;
        }
        if (!corruptSyntaxStore(error)) throw error;
        repair = true;
        onWork?.({ syntaxPersistenceInvalid: 1 });
        return false;
      } finally {
        store?.close();
        onWork?.(
          Object.fromEntries(
            Object.entries(work).filter(([name]) => name.includes("Read") || name.includes("Bound")),
          ),
        );
      }
    },
    async persist(trial, { signal, onWork, assertCurrent } = {}) {
      const work = syntaxStoreWork();
      let store;
      try {
        store = await openSyntaxObjectStore(root, trial.snapshot.document, implementation, {
          write: true,
          signal,
        });
        const stored = await persistStoredSyntax(store, trial.snapshot, implementation, {
          sourceDigest: trial.generation,
          signal,
          force: repair,
          work,
        });
        if (!stored) return undefined;
        const reference = Object.freeze({ version: 1, ...stored, sourceBytes: trial.sourceBytes });
        signal?.throwIfAborted();
        assertCurrent?.();
        await store.commit();
        await atomicWrite(locator(trial.snapshot.document, trial.generation), canonical(reference), {
          signal,
          beforePublish: assertCurrent,
        });
        repair = false;
        return reference;
      } catch (error) {
        if (busySyntaxStore(error)) {
          onWork?.({ syntaxPersistenceBusy: 1 });
          return undefined;
        }
        repair = true;
        if (!corruptSyntaxStore(error)) throw error;
        // A damaged database is a cache miss, never a successfully published
        // generation. Normal renderer-cache retirement can discard the container.
        onWork?.({ syntaxPersistenceInvalid: 1 });
        return undefined;
      } finally {
        store?.close();
        onWork?.(
          Object.fromEntries(
            Object.entries(work).filter(([name]) => name.includes("Written") || name.includes("Reused")),
          ),
        );
      }
    },
  });
}
