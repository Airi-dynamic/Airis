import { task, taskDiagnostic } from "../../../platform/task-progress.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transferableAbortSignal } from "node:util";
import { readdir, readFile, realpath, lstat } from "node:fs/promises";
import { loadCollectionConfig } from "../../../scripts/config-runtime.mjs";
import { documentMode } from "../../../scripts/page/document-catalog.mjs";
import { digest, canonical } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import {
  contexts,
  importSourceMetadata,
  expandSourceMetadata,
  restoreInlineSources,
  parseSourceMetadata,
  stringifySourceMetadata,
  sourceMetadataPath,
  sourceRanges,
  SOURCE_METADATA_DIRECTORY,
  sourceDocumentPath,
  assertSourceLockLayout,
} from "../../source/metadata/source-metadata.mjs";
import {
  referenceOwners,
  upgradeMetadata,
  sameBuildContext,
  snippetMatcher,
  SOURCE_STORAGE,
  frozenRangeResolution,
  retainedSourceMatches,
} from "../../source/metadata/source-metadata-storage.mjs";
import {
  createSourceSession,
  frozenSourceReader,
  sourceProjectEpoch,
} from "../../source/metadata/source-metadata-files.mjs";
import { sourceSafetyInput } from "../../source/verification/source-safety.mjs";
import {
  maintenanceDirectory,
  optionalText,
  jsonFile,
  withSourceLock,
  commitSources,
  recoverSourceTransaction,
} from "./source-maintenance-store.mjs";
import { sourceSymbolAnchors, semanticRelocationCandidates } from "./source-maintenance-symbols.mjs";
import {
  externalizeSourceBindings,
  implicitSourceUnits,
  internalizeSourceBindings,
} from "../../source/bindings/source-implicit.mjs";
import { mapExcerptLines, prepareSourceLines } from "../../symbols/providers/symbols-remark.mjs";
import { compilerResources, cpuWorkers, mapPool } from "../../../scripts/config/hardware.mjs";
import { runWorkerTask } from "../../execution/workers/run-worker-task.mjs";
import { validateSourceTransitions, verifySourceTransition } from "./source-epoch-transition.mjs";
import { frozenSourceInventory } from "../../source/inputs/source-frozen-inventory.mjs";
import { validateSourceDocumentArchives } from "./source-document-archive.mjs";

