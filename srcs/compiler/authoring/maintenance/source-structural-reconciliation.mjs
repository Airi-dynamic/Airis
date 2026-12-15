/** Discover split/merge successors heuristically; accept only exact frozen proof. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { canonical, digest } from "../../storage/content-identity.mjs";
import {
  parseSourceMetadata,
  sourceMetadataPath,
  sourceRanges,
  stringifySourceMetadata,
} from "../../source/metadata/source-metadata.mjs";
import { referenceOwners, frozenRangeResolution } from "../../source/metadata/source-metadata-storage.mjs";
import { implicitSourceUnits, internalizeSourceBindings } from "../../source/bindings/source-implicit.mjs";
import { annotationSourceIdentity } from "../../../scripts/authoring/comments/code-annotations.mjs";
import { frozenSourceReader } from "../../source/metadata/source-metadata-files.mjs";
import {
  legacyCompatibleSourceResolution,
  sourceCompilationDigests,
} from "../../source/bindings/source-compilation-identity.mjs";
import { retireSourceReference } from "./source-reference-retirement.mjs";
import { withSourceLocks, commitSources } from "./source-maintenance-store.mjs";
import { displayedFrozenTargets } from "../../source/verification/source-safety.mjs";

const physical = ({ fragments: _fragments, ...identity }) => canonical(identity);
const overlaps = (a, b) => a.first <= b.last && b.first <= a.last;

/** One destination document, no overlapping owners of any retained code row.
 * Uncertain matches stay tasks. This is deliberately not fuzzy text matching. */
export function structuralSuccessors(entry, candidates, projects = {}) {
  // One synchronous comparison sees one configuration generation. Do not hash
  // a large delivered-file plan once per candidate/old-target pair; do not keep
  // this cache across calls, where a mutable project declaration may change.
  const configurations = new Map();
  const align = (next, old) => {
    const config = projects[old.project]?.configuration;
    if (!config) return next;
    let accepted = configurations.get(config);
    if (!accepted) {
      accepted = sourceCompilationDigests(config);
      configurations.set(config, accepted);
    }
    return accepted.has(old.configurationDigest) && accepted.has(next.configurationDigest)
      ? { ...next, configurationDigest: old.configurationDigest }
      : next;
  };
  const grouped = Map.groupBy(candidates, (candidate) => candidate.document);
  const matches = [];
  for (const [document, group] of grouped) {
    const selected = group.filter((candidate) =>
      candidate.entry.targets.some((next) =>
        entry.targets.some((old) => {
          const aligned = align(next.resolution, old.resolution);
          return (
            physical(aligned) === physical(old.resolution) &&
            aligned.fragments.some((a) => old.resolution.fragments.some((b) => overlaps(a, b)))
          );
        }),
      ),
    );
    if (!selected.length) continue;
    let valid = true;
    for (const old of entry.targets) {
      const ranges = selected.flatMap((candidate) =>
        candidate.entry.targets.flatMap((next) => {
          const aligned = align(next.resolution, old.resolution);
          return physical(aligned) === physical(old.resolution) ? aligned.fragments : [];
        }),
      );
      for (const fragment of old.resolution.fragments)
        for (const [index, row] of fragment.text.split("\n").entries()) {
          if (!row.trim()) continue;
          const line = fragment.first + index;
          const owners = ranges.filter((range) => range.first <= line && range.last >= line);
          if (owners.length !== 1 || owners[0].text.split("\n")[line - owners[0].first] !== row)
            valid = false;
        }
    }
    if (valid)
      matches.push({
        document,
        references: selected.map((item) => item.ref).sort(),
      });
  }
  return matches.length === 1 ? matches[0] : null;
}

async function state(root, document) {
  const file = path.resolve(root, document),
    sidecar = sourceMetadataPath(file);
  const markdown = await readFile(file, "utf8"),
    prior = await readFile(sidecar, "utf8");
  const metadata = parseSourceMetadata(prior, { root }),
    expanded = internalizeSourceBindings(markdown, metadata);
  const owners = referenceOwners(expanded),
    excerpts = new Map(
      implicitSourceUnits(expanded)
        .filter((unit) => unit.source?.startsWith("ref:"))
        .map((unit) => [unit.source.slice(4), unit.excerpt]),
    );
  return { file, sidecar, markdown, prior, metadata, owners, excerpts };
}

async function checkedEntry(reader, target) {
  const current = await reader(target);
  const actual = legacyCompatibleSourceResolution(
    frozenRangeResolution(current, sourceRanges(target.lines)),
    target.resolution,
    reader.session.lock.projects[current.identity.project].configuration,
  );
  if (canonical(actual) !== canonical(target.resolution)) throw Error("structural source proof changed");
  return { source: target.source, lines: target.lines, resolution: actual };
}

