/** Explicit source-backed comment-boundary maintenance; never approves prose quality. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { digest } from "../../storage/content-identity.mjs";
import { sourceDocuments } from "../maintenance/source-maintenance.mjs";
import { planNativeCommentBoundaries } from "./source-comment-boundaries.mjs";
import {
  parseSourceMetadata,
  stringifySourceMetadata,
  sourceMetadataPath,
  verifySourceMetadata,
} from "../../source/metadata/source-metadata.mjs";
import { createSourceSession, frozenSourceReader } from "../../source/metadata/source-metadata-files.mjs";
import { verifiedOriginalExcerpts } from "./comment-source-proof.mjs";
import {
  maintenanceDirectory,
  jsonFile,
  optionalText,
  withSourceLock,
  commitSources,
  recoverSourceTransaction,
} from "../maintenance/source-maintenance-store.mjs";

export async function repairSourceComments({ root, scope = "docs", write = false, publishedOnly = true }) {
  const inventory = await sourceDocuments(root, scope, { publishedOnly });
  const session = await createSourceSession(root);
  const results = [];
  try {
    for (const document of inventory.files) {
      const inspect = async () => {
        const pending = await jsonFile(
          path.join(maintenanceDirectory(root), "transactions", digest(document) + ".json"),
        );
        if (pending && pending.state !== "committed") {
          // Recovery is explicit and must still refer to this frozen build.
          if (!write || pending.sourceLockDigest !== session.lockDigest)
            throw Error("pending source transaction requires recovery against its original frozen binding");
          await recoverSourceTransaction(root, document);
        }
        const sidecar = sourceMetadataPath(document),
          metadataText = await optionalText(sidecar);
        if (metadataText === null) return { status: "unmanaged", changes: [], unresolved: [] };
        const before = await readFile(document, "utf8"),
          metadata = parseSourceMetadata(metadataText, { root });
        const reader = await frozenSourceReader(root, document, { session });
        const plan = await planNativeCommentBoundaries(before, metadata, reader);
        if (plan.unresolved.length)
          return { status: "needs-review", changes: plan.changes, unresolved: plan.unresolved };
        if (!plan.changes.length) return { status: "unchanged", changes: [], unresolved: [] };
        const checked = await verifySourceMetadata(plan.markdown, plan.metadata, reader);
        const failures = [],
          unverified = [];
        await verifiedOriginalExcerpts(plan.markdown, {
          sourceMetadata: plan.metadata,
          readSource: reader,
          onCommentIntegrity: (items) => failures.push(...items),
          onUnverified: (item) => unverified.push(item),
        });
        if (checked.todos.length || failures.length || unverified.length)
          return {
            status: "blocked",
            changes: plan.changes,
            unresolved: [...checked.todos, ...failures, ...unverified],
          };
        if (digest(await readFile(path.join(root, "symbols.lock.json"), "utf8")) !== session.lockDigest)
          throw Error("frozen source binding changed during comment repair");
        if ((await readFile(document, "utf8")) !== before || (await optionalText(sidecar)) !== metadataText)
          throw Error("source document changed during comment repair");
        if (write)
          await commitSources(
            root,
            document,
            [
              { file: document, before, after: plan.markdown },
              {
                file: sidecar,
                before: metadataText,
                after: stringifySourceMetadata(plan.metadata, { root }),
              },
            ],
            { sourceLockDigest: session.lockDigest },
          );
        return { status: write ? "repaired" : "planned", changes: plan.changes, unresolved: [] };
      };
      try {
        const result = write ? await withSourceLock(root, document, inspect) : await inspect();
        results.push({ document: path.relative(root, document), ...result });
      } catch (error) {
        results.push({
          document: path.relative(root, document),
          status: "failed",
          changes: [],
          unresolved: [],
          error: error.message,
        });
      }
    }
    return {
      version: "source-comment-maintenance/1",
      write,
      sourceLockDigest: session.lockDigest,
      documents: results.length,
      changedUnits: results.reduce((sum, r) => sum + (r.status === "repaired" ? r.changes.length : 0), 0),
      counts: Object.fromEntries(
        [...new Set(results.map((r) => r.status))].map((status) => [
          status,
          results.filter((r) => r.status === status).length,
        ]),
      ),
      blocked: results.some((r) => ["needs-review", "blocked", "failed"].includes(r.status)),
      explanationQuality: "not-assessed",
      metrics: { ...session.metrics },
      results,
    };
  } finally {
    session.close();
  }
}
