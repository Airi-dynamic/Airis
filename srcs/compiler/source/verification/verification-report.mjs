/** Small diagnostics after (never instead of) committed output verification.
 * The transaction receipt keeps the complete ownership maps. Returning those
 * maps through IPC and duplicating them in every audit report served no check.
 */
import { outputManifestDigest, outputManifestRecord } from "../../output/output-manifest.mjs";

export function verifiedArtifactReport(receipt, outputs, { mode, elapsedMs } = {}) {
  if (
    !receipt?.generation ||
    !["full", "fast"].includes(mode) ||
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0
  )
    throw Error("invalid completed artifact verification");
  const outputCount = Object.keys(outputManifestRecord(outputs)).length;
  const collections = Object.fromEntries(
    Object.entries(receipt.collections ?? {}).map(([name, collection]) => [
      name,
      {
        input: collection.input,
        publicationKey: collection.publicationKey,
        documentCount: Object.keys(collection.docs ?? {}).length,
        outputCount: Object.keys(outputManifestRecord(collection.outputs ?? {})).length,
        manifest: outputManifestDigest(collection.outputs ?? {}),
      },
    ]),
  );
  return {
    generation: receipt.generation,
    committed: true,
    collections,
    outputCount,
    verification: { mode, outputCount, manifest: outputManifestDigest(outputs), elapsedMs },
    timings: { "verification.outputs": elapsedMs },
  };
}
