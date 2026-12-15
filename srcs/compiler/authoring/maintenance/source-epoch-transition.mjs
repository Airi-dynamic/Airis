/** Explicit source-project epoch changes; never an explanation approval. */
import path from "node:path";
import { readFileSync } from "node:fs";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { relativePath } from "../../symbols/symbols-contract.mjs";
import { frozenSourceReader } from "../../source/metadata/source-metadata-files.mjs";
import { frozenRangeResolution, sameBuildContext } from "../../source/metadata/source-metadata-storage.mjs";
import {
  sourceCompilationConfiguration,
  sourceCompilationDigest,
  matchesSourceCompilationDigest,
  legacyCompatibleSourceResolution,
} from "../../source/bindings/source-compilation-identity.mjs";

export function createSourceTransitionPlan(session, from, to, { priorProject } = {}) {
  const manifest = {
    version: 1,
    lockDigest: session.lockDigest,
    projects: [
      {
        from,
        to,
        fromRevision: (session.lock.projects[from] ?? priorProject)?.revision,
        toRevision: session.lock.projects[to]?.revision,
        ...(priorProject ? { priorProject: structuredClone(priorProject) } : {}),
      },
    ],
  };
  validateSourceTransitions(session, manifest);
  return manifest;
}

export function validateSourceTransitions(session, manifest) {
  if (manifest === undefined) return [];
  if (
    manifest?.version !== 1 ||
    manifest.lockDigest !== session.lockDigest ||
    !Array.isArray(manifest.projects) ||
    !manifest.projects.length
  )
    throw Error("source transition requires the exact current lock and explicit project epochs");
  const seen = new Set();
  for (const item of manifest.projects) {
    const registered = session.lock.projects[item.from];
    // Historical projects belong in the transition, not today's live registry.
    // This declaration is only a candidate: each old proof is re-read from Git
    // and checked against its complete retained source/build identity below.
    if (item.priorProject && registered && canonical(item.priorProject) !== canonical(registered))
      throw Error("archived source project conflicts with the current registry");
    const before = registered ?? item.priorProject,
      after = session.lock.projects[item.to];
    const key = canonical([item.from, item.to]);
    if (
      !before ||
      !after ||
      item.from === item.to ||
      seen.has(key) ||
      !/^[a-f0-9]{40}$/u.test(item.fromRevision ?? "") ||
      !/^[a-f0-9]{40}$/u.test(item.toRevision ?? "") ||
      before.revision !== item.fromRevision ||
      after.revision !== item.toRevision ||
      before.kind === "local" ||
      after.kind === "local"
    )
      throw Error("source transition has missing, duplicate or mismatched frozen epochs");
    seen.add(key);
    // sourceFiles selects delivered windows, not compiler flags/dependencies.
    // A real Git deletion must be able to remove its window in the new epoch.
    const withoutRevision = ({ revision: _revision, index: _derivedIndex, configuration, ...rest }) => {
      const { sourceFiles: _selection, ...build } = configuration ?? {};
      if (build.providers)
        build.providers = build.providers.map((provider) => {
          // Missing-import evidence is semantic classification, not a compiler
          // flag. Native Python indexing must still verify each exact declaration.
          if (provider.backend === "python") {
            const { sourceErrors: _defects, ...inputs } = provider;
            provider = inputs;
          }
          if (!provider.externalManifest) return provider;
          const item = provider.externalManifest;
          relativePath(item.path, "external source manifest");
          if (
            !session.root ||
            !item.path.startsWith("assets/symbol-dependencies/") ||
            !item.path.endsWith(".json")
          )
            throw Error("source transition needs a frozen external asset");
          const bytes = readFileSync(path.resolve(session.root, item.path));
          if (digest(bytes) !== item.sha256) throw Error("source transition external asset digest mismatch");
          const manifest = JSON.parse(bytes);
          if (
            manifest.schema !== 1 ||
            manifest.kind !== `${provider.backend}-external-source-audit-not-a-project-receipt` ||
            !manifest.externalFiles ||
            Array.isArray(manifest.externalFiles)
          )
            throw Error("source transition external asset is invalid");
          const { externalManifest: _manifest, ...settings } = provider;
          return { ...settings, externalFiles: manifest.externalFiles };
        });
      // Use the same conservative compilation projection as frozen proofs.
      // Collector adapter hashes/timeouts are operational inputs, not a change
      // to flags, dependencies, variants or any unknown compilation setting.
      return { ...rest, configuration: sourceCompilationConfiguration(build) };
    };
    if (canonical(withoutRevision(before)) !== canonical(withoutRevision(after)))
      throw Error("source transition cannot change repository or build configuration");
  }
  return manifest.projects;
}

export async function historicalSourceForTransition(root, file, session, manifest, previous, current) {
  const match = validateSourceTransitions(session, manifest).find(
    (item) =>
      item.from === previous?.project &&
      item.to === current.identity.project &&
      item.fromRevision === previous.revision &&
      item.toRevision === current.identity.revision,
  );
  if (!match) return null;
  const project = session.lock.projects[match.from] ?? match.priorProject;
  const targetProject = session.lock.projects[match.to];
  if (
    !matchesSourceCompilationDigest(project.configuration, previous.configurationDigest) ||
    current.identity.configurationDigest !== sourceCompilationDigest(targetProject.configuration) ||
    !sameBuildContext(
      {
        ...previous,
        project: match.to,
        configurationDigest: current.identity.configurationDigest,
      },
      current.identity,
    )
  )
    throw Error("stored source evidence differs from the declared old build identity");
  // Use the retained historical Git object, not the checkout or the new source.
  // Shared readers are safe because cache keys include project and full revision.
  const collection = path.relative(path.join(root, "docs"), path.dirname(file)).split(path.sep).join("/");
  const historical = {
    ...session,
    lock: {
      ...session.lock,
      projects: { ...session.lock.projects, [match.from]: project },
      collections: {
        ...session.lock.collections,
        [collection]: {
          documents: { [path.basename(file)]: { project: match.from } },
        },
      },
    },
  };
  const reader = await frozenSourceReader(root, file, { session: historical });
  const source = await reader({
    source: previous.file,
    variant: previous.variant,
    lines: previous.fragments.map((fragment) => `L${fragment.first}-L${fragment.last}`).join(","),
  });
  const actual = frozenRangeResolution(
    source,
    previous.fragments.map((fragment) => [fragment.first, fragment.last]),
  );
  if (
    canonical(legacyCompatibleSourceResolution(actual, previous, project.configuration)) !==
    canonical(previous)
  )
    throw Error("stored source evidence does not match the declared old frozen object");
  return { source, transition: match };
}

export async function verifySourceTransition(...args) {
  return Boolean(await historicalSourceForTransition(...args));
}
