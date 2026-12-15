/** Completed format projections for actual provider-cache pages. Native source
 * and capability validation still run in cachedNativeProvider after decoding. */
import { digest } from "../../storage/content-identity.mjs";
import { encodeInputRecord } from "./navigation-input-codec.mjs";
import { retainInputRecords } from "./navigation-input-records.mjs";
import {
  recordPageRecipe,
  recordDescription,
  decodeInputProviderPage,
  inputSection,
} from "./navigation-input-proof-codec.mjs";
import { withNavigationInputStore, navigationInputProjectionVerifier } from "./navigation-input-capture.mjs";
import { ProofIntegrityError } from "../../storage/proofs/proof-memo.mjs";
const metrics = new WeakMap();

/** Preserve page/row order while grouping independent proof admissions. Large
 * pages run alone. Wait for every member before releasing a lease on failure. */
export async function readProviderSectionPages(read, store, section) {
  const rows = [];
  for (let at = 0; at < section.pages.length;) {
    const pages = [];
    let bytes = 0;
    while (at < section.pages.length && pages.length < 16) {
      const page = section.pages[at];
      if (pages.length && bytes + page.bytes > 8 * 1024 * 1024) break;
      pages.push(page);
      bytes += page.bytes;
      at++;
    }
    const settled = await Promise.allSettled(
      pages.map((page) => read(store, page, section.key, section.type)),
    );
    const failed = settled.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    for (const result of settled) for (const item of result.value) rows.push(item);
  }
  return rows;
}
export async function withProviderInputProjection(cache, run) {
  return withNavigationInputStore(cache, async (memo) => {
    const verifier = await navigationInputProjectionVerifier();
    const work = {
      decodedPages: 0,
      decodedRecords: 0,
      projectedPages: 0,
      projectedRecords: 0,
      reusedPages: 0,
      reusedRecords: 0,
      importedBytes: 0,
      decodeMs: 0,
      proofMs: 0,
      retainMs: 0,
    };
    const read = async (store, original, section, type) => {
      const page = structuredClone(original),
        objects = new Map(),
        started = performance.now();
      const rows = await decodeInputProviderPage(
        {
          get: async (hash) => {
            const bytes = await store.get(hash);
            if (!bytes || digest(bytes) !== hash) throw Error("provider capture object checksum differs");
            objects.set(hash, bytes);
            return bytes;
          },
        },
        page,
      );
      work.decodedPages++;
      work.decodedRecords += rows.length;
      work.decodeMs += performance.now() - started;
      if (!inputSection(section, type)) return rows;
      // File-key wrappers must remain associated with the exact immutable file.
      if (
        section === "files" &&
        rows.some((row) => !Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string")
      )
        throw Error("invalid provider file page");
      const proofStarted = performance.now();
      const proof = await memo.prove({
        ...recordPageRecipe(section, type, page, verifier),
        run: async () => {
          const descriptions = rows.map((row) => recordDescription(encodeInputRecord(row)));
          await memo.store.publishMany([...objects].map(([key, value]) => ({ kind: "objects", key, value })));
          work.importedBytes += [...objects.values()].reduce((n, bytes) => n + bytes.length, 0);
          work.projectedPages++;
          work.projectedRecords += rows.length;
          return { schema: "NavigationInputRecordPage/1", rows: descriptions };
        },
      });
      work.proofMs += performance.now() - proofStarted;
      if (proof.status === "reused") {
        work.reusedPages++;
        work.reusedRecords += rows.length;
      }
      const retainStarted = performance.now();
      try {
        retainInputRecords(section, rows, proof.value.rows);
      } catch (error) {
        throw new ProofIntegrityError("provider input projection differs: " + error.message);
      }
      work.retainMs += performance.now() - retainStarted;
      return rows;
    };
    const result = await run(read);
    if (result && typeof result === "object") metrics.set(result, Object.freeze({ ...work }));
    return result;
  });
}
