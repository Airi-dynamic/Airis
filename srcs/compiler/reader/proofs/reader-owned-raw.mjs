/** Import already-authenticated encoded pages, never re-serialize old answers.
 * The ephemeral ownership handle is issued only for immutable record arrays. */
import path from "node:path";
import { PackedProofStore } from "../../storage/proofs/proof-storage-access.mjs";
import { ProofIntegrityError } from "../../storage/proofs/proof-memo.mjs";
import { acquireReader } from "../../storage/proofs/proof-storage-access.mjs";
import { canonical } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/storage-access.mjs";
import { retainedRawPages } from "./reader-raw-pages.mjs";
import { readRawQueryBytes } from "../../storage/query/raw-query-codec.mjs";
export async function* iterateOwnedRawPages(groups, work) {
  // Iterators hold leases until exhaustion or return()/cancellation, not merely
  // while fetching the first page. Every actual read authenticates its bytes.
  const owners = new Map();
  try {
    for (const { owner, description } of groups) {
      let held = owners.get(owner);
      if (!held) {
        const directory = path.join(owner, "navigation-owned-v1"),
          release = await acquireReader(owner, { purpose: "read-retained-raw-pages" });
        held = { directory, release };
        owners.set(owner, held);
        held.ownedRelease = await acquireReader(directory, { purpose: "iterate-retained-raw-pages" });
        held.store = new PackedProofStore(directory);
      }
      const { store, directory } = held,
        adapter = { get: (hash) => store.read("objects", hash) };
      // Both leases span consumer yields; decoding stays page-at-a-time.
      for (const page of description.pages) {
        let rows;
        try {
          rows = await store.withLease(async () => {
            const bytes = await readRawQueryBytes(adapter, page.ref);
            if (bytes.length !== page.bytes) throw new ProofIntegrityError("deferred raw page bytes differ");
            const rows = JSON.parse(bytes);
            if (!Array.isArray(rows) || rows.length !== page.records)
              throw new ProofIntegrityError("deferred raw page count differs");
            return rows;
          });
        } catch (error) {
          await atomicWrite(
            path.join(directory, "integrity-state.json"),
            canonical({
              schema: "OwnedNavigationIntegrity/1",
              status: "failed",
              failure: { operation: "deferred-raw-read", message: error.message },
              recovery: "Explicit repair and a successful exclusive scrub are required.",
            }),
          );
          throw error;
        }
        work.decodedPages++;
        work.decodedRecords += rows.length;
        for (const row of rows) yield row;
      }
    }
  } finally {
    await Promise.all(
      [...owners.values()].map(async (held) => {
        try {
          await held.store?.close();
        } finally {
          try {
            await held.ownedRelease?.();
          } finally {
            await held.release();
          }
        }
      }),
    );
  }
}
export async function importRetainedRawPages(target, records) {
  const groups = retainedRawPages(records);
  if (!groups) return null;
  return { records: records.length, pages: await importOwnedPageGroups(target, groups) };
}
/** Only completed producer handles call this copy boundary. Every copied byte
 * is checked; no directory timestamp or target-exists shortcut certifies it. */
export async function importOwnedPageGroups(target, groups) {
  const pages = [],
    owners = new Map();
  for (const { owner, description } of groups) {
    if (typeof owner !== "string" || !path.isAbsolute(owner)) throw Error("retained raw owner missing");
    pages.push(...description.pages);
    const refs = owners.get(owner) ?? [];
    refs.push(...description.pages.map((page) => page.ref));
    owners.set(owner, refs);
  }
  for (const [owner, refs] of owners) {
    const release = await acquireReader(owner, { purpose: "copy-retained-raw-pages" }),
      directory = path.join(owner, "navigation-owned-v1");
    const store = new PackedProofStore(directory),
      seen = new Set();
    try {
      await store.withLease(async () => {
        async function copy(ref) {
          const hash = typeof ref === "string" ? ref : ref.hash;
          if (seen.has(hash)) return;
          seen.add(hash);
          const bytes = await store.read("objects", hash);
          if (!bytes) throw new ProofIntegrityError("missing retained raw page: " + hash);
          if (ref?.encoding === "raw-query-pages/1") {
            const manifest = JSON.parse(bytes);
            if (manifest.version !== 1 || manifest.bytes !== ref.bytes || !Array.isArray(manifest.pages))
              throw new ProofIntegrityError("invalid retained raw page manifest");
            for (const page of manifest.pages) await copy(page.ref);
          }
          if ((await target.put(bytes)) !== hash) throw Error("raw page import changed content identity");
        }
        for (const ref of refs) await copy(ref);
      });
    } catch (error) {
      if (error.code === "PROOF_INTEGRITY")
        await atomicWrite(
          path.join(directory, "integrity-state.json"),
          canonical({
            schema: "OwnedNavigationIntegrity/1",
            status: "failed",
            failure: { operation: "raw-page-import", message: error.message },
            recovery: "Explicit repair and a successful exclusive scrub are required.",
          }),
        );
      throw error;
    } finally {
      try {
        await store.close();
      } finally {
        await release();
      }
    }
  }
  return pages;
}