export const MAINTENANCE_ABI = "source-maintenance/7";
const SOURCE_DOCUMENT_WORKER_BYTES = 512 * 2 ** 20;
const SOURCE_DOCUMENT_WORKER = fileURLToPath(new URL("./source-maintenance-worker.mjs", import.meta.url));
function sameResolutionEvidence(a, b) {
  const omitCollectorIdentity = ({ configurationDigest: _configurationDigest, ...rest }) => rest;
  return canonical(omitCollectorIdentity(a)) === canonical(omitCollectorIdentity(b));
}
export async function sourceDocuments(root, scope = "docs", { publishedOnly = false, frozenInputs } = {}) {
  await assertSourceLockLayout(root);
  const base = path.join(root, "docs"),
    requested = path.resolve(root, scope);
  if (requested !== base && !requested.startsWith(base + path.sep))
    throw Error("source scope must be within docs/");
  const files = [],
    sidecars = [],
    excluded = [],
    excludedUnpublished = [],
    excludedUnmanaged = [];
  if (frozenInputs) {
    const inventory = await frozenSourceInventory(root, scope, frozenInputs);
    // Releases audit exact emitted pages, not a publishedOnly subtree walk.
    if (publishedOnly) throw Error("frozen source audit requires exact emitted scope");
    for (const name of inventory.names) {
      if (name.endsWith(".md")) files.push(path.join(root, name));
      else if (name.endsWith(".sources.yaml")) sidecars.push(path.join(root, name));
    }
    const legacySidecars = sidecars.splice(0);
    sidecars.push(...inventory.lockNames.map((name) => path.join(root, name)));
    return {
      files,
      sidecars,
      legacySidecars,
      excludedLocks: [],
      excluded,
      excludedUnpublished,
      excludedUnmanaged,
    };
  }
  async function visit(file, exclusion = null) {
    const info = await lstat(file);
    if (info.isSymbolicLink()) throw Error(`source scope contains symlink: ${file}`);
    if (info.isDirectory()) {
      if (publishedOnly) {
        const collection = await optionalText(path.join(file, "collection.yaml"));
        if (collection !== null) {
          const config = loadCollectionConfig(file, root);
          exclusion = config.symbols === "off" && !config.projectSources?.length ? "unmanaged" : null;
        }
      }
      for (const name of (await readdir(file)).sort()) await visit(path.join(file, name), exclusion);
    } else if (file.endsWith(".md")) {
      const config = loadCollectionConfig(path.dirname(file), root),
        mode = documentMode(config, path.basename(file));
      if (publishedOnly ? !config.publish || mode !== "publish" : mode === "off" && requested !== file)
        exclusion = "unpublished";
      if (config.pipeline === "review") exclusion = "unmanaged";
      if (!exclusion) files.push(file);
      else {
        excluded.push(file);
        (exclusion === "unpublished" ? excludedUnpublished : excludedUnmanaged).push(file);
      }
    } else if (file.endsWith(".sources.yaml") && !exclusion) sidecars.push(file);
  }
  if (!(await realpath(requested)).startsWith((await realpath(root)) + path.sep))
    throw Error("source scope escapes workspace");
  await visit(requested);
  const legacySidecars = sidecars.splice(0),
    excludedLocks = [];
  const info = await lstat(requested);
  const lockScope = info.isDirectory()
    ? path.join(root, SOURCE_METADATA_DIRECTORY, path.relative(base, requested))
    : sourceMetadataPath(requested);
  async function visitLocks(file) {
    const info = await lstat(file).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink()) throw Error(`source lock contains symlink: ${file}`);
    if (info.isDirectory()) {
      for (const name of (await readdir(file)).sort()) await visitLocks(path.join(file, name));
    } else if (file.endsWith(".yaml")) {
      if (excluded.includes(sourceDocumentPath(file, root))) excludedLocks.push(file);
      else sidecars.push(file);
    }
  }
  await visitLocks(lockScope);
  return {
    files,
    sidecars,
    legacySidecars,
    excludedLocks,
    excluded,
    excludedUnpublished,
    excludedUnmanaged,
  };
}

