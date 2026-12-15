import path from "node:path";
import { sourceMarkdownAst } from "../../authoring/maintenance/source-markdown-ast.mjs";
import { resolveSourceMetadata } from "../../source/metadata/source-metadata-model.mjs";
import { hydrateSourceTask } from "../../source/metadata/source-metadata-reference.mjs";
import { parseSourceMetadata } from "../../source/metadata/source-metadata.mjs";
import { readerNavigationOutline } from "./reader-navigation-outline.mjs";

/** The caller's entries are owned by this capture: readDocumentSources already
 * authenticated these exact sidecar bytes and all addressed objects this phase.
 * Path and current snapshot digest select reuse; missing/mismatched inputs keep
 * the full ordinary evidence reader. No serialized flag grants admission. */
export async function captureNavigationOutline({
  root,
  file,
  sourceHash,
  markdownBytes,
  metadataFile,
  metadataHash,
  metadataBytes,
  snapshot,
  config,
  algorithm,
  sourceInputs,
  captured,
  sourceMetadataStore,
  runOutline,
  cache,
  portalOutlineKey,
}) {
  const current = sourceInputs?.get(file),
    handoff = current?.navigationOutline;
  const reviewVersion = config.pipeline === "review",
    documentIdentity = path.relative(root, file).split(path.sep).join("/");
  if (
    current?.owner === snapshot &&
    current.root === root &&
    current.sourcePath === file &&
    handoff?.owner === snapshot &&
    current.navigationPhase &&
    handoff.phase === current.navigationPhase &&
    handoff.root === root &&
    handoff.sourcePath === file &&
    handoff.markdownHash === sourceHash &&
    handoff.metadataHash === metadataHash &&
    handoff.recipe === algorithm &&
    handoff.documentIdentity === documentIdentity &&
    handoff.reviewVersion === reviewVersion
  ) {
    snapshot.counters.sourceNavigationOutlineReused =
      (snapshot.counters.sourceNavigationOutlineReused ?? 0) + 1;
    // File-key expansion below owns its rows, never the phase's received value.
    return structuredClone(handoff.projection);
  }
  const owned =
    current?.owner === snapshot && current.root === root && current.sourcePath === file ? current : captured;
  const capturedMetadata =
    owned?.sourceMetadataHash === metadataHash &&
    (owned.sourceMetadataReference || owned.sourceMetadata != null);
  if (runOutline)
    return runOutline({
      owner: snapshot,
      root,
      file,
      sourceHash,
      metadataHash,
      reviewVersion,
      markdown: () => snapshot.text(file),
      markdownBytes,
      metadataBytes,
      ...(metadataHash
        ? capturedMetadata
          ? {
              sourceMetadata: owned.sourceMetadata,
              sourceMetadataReference: owned.sourceMetadataReference,
              sourceMetadataHash: owned.sourceMetadataHash,
              sourceMetadataRoot: sourceMetadataStore?.root,
            }
          : { metadataText: () => snapshot.text(metadataFile) }
        : {}),
      metadataCacheRoot: cache,
      portalOutlineKey,
    });
  const source = await snapshot.text(file);
  let metadata;
  if (metadataHash) {
    // Preserve the exact capture owner check and the existing phase-local
    // document map. A lazy descriptor is authenticated through its own codec;
    // it must not force a second YAML parse or an archival-tree expansion.
    metadata = capturedMetadata
      ? (await hydrateSourceTask(sourceMetadataStore, owned)).sourceMetadata
      : parseSourceMetadata(await snapshot.text(metadataFile), { root, buildOnly: true });
  }
  const tree = sourceMarkdownAst(source);
  const plan = metadata ? resolveSourceMetadata(source, metadata, { tree }) : null;
  return readerNavigationOutline({ source, file, tree, plan, reviewVersion });
}
