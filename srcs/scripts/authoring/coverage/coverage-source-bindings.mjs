/** Read-only adapter for the compiler's durable Context range bindings. */
import fs from "node:fs";
import path from "node:path";
import { documentLocation } from "../../project-location.mjs";
import {
  expandSourceMetadata,
  parseSourceMetadata,
  sourceMetadataPath,
  sourceRanges,
} from "../../../compiler/source/metadata/source-metadata.mjs";
import { implicitSourceUnits } from "../../../compiler/source/bindings/source-implicit.mjs";
import { frozenRangeResolution } from "../../../compiler/source/metadata/source-metadata-storage.mjs";
import { resolveSymbolSource } from "../../../compiler/source/bindings/source-bindings.mjs";
import { canonical } from "../../../compiler/storage/store.mjs";
import {
  sourceCompilationDigest,
  legacyCompatibleSourceResolution,
} from "../../../compiler/source/bindings/source-compilation-identity.mjs";

export function coverageBindingInputs(document) {
  const location = documentLocation(document);
  // Standalone, non-project coverage fixtures have no compiler sidecar layout.
  if (!location) return null;
  const metadataFile = sourceMetadataPath(document);
  if (!fs.existsSync(metadataFile)) return null;
  const { root, relative } = location;
  const lockFile = path.join(root, "symbols.lock.json");
  return {
    root,
    relative,
    metadataFile,
    metadataText: fs.readFileSync(metadataFile, "utf8"),
    lockFile,
    lockText: fs.readFileSync(lockFile, "utf8"),
  };
}

/** Preserve authored line coordinates while reusing the compiler's association
 * and expansion rules. Coverage and source maintenance check source evidence;
 * neither maintains explanation approval state or proves prose semantics. */
export function coverageSourceBindings(document, markdown, sourceView, resolveSource) {
  const inputs = coverageBindingInputs(document);
  if (!inputs) return new Map();
  const metadata = parseSourceMetadata(inputs.metadataText, { root: inputs.root });
  const expanded = expandSourceMetadata(markdown, metadata);
  const lock = JSON.parse(inputs.lockText);
  const collection = path.dirname(inputs.relative).split(path.sep).join("/");
  const binding = lock.collections?.[collection]?.documents?.[path.basename(document)];
  if (!binding) throw Error(`missing exact source binding for ${document}`);
  for (const id of expanded.used) {
    const entry = metadata.references[id];
    if (entry.binding && entry.binding.status !== "verified")
      throw Error(`unverified coverage source binding: ${id}`);
    for (const target of entry.targets) {
      const mapped = resolveSymbolSource(binding, target.source, target.lines);
      const project = lock.projects?.[mapped.project];
      const file = resolveSource(target.source);
      if (!project || !file || !sourceView) throw Error(`coverage binding has no frozen Git source: ${id}`);
      const expectedRoot = fs.realpathSync(path.resolve(inputs.root, project.root));
      if (!sourceView.matchesBinding(file, expectedRoot, project.revision, mapped.source))
        throw Error(`coverage history and source lock disagree: ${id}`);
      const current = {
        identity: {
          project: mapped.project,
          revision: project.revision,
          configurationDigest: sourceCompilationDigest(project.configuration),
          file: mapped.source,
          variant: target.variant ?? null,
        },
        text: sourceView.readFile(file),
      };
      const proven = frozenRangeResolution(current, sourceRanges(target.lines));
      if (
        canonical(target.resolution) !==
        canonical(legacyCompatibleSourceResolution(proven, target.resolution, project.configuration))
      )
        throw Error(`stale coverage source evidence: ${id}`);
    }
  }
  const original = implicitSourceUnits(markdown);
  const restored = implicitSourceUnits(expanded.markdown);
  if (original.length !== restored.length) throw Error("source expansion changed Context count");
  return new Map(
    original.flatMap((unit, index) => {
      const restoredUnit = restored[index];
      return !unit.lines && restoredUnit.lines
        ? [[unit.node.position.start.line, { source: restoredUnit.source, lines: restoredUnit.lines }]]
        : [];
    }),
  );
}