export async function reconcileSourceStructure({ root, report, maintain, signal }) {
  const candidates = [],
    states = new Map();
  const lock = JSON.parse(await readFile(path.join(root, "symbols.lock.json"), "utf8"));
  for (const result of report.results) {
    signal?.throwIfAborted();
    if (
      !result.applied ||
      result.references === 0 ||
      result.tasks.some((task) => task.reason !== "orphan-reference")
    )
      continue;
    const current = await state(root, result.document);
    states.set(result.document, current);
    for (const [ref, entry] of Object.entries(current.metadata.references))
      if (
        entry.kind === "context" &&
        entry.binding?.status === "verified" &&
        current.owners.get(ref)?.length === 1
      )
        candidates.push({ document: result.document, ref, entry });
  }
  const reconciled = [],
    batches = new Map();
  for (const task of report.tasks.filter((task) => task.reason === "orphan-reference")) {
    const before = states.get(task.document);
    const old = before?.metadata.references[task.ref];
    if (!old || old.kind !== "context" || old.binding?.status !== "verified") continue;
    const successor = structuralSuccessors(old, candidates, lock.projects);
    if (!successor) continue;
    const documents = [...new Set([task.document, successor.document])];
    const key = canonical(documents.slice().sort());
    const batch = batches.get(key) ?? { documents, plans: [] };
    batch.plans.push({ task, successor });
    batches.set(key, batch);
  }
  // Retire one document-pair generation atomically. The prior implementation
  // committed one reference, then compared every later task to its stale input
  // hash. The caller recursively rescanned the entire document for each item.
  for (const { documents, plans } of batches.values()) {
    signal?.throwIfAborted();
    const first = plans[0];
    const sourceDocument = first.task.document,
      targetDocument = first.successor.document;
    const files = documents.map((document) => path.resolve(root, document));
    await withSourceLocks(root, files, async () => {
      for (const file of files) {
        const { recoverSourceTransaction } = await import("./source-maintenance-store.mjs");
        await recoverSourceTransaction(root, file);
      }
      const source = await state(root, sourceDocument),
        target = sourceDocument === targetDocument ? source : await state(root, targetDocument);
      // Refresh checks under both locks; never authorize from a cached flag.
      const checked = await maintain({
        root,
        scope: sourceDocument,
        force: true,
      });
      const targetReport =
        sourceDocument === targetDocument
          ? checked
          : await maintain({ root, scope: targetDocument, force: true });
      if (
        targetReport.tasks.some(
          (item) => !documents.includes(item.document) || item.reason !== "orphan-reference",
        )
      )
        return;
      const reader = await frozenSourceReader(root, source.file),
        targetReader = source === target ? reader : await frozenSourceReader(root, target.file);
      try {
        const completed = [];
        for (const { task, successor } of plans) {
          signal?.throwIfAborted();
          // A reversed cross-document pair belongs to a later fresh generation.
          if (task.document !== sourceDocument || successor.document !== targetDocument) continue;
          const currentTask = checked.tasks.find((item) => item.id === task.id);
          if (!currentTask || currentTask.inputHash !== task.inputHash) continue;
          const evidence = await Promise.all(
            source.metadata.references[task.ref].targets.map((item) => checkedEntry(reader, item)),
          );
          const references = {
              [task.ref]: structuredClone(source.metadata.references[task.ref]),
            },
            owners = new Map(),
            excerpts = new Map();
          for (const ref of successor.references) {
            const replacement = target.metadata.references[ref],
              excerpt = target.excerpts.get(ref);
            if (!replacement || target.owners.get(ref)?.length !== 1 || !excerpt)
              throw Error("structural successor owner changed");
            for (const item of replacement.targets) await checkedEntry(targetReader, item);
            const identity = (text) =>
              annotationSourceIdentity({
                text,
                language: excerpt.lang,
                meta: excerpt.meta ?? "",
              });
            const text = await displayedFrozenTargets(targetReader, replacement.targets);
            if (canonical(identity(excerpt.value)) !== canonical(identity(text)))
              throw Error("structural successor excerpt changed");
            const key = source === target ? ref : successor.document + "#ref:" + ref;
            references[key] = structuredClone(replacement);
            owners.set(key, target.owners.get(ref));
            excerpts.set(key, excerpt);
          }
          const view = {
            ...source.metadata,
            references,
            retiredReferences: { ...source.metadata.retiredReferences },
          };
          const replacements = [...owners.keys()];
          retireSourceReference(
            view,
            task.ref,
            {
              replacements,
              rationale: "Automatically verified split/merge: unique destination and exact frozen line union",
            },
            owners,
            evidence,
            excerpts,
            reader.session.lock.projects,
          );
          source.metadata.retiredReferences ??= {};
          source.metadata.retiredReferences[task.ref] = view.retiredReferences[task.ref];
          source.metadata.retiredReferences[task.ref].retirement.structural = {
            algorithm: "exact-frozen-union/1",
            document: successor.document,
            references: successor.references,
          };
          delete source.metadata.references[task.ref];
          completed.push({
            document: task.document,
            reference: task.ref,
            successor,
          });
        }
        if (!completed.length) return;
        const entries = [
          {
            file: source.sidecar,
            before: source.prior,
            after: stringifySourceMetadata(source.metadata, { root }),
          },
          {
            file: source.file,
            before: source.markdown,
            after: source.markdown,
          },
        ];
        if (source !== target)
          entries.push(
            { file: target.sidecar, before: target.prior, after: target.prior },
            {
              file: target.file,
              before: target.markdown,
              after: target.markdown,
            },
          );
        if (
          canonical(JSON.parse(await readFile(path.join(root, "symbols.lock.json"), "utf8"))) !==
          canonical(reader.session.lock)
        )
          throw Error("structural frozen lock changed");
        signal?.throwIfAborted();
        await commitSources(root, source.file, entries, {
          documents: files,
          sourceLockDigest: digest(await readFile(path.join(root, "symbols.lock.json"))),
        });
        reconciled.push(...completed);
      } finally {
        reader.session.close();
        if (targetReader !== reader) targetReader.session.close();
      }
    });
  }
  return reconciled;
}
