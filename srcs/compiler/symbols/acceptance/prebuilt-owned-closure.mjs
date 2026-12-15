/** Same-root hot validation owns the payload closure, not merely a report
 * about files in a mutable cache. Source/workspace and semantic evidence are
 * validated by the prebuild caller and remain separate requirements. */
import path from "node:path";
import { realpath } from "node:fs/promises";
import { acquireReader } from "../../storage/cache/disk-lifecycle.mjs";
import { OwnedNavigationProofs } from "../../navigation/navigation-owned-proof.mjs";
export async function verifyOwnedPrebuiltClosure(graph, ref, { concurrency = 8 } = {}) {
  const cache = await realpath(graph.store.root),
    directory = path.join(cache, "navigation-owned-v1");
  const release = await acquireReader(cache, { purpose: "prebuilt-owned-closure" });
  const proofs = new OwnedNavigationProofs(directory, { packed: true, concurrency });
  try {
    const verification = await proofs.verify(ref, { load: (child) => graph.store.get(child.hash) });
    return {
      ...verification,
      schema: "PrebuiltOwnedClosure/1",
      directory,
      storage: { ...proofs.memo.store.metrics },
    };
  } finally {
    try {
      await proofs.close();
    } finally {
      await release();
    }
  }
}