function resolution(current, lines) {
  return frozenRangeResolution(current, sourceRanges(lines));
}
const explanationOnly = (md) => md.replace(/^\s*(?:source|@source|lines):.*(?:\r?\n|$)/gmu, "");
function inferredExcerptLines(excerpt, source) {
  if (!excerpt?.value?.trim()) throw Error("file-only source binding has no adjacent code excerpt");
  const language = excerpt.lang ?? "text",
    prepared = prepareSourceLines(source, language);
  if (!prepared.rows.length) throw Error("frozen source file is empty");
  const mapping = mapExcerptLines(
      excerpt.value,
      source,
      `L1-L${prepared.rows.length}`,
      language,
      prepared,
      excerpt.meta ?? "",
    ),
    offsets = mapping.flatMap(([, row]) => row.segments.map((segment) => segment[2]));
  if (!offsets.length) throw Error("code excerpt has no uniquely mapped source lines");
  const rowAt = (offset) => {
    let low = 0,
      high = prepared.offsets.length;
    while (low + 1 < high) {
      const middle = (low + high) >> 1;
      if (prepared.offsets[middle] <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  };
  const rows = offsets.map(rowAt);
  return `L${Math.min(...rows)}-L${Math.max(...rows)}`;
}
function taskFor(document, inputHash, reason, details = {}) {
  const task = { document, inputHash, reason, ...details };
  task.id = "t-" + digest(canonical([document, details.ref ?? details.unit ?? null, reason])).slice(0, 24);
  task.fingerprint = digest(canonical(task));
  task.allowed =
    reason === "build-context-review"
      ? ["review-build-context", "repair-input", "defer"]
      : reason === "binding-candidates"
        ? ["select-candidate"]
        : reason === "orphan-reference"
          ? [
              "retire-reference",
              "transfer-reference",
              "supersede-version",
              "retire-deleted-source",
              "repair-input",
              "defer",
            ]
          : ["repair-input", "defer"];
  return task;
}

export async function maintainDocument({
  root,
  file,
  session,
  write = false,
  select,
  force = false,
  algorithm = MAINTENANCE_ABI,
  transitions,
  signal,
}) {
  signal?.throwIfAborted();
  const transitionProjects = validateSourceTransitions(session, transitions);
  const action = async () => {
    signal?.throwIfAborted();
    if (write) await recoverSourceTransaction(root, file);
    const original = await readFile(file, "utf8"),
      sidecar = sourceMetadataPath(file),
      prior = await optionalText(sidecar);
    // Archives are immutable proof inputs, not a cache-side log. Re-read them
    // even when the active document's maintenance result could be reused.
    if (prior) await validateSourceDocumentArchives(root, parseSourceMetadata(prior, { root }));
    const document = path.relative(root, file),
      collection = path.posix.dirname(path.relative(path.join(root, "docs"), file));
    const binding = session.lock.collections[collection]?.documents[path.basename(file)];
    const projectIds = new Set(
      [
        binding?.project,
        ...(binding?.sources ?? []).map((s) => s.project),
        ...(binding?.contextProjects ?? []).map((s) => s.project),
        ...transitionProjects.flatMap((item) => [item.from, item.to]),
      ].filter(Boolean),
    );
    const dependencies = await Promise.all(
      [...projectIds]
        .sort()
        .map(async (id) => [id, session.lock.projects[id], await sourceProjectEpoch(root, session, id)]),
    );
    const transitionDigest = digest(canonical([transitions ?? null, sourceSafetyInput(root)]));
    const inputHash = digest(
      canonical([algorithm, original, prior, binding ?? null, dependencies, transitionDigest]),
    );
    const dependencyHash = digest(canonical([algorithm, binding ?? null, dependencies, transitionDigest]));
    const cacheFile = path.join(maintenanceDirectory(root), "documents", digest(document) + ".json");
    let cached = !force && (await jsonFile(cacheFile).catch(() => null));
    if (cached && cached.checksum !== digest(canonical({ ...cached, checksum: undefined }))) cached = null;
    const reuseProofs =
      cached?.dependencyHash === dependencyHash && !dependencies.some(([, p]) => p?.kind === "local");
    const proofs = {};
    // Local trees must be revalidated, even if their declaration did not change.
    if (
      cached?.inputHash === inputHash &&
      !dependencies.some(([, p]) => p?.kind === "local") &&
      (!write || cached.applied) &&
      !select
    )
      return {
        ...cached,
        cacheHit: true,
        changed: false,
        imported: 0,
        relocated: 0,
        restoredInline: 0,
      };
    let markdown = original,
      metadata = prior ? parseSourceMetadata(prior, { root }) : { version: 1, references: {} };
    let metadataChanged =
      metadata.version >= 2 && ![SOURCE_STORAGE, "shared-source-objects/1"].includes(metadata.storage);
    const tasks = [],
      oldExpanded = expandSourceMetadata(original, metadata).markdown;
    const restored = restoreInlineSources(markdown, metadata);
    markdown = restored.markdown;
    metadata = restored.metadata;
    metadataChanged ||= restored.restored > 0;
    markdown = internalizeSourceBindings(markdown, metadata, {
      allowUnbound: true,
    });
    const counts = {
      imported: 0,
      escrowed: 0,
      relocated: 0,
      restoredInline: restored.restored,
      verified: 0,
      explicit: 0,
      unbound: 0,
      versionRebound: 0,
    };
    let reader;
    const read = async (target) => {
      signal?.throwIfAborted();
      return (reader ??= await frozenSourceReader(root, file, { session }))(target);
    };
    const ownersBefore = referenceOwners(markdown);
    for (const [id, entry] of Object.entries(metadata.references)) {
      signal?.throwIfAborted();
      if (ownersBefore.get(id)?.length !== 1) {
        tasks.push(
          taskFor(
            document,
            inputHash,
            ownersBefore.has(id) ? "duplicate-reference-owner" : "orphan-reference",
            {
              ref: id,
              // Preserve the orphan's complete evidence for a leased,
              // fact-by-fact structural retirement decision.
              implicit: structuredClone(entry.implicit),
              targets: structuredClone(entry.targets),
            },
          ),
        );
        continue;
      }
      for (const target of entry.targets) {
        const proofKey = digest(canonical(target));
        if (reuseProofs && cached.proofs?.[proofKey] === true) {
          counts.verified++;
          proofs[proofKey] = true;
          continue;
        }
        try {
          let current, relocatedSource;
          try {
            current = await read(target);
          } catch (error) {
            const alternatives = (await reader?.relocationTargets(target)) ?? [];
            if (alternatives.length !== 1) throw error;
            const candidate = await read(alternatives[0]);
            if (digest(candidate.text) !== target.resolution?.sourceDigest) throw error;
            current = candidate;
            relocatedSource = alternatives[0].source;
          }
          const previous = target.resolution;
          let now;
          try {
            now = resolution(current, target.lines);
          } catch {
            /* Try retained exact snippets below. */
          }
          if (canonical(previous ?? null) !== canonical(now ?? null)) {
            if (!previous && entry.binding?.status === "unresolved" && now) {
              target.resolution = now;
              entry.binding = {
                status: "verified",
                basis: "recovered-explicit-range",
              };
              metadataChanged = true;
            } else if (
              previous &&
              now &&
              sameResolutionEvidence(previous, now) &&
              (current.acceptsConfigurationDigest?.(previous.configurationDigest) ??
                current.compatibleConfigurationDigests?.has(previous.configurationDigest)) &&
              sameBuildContext(
                {
                  ...previous,
                  configurationDigest: current.identity.configurationDigest,
                },
                current.identity,
              )
            ) {
              // The exact source/revision/variant and resolved fragments were
              // re-read above. Only a collector-local header context or worker
              // setting changed, so refresh the stored identity without
              // manufacturing thousands of manual-review tasks.
              target.resolution = now;
              metadataChanged = true;
            } else {
              const transition =
                previous &&
                (await verifySourceTransition(root, file, session, transitions, previous, current));
              if (!previous || (!sameBuildContext(previous, current.identity) && !transition)) {
                const error = Error("source/build context changed; explicit review required");
                if (previous)
                  error.buildContextReview = {
                    target: { source: target.source, lines: target.lines },
                    previous: structuredClone(previous),
                    current: structuredClone(current.identity),
                  };
                throw error;
              }
              const key = digest(current.text);
              session.matchers ??= new Map();
              if (!session.matchers.has(key)) session.matchers.set(key, snippetMatcher(current.text));
              const matches = retainedSourceMatches(previous, current.text, session.matchers.get(key));
              if (matches.some((m) => m.length !== 1)) {
                const semantic = await semanticRelocationCandidates(
                  root,
                  session,
                  current.identity,
                  target.semantic,
                );
                tasks.push(
                  taskFor(document, inputHash, "binding-candidates", {
                    ref: id,
                    target: { source: target.source, lines: target.lines },
                    previous,
                    candidates: matches,
                    semantic,
                  }),
                );
                continue;
              }
              // Revision changes are explicit lock changes, never initiated here.
              const lines = matches.map((m) => `L${m[0].first}-L${m[0].last}`).join(",");
              const mapped = await read({
                ...target,
                source: relocatedSource ?? target.source,
                lines,
              });
              if (canonical(mapped.identity) !== canonical(current.identity))
                throw Error("relocated range changes historical build binding");
              now = resolution(current, lines);
              target.source = relocatedSource ?? target.source;
              target.lines = lines;
              target.resolution = now;
              metadataChanged = true;
              counts.relocated++;
              if (transition) counts.versionRebound++;
            }
          }
          counts.verified++;
          if (
            entry.kind === "context" &&
            (!target.semantic ||
              ["failed", "unavailable"].includes(target.semantic.status) ||
              counts.relocated)
          ) {
            const semantic = await sourceSymbolAnchors(
              root,
              session,
              current,
              sourceRanges(target.lines)[0][0],
            );
            if (canonical(semantic) !== canonical(target.semantic)) {
              target.semantic = semantic;
              metadataChanged = true;
            }
          }
          proofs[digest(canonical(target))] = true;
        } catch (error) {
          signal?.throwIfAborted();
          tasks.push(
            taskFor(
              document,
              inputHash,
              error.buildContextReview ? "build-context-review" : "source-unavailable",
              {
                ref: id,
                source: target.source,
                error: error.message,
                ...error.buildContextReview,
              },
            ),
          );
        }
      }
    }
    // Only upgrade existing metadata whose original whole-unit owner still verifies.
    if (
      metadata.version !== 3 &&
      Object.keys(metadata.references).length &&
      !tasks.some((t) => /owner|orphan/u.test(t.reason))
    ) {
      metadata = upgradeMetadata(markdown, metadata);
      metadataChanged = true;
    }
    const replacements = [],
      reservedIds = new Set(Object.keys(metadata.references));
    const implicit = new Map(
      implicitSourceUnits(markdown).map((unit) => [unit.node.position.start.offset, unit]),
    );
    for (const node of contexts(markdown)) {
      signal?.throwIfAborted();
      const source = /^source:\s*(.+)$/mu.exec(node.value)?.[1],
        explicitLines = /^lines:\s*(.+)$/mu.exec(node.value)?.[1];
      if (source?.startsWith("ref:")) continue;
      if (!source) {
        counts.unbound++;
        continue;
      }
      counts.explicit++;
      let lines = explicitLines;
      const unit = `${source}:${lines ?? "implicit"}`;
      if (select && select !== unit) continue;
      const block = markdown.slice(node.position.start.offset, node.position.end.offset);
      let legacyBlock = block;
      try {
        if (!lines) {
          const sourceFile = await read({ source, lines: "L1" });
          lines = inferredExcerptLines(
            implicit.get(node.position.start.offset)?.excerpt,
            sourceFile.displayText ?? sourceFile.text,
          );
        }
        legacyBlock = explicitLines
          ? block
          : block.replace(/^source:[^\r\n]*$/mu, (line) => `${line}\nlines: ${lines}`);
        const candidate = importSourceMetadata(legacyBlock, {
          reservedIds,
        });
        const added = Object.keys(candidate.metadata.references).filter((id) => !metadata.references[id]);
        for (const id of added)
          for (const target of candidate.metadata.references[id].targets) {
            let current;
            try {
              current = await read(target);
              target.resolution = resolution(current, target.lines);
            } catch (error) {
              error.sourceTarget = target;
              throw error;
            }
            if (candidate.metadata.references[id].kind === "context")
              target.semantic = await sourceSymbolAnchors(
                root,
                session,
                current,
                sourceRanges(target.lines)[0][0],
              );
          }
        if (expandSourceMetadata(candidate.markdown, candidate.metadata).markdown !== legacyBlock)
          throw Error("source migration failed exact expansion round trip");
        // Upgrade just the newly introduced owners; existing references live in other blocks.
        const introduced = upgradeMetadata(candidate.markdown, {
          version: 1,
          references: Object.fromEntries(added.map((id) => [id, candidate.metadata.references[id]])),
        });
        metadata.version = 3;
        Object.assign(metadata.references, introduced.references);
        for (const id of added) reservedIds.add(id);
        replacements.push({
          start: node.position.start.offset,
          end: node.position.end.offset,
          text: candidate.markdown,
        });
        counts.imported += added.length;
        for (const id of added)
          for (const target of metadata.references[id].targets) proofs[digest(canonical(target))] = true;
        metadataChanged ||= added.length > 0;
        counts.verified += added.reduce((n, id) => n + metadata.references[id].targets.length, 0);
      } catch (error) {
        signal?.throwIfAborted();
        let preservedRef;
        if (explicitLines) {
          try {
            sourceRanges(explicitLines);
            const preserved = importSourceMetadata(legacyBlock, {
              reservedIds,
            });
            const added = Object.keys(preserved.metadata.references).filter((id) => !metadata.references[id]);
            const introduced = upgradeMetadata(preserved.markdown, {
              version: 1,
              references: Object.fromEntries(added.map((id) => [id, preserved.metadata.references[id]])),
            });
            for (const [id, entry] of Object.entries(introduced.references)) {
              entry.binding = {
                status: "unresolved",
                basis: "explicit-range-preserved",
                error: error.message,
              };
              preservedRef ??= id;
              reservedIds.add(id);
            }
            // Validate the durable shape before removing the visible range.
            parseSourceMetadata(stringifySourceMetadata(introduced, { root }), {
              root,
            });
            metadata.version = 3;
            Object.assign(metadata.references, introduced.references);
            replacements.push({
              start: node.position.start.offset,
              end: node.position.end.offset,
              text: preserved.markdown,
            });
            metadataChanged = true;
            counts.escrowed += added.length;
          } catch {
            preservedRef = undefined;
          }
        }
        tasks.push(
          taskFor(document, inputHash, "explicit-binding-invalid", {
            ...(preservedRef ? { ref: preservedRef } : {}),
            unit,
            source,
            lines,
            target: error.sourceTarget,
            error: error.message,
            context: node.value,
          }),
        );
      }
    }
    if (replacements.length) {
      const output = [];
      let cursor = 0;
      for (const change of replacements.sort((a, b) => a.start - b.start)) {
        if (change.start < cursor) throw Error("overlapping Context maintenance replacements");
        output.push(markdown.slice(cursor, change.start), change.text);
        cursor = change.end;
      }
      output.push(markdown.slice(cursor));
      markdown = output.join("");
    }
    // Source proofs belong to the exact current target, not merely a stored
    // binding.status. Broaden only pending legacy evidence whose old projection
    // still matches byte-for-byte. Explanation history is not a build gate.
    const owners = referenceOwners(markdown);
    for (const [id, entry] of Object.entries(metadata.references)) {
      if (metadata.version !== 3 || !owners.has(id)) continue;
      const owner = owners.get(id)[0];
      if (entry.owner !== owner.digest) {
        entry.owner = owner.digest;
        metadataChanged = true;
      }
    }
    const afterExpanded = expandSourceMetadata(markdown, metadata).markdown;
    if (explanationOnly(oldExpanded) !== explanationOnly(afterExpanded))
      throw Error("visible information changed during automatic maintenance");
    const surfaced = externalizeSourceBindings(markdown, metadata);
    markdown = surfaced.markdown;
    metadata = surfaced.metadata;
    metadataChanged ||= surfaced.changed;
    signal?.throwIfAborted();
    const next = metadataChanged ? stringifySourceMetadata(metadata, { root }) : prior;
    const changed = markdown !== original || next !== prior;
    if (write && digest(await readFile(path.join(root, "symbols.lock.json"))) !== session.lockDigest)
      throw Error("historical source lock changed during maintenance; rerun against the new generation");
    signal?.throwIfAborted();
    if (write && changed)
      await commitSources(root, file, [
        { file: sidecar, before: prior, after: next },
        { file, before: original, after: markdown },
      ]);
    const finalHash = write
      ? digest(canonical([algorithm, markdown, next, binding ?? null, dependencies, transitionDigest]))
      : inputHash;
    // Task input identity is the committed document generation, not the pre-migration input.
    for (const task of tasks) {
      task.inputHash = finalHash;
      task.fingerprint = digest(canonical({ ...task, fingerprint: undefined }));
    }
    const result = {
      version: 3,
      document,
      inputHash: finalHash,
      applied: write || !changed,
      cacheHit: false,
      changed,
      ...counts,
      references: Object.keys(metadata.references).length,
      hashes: {
        markdown: digest(markdown),
        metadata: next === null ? null : digest(next),
      },
      tasks,
      dependencies: [...projectIds],
      dependencyHash,
      transitionDigest,
      proofs,
      preservation: {
        explanationDigest: digest(explanationOnly(oldExpanded)),
        exactExpansion: oldExpanded === afterExpanded,
      },
      proposal: !write && changed ? { markdownHash: digest(markdown), metadataHash: digest(next) } : null,
    };
    result.checksum = digest(canonical(result));
    // Cache a complete, unchanged read-only verification too. Unapplied proposals
    // and selected-reference checks cannot stand in for a whole-document check.
    if (write || (!select && !changed && tasks.length === 0))
      await atomicWrite(cacheFile, JSON.stringify(result));
    return result;
  };
  return write ? withSourceLock(root, file, action) : action();
}

export async function maintainSources({
  root,
  scope = "docs",
  write = false,
  force = false,
  select,
  publishedOnly = false,
  transitions,
  frozenInputs,
  reconcile = true,
  signal,
} = {}) {
  signal?.throwIfAborted();
  if (write && frozenInputs) throw Error("frozen source admission is read-only");
  const start = performance.now(),
    session = await createSourceSession(root),
    inventory = await sourceDocuments(root, scope, {
      publishedOnly,
      frozenInputs,
    });
  const transitionProjects = validateSourceTransitions(session, transitions);
  const modules = [
    "authoring/maintenance/source-maintenance",
    "source/inputs/source-frozen-inventory",
    "source/bindings/source-implicit",
    "source/metadata/source-metadata",
    "source/metadata/source-metadata-storage",
    "source/metadata/source-object-store",
    "source/metadata/source-metadata-files",
    "source/bindings/source-compilation-identity",
    "source/verification/source-build-context-review",
    "command/inputs/command-input-origin",
    "command/inputs/command-acquisition-record",
    "authoring/maintenance/source-maintenance-store",
    "authoring/maintenance/source-maintenance-symbols",
    "authoring/maintenance/source-maintenance-tasks",
    "authoring/maintenance/source-epoch-transition",
    "authoring/maintenance/source-version-supersession",
    "authoring/maintenance/source-structural-reconciliation",
    "authoring/maintenance/source-reference-retirement",
    "authoring/maintenance/source-document-archive",
    "source/inputs/source-git-reader",
    "authoring/maintenance/source-markdown-ast",
    "../scripts/authoring/comments/code-annotations",
    "../scripts/authoring/comments/code-annotation-model",
    "../scripts/authoring/comments/code-annotation-continuation",
    "../render/code/excerpt-lines",
    "../render/code/comment-format",
  ];
  const algorithm = digest(
    canonical(
      await Promise.all(
        modules.map((name) => readFile(new URL("../../" + name + ".mjs", import.meta.url), "utf8")),
      ),
    ),
  );
  const documents = [],
    tasks = [];
  const projectIds = new Set();
  for (const item of transitionProjects) {
    projectIds.add(item.from);
    projectIds.add(item.to);
  }
  for (const file of inventory.files) {
    const collection = path.posix.dirname(path.relative(path.join(root, "docs"), file));
    const binding = session.lock.collections[collection]?.documents[path.basename(file)];
    for (const id of [
      binding?.project,
      ...(binding?.sources ?? []).map((item) => item.project),
      ...(binding?.contextProjects ?? []).map((item) => item.project),
    ].filter(Boolean))
      projectIds.add(id);
  }
  const epochs = Object.fromEntries(
    await Promise.all(
      [...projectIds].sort().map(async (id) => [id, await sourceProjectEpoch(root, session, id)]),
    ),
  );
  const parallel = inventory.files.length > 1;
  const lanes = parallel
    ? cpuWorkers({
        perWorkerBytes: SOURCE_DOCUMENT_WORKER_BYTES,
        items: inventory.files.length,
      })
    : 1;
  const plan = compilerResources();
  const resourcePlan = {
    ...plan,
    workers: 1,
    compression: 1,
    memoryBytes: Math.floor(plan.memoryBytes / lanes),
    io: Math.max(1, Math.floor(plan.io / lanes)),
  };
  const progress = task("校验文档来源", {
    total: inventory.files.length,
    unit: "文档",
  });
  let completed = 0,
    progressFailed = 0;
  const processed = await mapPool(inventory.files, lanes, async (file) => {
    if (signal?.aborted) return;
    try {
      if (!parallel)
        return {
          result: await maintainDocument({
            root,
            file,
            session,
            write,
            force,
            select,
            algorithm,
            transitions,
            signal,
          }),
        };
      // Let the document worker release its locks and finish any admitted transaction.
      const workerSignal = signal && transferableAbortSignal(signal);
      return await runWorkerTask(
        SOURCE_DOCUMENT_WORKER,
        {
          root,
          file,
          write,
          force,
          select,
          algorithm,
          epochs,
          resourcePlan,
          transitions,
          signal: workerSignal,
        },
        { transferList: workerSignal ? [workerSignal] : [] },
      );
    } catch (error) {
      if (signal?.aborted) return;
      progressFailed++;
      taskDiagnostic(error.message, {
        code: "SOURCE_DOCUMENT",
        location: file,
      });
      return { error: error.message };
    } finally {
      progress.update({ completed: ++completed, failed: progressFailed });
    }
  }).finally(() => {
    session.close();
    progress.end(signal?.aborted ? "cancelled" : progressFailed ? "failed" : "success");
  });
  signal?.throwIfAborted();
  for (let index = 0; index < processed.length; index++) {
    const item = processed[index],
      file = inventory.files[index];
    if (item.error) {
      tasks.push(
        taskFor(path.relative(root, file), digest(await readFile(file)), "document-failed", {
          error: item.error,
        }),
      );
      continue;
    }
    documents.push(item.result);
    if (item.metrics)
      for (const name of Object.keys(session.metrics)) session.metrics[name] += item.metrics[name] ?? 0;
  }
  for (const sidecar of inventory.sidecars)
    if (!inventory.files.includes(sourceDocumentPath(sidecar, root)))
      tasks.push(taskFor(path.relative(root, sidecar), digest(await readFile(sidecar)), "orphan-sidecar"));
  for (const sidecar of inventory.legacySidecars)
    tasks.push(
      taskFor(path.relative(root, sidecar), digest(await readFile(sidecar)), "legacy-source-lock-location"),
    );
  tasks.push(...documents.flatMap((d) => d.tasks));
  const needsSession = tasks.filter((task) =>
      task.allowed?.some((action) =>
        [
          "select-candidate",
          "retire-reference",
          "supersede-version",
          "review-build-context",
          "retire-deleted-source",
        ].includes(action),
      ),
    ),
    environmentBlocked = tasks.filter((task) => task.reason === "source-unavailable"),
    failed = tasks.filter((task) => !needsSession.includes(task) && !environmentBlocked.includes(task));
  const result = {
    version: 3,
    abi: MAINTENANCE_ABI,
    scope,
    write,
    documents: documents.length,
    discovered: inventory.files.length,
    excludedCollections: inventory.excluded.length,
    excludedUnpublished: inventory.excludedUnpublished.length,
    excludedUnpublishedCollections: inventory.excludedUnpublished.length,
    excludedUnmanagedCollections: inventory.excludedUnmanaged.length,
    changed: documents.filter((d) => d.changed).length,
    cacheHits: documents.filter((d) => d.cacheHit).length,
    imported: documents.reduce((n, d) => n + d.imported, 0),
    escrowed: documents.reduce((n, d) => n + (d.escrowed ?? 0), 0),
    relocated: documents.reduce((n, d) => n + d.relocated, 0),
    versionRebound: documents.reduce((n, d) => n + (d.versionRebound ?? 0), 0),
    transitionDigest: transitions ? digest(canonical(transitions)) : null,
    restoredInline: documents.reduce((n, d) => n + d.restoredInline, 0),
    references: documents.reduce((n, d) => n + d.references, 0),
    verified: documents.reduce((n, d) => n + d.verified, 0),
    unbound: documents.reduce((n, d) => n + d.unbound, 0),
    tasks,
    publicationReady: tasks.length === 0,
    excludedLocks: inventory.excludedLocks.length,
    status: {
      locationVerified: documents.reduce((n, d) => n + d.verified, 0),
      automaticallyMaintained: documents.reduce((n, d) => n + d.imported + d.relocated + d.restoredInline, 0),
      needsSession: needsSession.length,
      environmentBlocked: environmentBlocked.length,
      uncovered: documents.reduce((n, d) => n + d.unbound, 0),
      failed: failed.length,
    },
    metrics: { ...session.metrics, elapsedMs: performance.now() - start },
    results: documents,
  };
  if (write && reconcile && tasks.some((item) => item.reason === "orphan-reference")) {
    const { reconcileSourceStructure } = await import("./source-structural-reconciliation.mjs");
    const reconciled = await reconcileSourceStructure({
      root,
      report: result,
      maintain: (options) => maintainSources({ ...options, reconcile: false, signal }),
      signal,
    });
    if (reconciled.length) {
      const final = await maintainSources({
        root,
        scope,
        write,
        force: true,
        select,
        publishedOnly,
        transitions,
        signal,
      });
      final.structuralReconciliations = [...reconciled, ...(final.structuralReconciliations ?? [])];
      final.status.automaticallyMaintained += reconciled.length;
      return final;
    }
  }
  signal?.throwIfAborted();
  if (write && documents.some((d) => !d.cacheHit))
    await atomicWrite(
      path.join(maintenanceDirectory(root), "runs", digest(scope) + ".json"),
      JSON.stringify(result),
    );
  return result;
}
