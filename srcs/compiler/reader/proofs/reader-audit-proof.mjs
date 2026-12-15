/** Composable immutable ownership of retained protocol pages. Page-set proof
 * excludes index/delivery attachment; the envelope binds those exact inputs.
 * A hot certificate describes owned bytes, not mutable legacy CAS health. */
import path from "node:path";
import { realpath, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ProofMemo } from "../../storage/proofs/proof-memo.mjs";
import { PackedProofStore } from "../../storage/proofs/proof-storage-access.mjs";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { acquireReader } from "../../storage/proofs/proof-storage-access.mjs";
import { invalidateOwnedNavigation } from "../../navigation/navigation-owned-proof.mjs";
import { auditBinding } from "./reader-audit-proof-kernel.mjs";
import { proveReaderAudit } from "./reader-audit-proof-core.mjs";

export async function readerAuditVerifier() {
  const closure = await semanticModuleClosure(["srcs/compiler/reader/proofs/reader-audit-proof-core.mjs"], {
    root: fileURLToPath(new URL("../../../../", import.meta.url)),
    packageLocks: ["srcs/package-lock.json"],
  });
  return keyOf("OwnedReaderAudit/1", process.versions.node, closure.identity);
}
async function healthy(directory) {
  const text = await readFile(path.join(directory, "integrity-state.json"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (text && JSON.parse(text).status !== "passed")
    throw Error("owned navigation store failed scrub; explicit repair and clean scrub required");
}
async function openAuditStore(source, run) {
  const cache = await realpath(source.root),
    directory = path.join(cache, "navigation-owned-v1"),
    release = await acquireReader(cache, { purpose: "owned-reader-audit" });
  const memo = new ProofMemo(directory, { store: new PackedProofStore(directory) });
  try {
    return await memo.store.withLease(async () => {
      await healthy(directory);
      return run({ memo, directory, verifier: await readerAuditVerifier() });
    });
  } catch (error) {
    if (error.code === "PROOF_INTEGRITY")
      await invalidateOwnedNavigation(directory, { operation: "reader-audit", error: error.message });
    throw error;
  } finally {
    try {
      await memo.store.close();
    } finally {
      await release();
    }
  }
}

export async function verifyOwnedReaderAudit(source, descriptor, expected) {
  ({ descriptor, expected } = auditBinding(descriptor, expected));
  const started = performance.now(),
    work = { sourceReads: 0, sourceBytes: 0, decodedPages: 0, decodedRecords: 0 };
  return openAuditStore(source, async ({ memo, directory, verifier }) => {
    const load = async (ref) => {
      const bytes = await source.get(ref.hash);
      work.sourceReads++;
      work.sourceBytes += bytes?.length ?? 0;
      return bytes;
    };
    const proof = await proveReaderAudit(memo, descriptor, expected, {
      verifier,
      load,
      onDecoded: (records) => {
        work.decodedPages++;
        work.decodedRecords += records;
      },
    });
    return {
      schema: "OwnedReaderAuditVerification/1",
      status: proof.status,
      proof: proof.key,
      directory,
      verifier,
      work: { ...work, proofsExecuted: memo.metrics.executed, proofsReused: memo.metrics.reused },
      storage: { ...memo.store.metrics },
      elapsedMs: performance.now() - started,
      boundary:
        "Exact retained response bytes/counts and attachment only; native correctness and coverage remain separate proofs.",
    };
  });
}
