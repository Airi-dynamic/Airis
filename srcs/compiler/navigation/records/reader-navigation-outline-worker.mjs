import "../../content/content-store-host.mjs";
import { parentPort, workerData } from "node:worker_threads";
import { ContentStore, CompilerSession } from "../../storage/storage-access.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { hydrateSourceTask } from "../../source/metadata/source-metadata-reference.mjs";
import { parseSourceMetadata } from "../../source/metadata/source-metadata.mjs";
import { resolveSourceMetadata } from "../../source/metadata/source-metadata-model.mjs";
import { sourceMarkdownAst } from "../../authoring/maintenance/source-markdown-ast.mjs";
import { readerNavigationOutline } from "./reader-navigation-outline.mjs";
import { documentOutline } from "../../../render/reader/document-outline.mjs";
import { serializeError } from "../../execution/diagnostics.mjs";
import { withWorkerObservation, workerObservationFinal } from "../../../platform/worker-observation.mjs";
import { withTask } from "../../../platform/task-progress.mjs";

process.env.AIRI_COMPILER_RESOURCES = JSON.stringify(workerData.resourcePlan);
const metrics = {};
try {
  const projection = await withWorkerObservation(workerData.observation, () =>
    withTask(
      "采集文档目录",
      async () => {
        const { markdown: source, file, metadataHash, reviewVersion } = workerData;
        if (digest(source) !== workerData.sourceHash)
          throw Error("navigation Markdown does not match its captured digest");
        const began = performance.now();
        let metadata;
        if (metadataHash) {
          if (workerData.metadataText !== undefined) {
            if (digest(workerData.metadataText) !== metadataHash)
              throw Error("navigation metadata does not match its captured digest");
            metadata = parseSourceMetadata(workerData.metadataText, {
              root: workerData.root,
              buildOnly: true,
            });
          } else {
            metadata = (
              await hydrateSourceTask(
                workerData.sourceMetadataRoot ? new ContentStore(workerData.sourceMetadataRoot) : undefined,
                workerData,
              )
            ).sourceMetadata;
          }
        }
        metrics.sourceNavigationMetadataMs = performance.now() - began;
        const parseBegan = performance.now(),
          tree = sourceMarkdownAst(source);
        metrics.sourceNavigationParseMs = performance.now() - parseBegan;
        const outlineBegan = performance.now();
        const plan = metadata ? resolveSourceMetadata(source, metadata, { tree }) : null;
        const value = readerNavigationOutline({ source, file, tree, plan, reviewVersion });
        metrics.sourceNavigationOutlineMs = performance.now() - outlineBegan;
        // Same optional memo as the proof-miss AST handoff. The portal's normal
        // consumer retries a failed memo; source admission never depends on it.
        if (workerData.portalOutlineKey && workerData.metadataCacheRoot) {
          const portalBegan = performance.now();
          try {
            await new CompilerSession(workerData.metadataCacheRoot, { force: true }).node(
              "portal-document-outline",
              1,
              { hash: workerData.sourceHash },
              [workerData.portalOutlineKey],
              () => documentOutline(source, { tree }),
            );
            metrics.sourcePortalOutlineComputed = 1;
          } catch {
            metrics.sourcePortalOutlineFallback = 1;
          }
          metrics.sourcePortalOutlineMs = performance.now() - portalBegan;
        }
        return value;
      },
      { object: workerData.file, action: "采集文档目录" },
    ),
  );
  parentPort.postMessage({
    projection,
    metrics,
    observationFinal: workerObservationFinal(workerData.observation),
  });
} catch (error) {
  parentPort.postMessage({
    error: serializeError(error),
    observationFinal: workerObservationFinal(workerData.observation),
  });
}
