import { documentDirectory } from "../../../scripts/project-location.mjs";
/** Explicit revalidation of unchanged excerpts after a frozen build change. */
import path from "node:path";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { createSourceSession, frozenSourceReader } from "../metadata/source-metadata-files.mjs";
import { frozenRangeResolution } from "../metadata/source-metadata-storage.mjs";
import { sourceRanges } from "../metadata/source-metadata.mjs";
import { sourceSymbolAnchors } from "../../authoring/maintenance/source-maintenance-symbols.mjs";
import {
  matchesSourceCompilationDigest,
  legacyCompatibleSourceResolution,
} from "../bindings/source-compilation-identity.mjs";

export function sameHistoricalBuildReviewIdentity(priorProject, project, previous, current) {
  if (!priorProject || !project || !previous || !current) return false;
  const repository = ({ configuration: _configuration, revision: _revision, index: _index, ...rest }) => rest;
  const local = priorProject.kind === "local";
  const revision = local ? priorProject.treeDigest : priorProject.revision;
  return (
    local === (project.kind === "local") &&
    (local ? /^[a-f0-9]{64}$/u : /^[a-f0-9]{40}$/u).test(revision ?? "") &&
    revision === previous.revision &&
    matchesSourceCompilationDigest(priorProject.configuration, previous.configurationDigest) &&
    canonical(repository(priorProject)) === canonical(repository(project)) &&
    current.file === previous.file &&
    current.variant === previous.variant
  );
}

export async function historicalSourceForBuildReview({
  root,
  file,
  session: currentSession,
  previous,
  current,
  priorProject,
  historicalSessions,
}) {
  if (!previous || !priorProject) throw Error("build review requires a preserved old frozen project");
  const project = currentSession.lock.projects[current.identity.project];
  if (!sameHistoricalBuildReviewIdentity(priorProject, project, previous, current.identity))
    throw Error("build review cannot change repository/file/variant or forge the old build identity");
  const collection = path
    .relative(documentDirectory(root, file), path.dirname(file))
    .split(path.sep)
    .join("/");
  const lock = structuredClone(currentSession.lock);
  lock.projects[previous.project] = priorProject;
  lock.collections[collection] = { documents: { [path.basename(file)]: { project: previous.project } } };
  const lockText = JSON.stringify(lock),
    cacheKey = digest(lockText);
  let session = historicalSessions?.get(cacheKey);
  if (!session) {
    session = await createSourceSession(root, { lockText });
    historicalSessions?.set(cacheKey, session);
  }
  try {
    const historical = await frozenSourceReader(root, file, { session });
    const lines = previous.fragments.map((part) => `L${part.first}-L${part.last}`).join(",");
    const old = await historical({ source: previous.file, variant: previous.variant, lines });
    const actual = frozenRangeResolution(
      old,
      previous.fragments.map((item) => [item.first, item.last]),
    );
    if (
      canonical(legacyCompatibleSourceResolution(actual, previous, priorProject.configuration)) !==
      canonical(previous)
    )
      throw Error("build review old proof differs from the frozen source object");
    return {
      source: old,
      transition: {
        from: previous.project,
        to: current.identity.project,
        fromRevision: previous.revision,
        toRevision: current.identity.revision,
        fromConfigurationDigest: previous.configurationDigest,
        toConfigurationDigest: current.identity.configurationDigest,
        priorProject: structuredClone(priorProject),
      },
    };
  } finally {
    if (!historicalSessions) session.close();
  }
}

/** An explicit source review can authenticate a legacy proof against the same
 * immutable Git blob without asserting that its lost build configuration was
 * equivalent. Local snapshots, variants and changed files still need the old
 * project. This path never carries old semantic anchors into the new build. */
export function verifySameGitSourceForBuildReview(project, previous, current) {
  const identity = current?.identity;
  if (
    !project ||
    project.kind === "local" ||
    !previous ||
    !identity ||
    !/^[a-f0-9]{40}$/u.test(project.revision ?? "") ||
    previous.project !== identity.project ||
    previous.revision !== project.revision ||
    identity.revision !== project.revision ||
    previous.variant !== null ||
    identity.variant !== null ||
    previous.file !== identity.file ||
    previous.file.startsWith("@") ||
    !Array.isArray(previous.fragments) ||
    !previous.fragments.length
  )
    throw Error("same-Git source review requires the identical project, revision, file and no variant");
  const actual = frozenRangeResolution(
    current,
    previous.fragments.map((part) => [part.first, part.last]),
  );
  if (canonical({ ...actual, configurationDigest: previous.configurationDigest }) !== canonical(previous))
    throw Error("same-Git source review differs from the full frozen file or preserved fragments");
  return {
    schema: "same-git-source-review/1",
    project: identity.project,
    revision: identity.revision,
    file: identity.file,
    sourceDigest: actual.sourceDigest,
    fromConfigurationDigest: previous.configurationDigest,
    toConfigurationDigest: identity.configurationDigest,
  };
}

export async function reviewSourceBuildContext({
  root,
  file,
  entry,
  task,
  request,
  reader,
  evidence,
  historicalSessions,
}) {
  const target = entry.targets.find(
    (item) => item.source === task.target?.source && item.lines === task.target?.lines,
  );
  const previous = target?.resolution,
    priorProject = request.priorProject;
  const chosen = evidence.find((item) => item.source === request.source && item.lines === request.lines);
  const sameGit = request.reviewMode === "same-git-object";
  if (request.reviewMode !== undefined && !sameGit) throw Error("unknown source build review mode");
  if (!previous || (!sameGit && !priorProject) || !chosen || !request.rationale?.trim())
    throw Error("build review requires preserved provenance, an exact candidate and a rationale");
  if (sameGit && priorProject) throw Error("same-Git source review cannot assert an old build configuration");
  const current = await reader(chosen);
  if (
    sameGit &&
    canonical({ ...chosen.resolution, configurationDigest: previous.configurationDigest }) !==
      canonical(previous)
  )
    throw Error("same-Git source review cannot relocate or replace an excerpt");
  const gitSourceReview = sameGit
    ? verifySameGitSourceForBuildReview(
        reader.session.lock.projects[current.identity.project],
        previous,
        current,
      )
    : undefined;
  if (!sameGit)
    await historicalSourceForBuildReview({
      root,
      file,
      session: reader.session,
      previous,
      current,
      priorProject,
      historicalSessions,
    });
  if (
    chosen.resolution.fragments.length !== previous.fragments.length ||
    chosen.resolution.fragments.some((item, index) => item.digest !== previous.fragments[index].digest)
  )
    throw Error("build review must retain every old source fragment exactly");
  const archived = structuredClone(target);
  delete archived.resolutionRef;
  target.source = chosen.source;
  target.lines = chosen.lines;
  target.resolution = chosen.resolution;
  // Old language-service anchors never survive a new build configuration.
  target.semantic = await sourceSymbolAnchors(
    root,
    reader.session,
    current,
    sourceRanges(chosen.lines)[0][0],
  );
  entry.binding = {
    status: "verified",
    basis: sameGit ? "session-git-source-review" : "session-build-context-review",
    prior: archived,
    ...(sameGit ? { gitSourceReview } : { priorProject: structuredClone(priorProject) }),
    evidence: structuredClone(request.evidence),
    rationale: request.rationale,
  };
}
