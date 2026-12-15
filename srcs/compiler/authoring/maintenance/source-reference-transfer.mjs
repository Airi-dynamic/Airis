/** Cross-document moves retain the old proof, not a second binding system. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { canonical, digest } from "../../storage/content-identity.mjs";
import {
  sourceMetadataPath,
  parseSourceMetadata,
  stringifySourceMetadata,
  sourceRanges,
} from "../../source/metadata/source-metadata.mjs";
import { referenceOwners, frozenRangeResolution } from "../../source/metadata/source-metadata-storage.mjs";
import { internalizeSourceBindings, implicitSourceUnits } from "../../source/bindings/source-implicit.mjs";
import { frozenSourceReader } from "../../source/metadata/source-metadata-files.mjs";
import { annotationSourceIdentity } from "../../../scripts/authoring/comments/code-annotations.mjs";
import { retireSourceReference } from "./source-reference-retirement.mjs";
import { legacyCompatibleSourceResolution } from "../../source/bindings/source-compilation-identity.mjs";
import { commitSources } from "./source-maintenance-store.mjs";
import { displayedFrozenTargets } from "../../source/verification/source-safety.mjs";

export async function transferSourceReference({
  root,
  file,
  markdown,
  sidecar,
  prior,
  metadata,
  task,
  request,
  reader,
  evidence,
  maintain,
}) {
  if (task.reason !== "orphan-reference") throw Error("only orphan tasks support transfer");
  const destination = request.target;
  if (!destination?.document || !destination.reference || !destination.inputHash)
    throw Error("transfer requires target document, reference and current input hash");
  const targetFile = path.resolve(root, destination.document);
  if (targetFile === file) throw Error("same-document moves use retire-reference");
  const targetReport = await maintain({
    root,
    scope: destination.document,
    force: true,
  });
  const result = targetReport.results.find((item) => path.resolve(root, item.document) === targetFile);
  if (!result || result.inputHash !== destination.inputHash) throw Error("stale transfer target input");
  if (!result.applied || targetReport.tasks.length)
    throw Error("transfer target must be natively verified without pending tasks");
  const targetMarkdown = await readFile(targetFile, "utf8"),
    targetSidecar = sourceMetadataPath(targetFile);
  const targetPrior = await readFile(targetSidecar, "utf8"),
    targetMetadata = parseSourceMetadata(targetPrior, { root });
  const replacement = targetMetadata.references[destination.reference];
  const expanded = internalizeSourceBindings(targetMarkdown, targetMetadata),
    owners = referenceOwners(expanded);
  if (
    !replacement ||
    replacement.kind !== "context" ||
    owners.get(destination.reference)?.length !== 1 ||
    replacement.binding?.status !== "verified"
  )
    throw Error("transfer target must have a unique verified context owner");
  if (metadata.references[task.ref]?.kind !== "context")
    throw Error("transfer requires an adjacent source excerpt");
  const sourceOwners = referenceOwners(internalizeSourceBindings(markdown, metadata));
  if (sourceOwners.has(task.ref)) throw Error("only an orphan reference can be transferred");
  const targetReader = await frozenSourceReader(root, targetFile);
  try {
    for (const target of replacement.targets) {
      const current = await targetReader(target);
      const actual = legacyCompatibleSourceResolution(
        frozenRangeResolution(current, sourceRanges(target.lines)),
        target.resolution,
        targetReader.session.lock.projects[current.identity.project].configuration,
      );
      if (canonical(actual) !== canonical(target.resolution))
        throw Error("transfer target frozen source changed");
    }
    const excerpt = implicitSourceUnits(expanded).find(
      (unit) => unit.source === "ref:" + destination.reference,
    )?.excerpt;
    if (!excerpt) throw Error("transfer target has no adjacent source excerpt");
    const identity = (text) =>
      annotationSourceIdentity({
        text,
        language: excerpt.lang,
        meta: excerpt.meta ?? "",
      });
    const sourceText = await displayedFrozenTargets(targetReader, replacement.targets);
    if (canonical(identity(excerpt.value)) !== canonical(identity(sourceText)))
      throw Error("transfer target excerpt differs from frozen source");
    // Reuse the native line-preservation test with an unambiguous foreign key.
    const key = destination.document + "#ref:" + destination.reference;
    const view = {
      ...metadata,
      references: {
        [task.ref]: structuredClone(metadata.references[task.ref]),
        [key]: structuredClone(replacement),
      },
      retiredReferences: { ...metadata.retiredReferences },
    };
    const alignedEvidence = structuredClone(evidence);
    for (const old of view.references[task.ref].targets) {
      const config = reader.session.lock.projects[old.resolution.project].configuration;
      for (const item of alignedEvidence)
        item.resolution = legacyCompatibleSourceResolution(item.resolution, old.resolution, config);
      for (const next of view.references[key].targets)
        next.resolution = legacyCompatibleSourceResolution(next.resolution, old.resolution, config);
    }
    retireSourceReference(
      view,
      task.ref,
      { ...request, replacements: [key] },
      new Map([[key, owners.get(destination.reference)]]),
      alignedEvidence,
      new Map([[key, excerpt]]),
    );
    metadata.retiredReferences ??= {};
    metadata.retiredReferences[task.ref] = view.retiredReferences[task.ref];
    metadata.retiredReferences[task.ref].retirement.transfer = {
      sourceDocument: path.relative(root, file),
      sourceInputHash: request.inputHash,
      targetDocument: destination.document,
      targetReference: destination.reference,
      targetInputHash: destination.inputHash,
    };
    delete metadata.references[task.ref];
    const checkSource = await maintain({
      root,
      scope: request.document,
      force: true,
    });
    const checkTarget = await maintain({
      root,
      scope: destination.document,
      force: true,
    });
    if (
      checkSource.tasks.find((item) => item.id === task.id)?.inputHash !== request.inputHash ||
      checkTarget.results.find((item) => path.resolve(root, item.document) === targetFile)?.inputHash !==
        destination.inputHash ||
      checkTarget.tasks.length
    )
      throw Error("inputs changed during transfer");
    const sourceLockDigest = digest(await readFile(path.join(root, "symbols.lock.json"), "utf8"));
    if (
      canonical(JSON.parse(await readFile(path.join(root, "symbols.lock.json"), "utf8"))) !==
      canonical(reader.session.lock)
    )
      throw Error("frozen source inputs changed during transfer");
    await commitSources(
      root,
      file,
      [
        {
          file: sidecar,
          before: prior,
          after: stringifySourceMetadata(metadata, { root }),
        },
        { file, before: markdown, after: markdown },
        { file: targetSidecar, before: targetPrior, after: targetPrior },
        { file: targetFile, before: targetMarkdown, after: targetMarkdown },
      ],
      { documents: [file, targetFile], sourceLockDigest },
    );
    return {
      version: 3,
      resolved: task.id,
      action: request.action,
      target: destination,
    };
  } finally {
    targetReader.session.close();
  }
}
