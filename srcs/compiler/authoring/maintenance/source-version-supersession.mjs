/** Version replacement preserves all unchanged lines and intersecting new hunks. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { historicalSourceForTransition } from "./source-epoch-transition.mjs";
import { historicalSourceForBuildReview } from "../../source/verification/source-build-context-review.mjs";
import { frozenGitFile } from "../../source/metadata/source-metadata-files.mjs";
import { annotationSourceIdentity } from "../../../scripts/authoring/comments/code-annotations.mjs";
const exec = promisify(execFile);

export function assertVersionCoverage(before, after, fragments, oldFragments, patch, retainedExcerpts = []) {
  const hunks = [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu)].map((match) => ({
    old: Number(match[1]),
    oldCount: Number(match[2] ?? 1),
    next: Number(match[3]),
    newCount: Number(match[4] ?? 1),
  }));
  const oldRows = before.split("\n"),
    newRows = after.split("\n");
  const covered = (line) => fragments.some((part) => part.first <= line && part.last >= line);
  // Implicit code ranges can exclude leading comments. Accept only literal
  // comments retained in a verified current excerpt, never missing code or
  // string-literal lines which merely look like comments.
  const retainedComment = (line) =>
    retainedExcerpts.some((excerpt) => {
      const row = newRows[line - 1];
      if (!excerpt?.value?.split("\n").some((item) => item.trimStart().startsWith(row.trim()))) return false;
      const identity = (end) =>
        canonical(
          annotationSourceIdentity({
            text: newRows.slice(0, end).join("\n"),
            language: excerpt.lang,
            meta: "",
          }),
        );
      return identity(line - 1) === identity(line);
    });
  for (const fragment of oldFragments) {
    for (let line = fragment.first; line <= fragment.last; line++) {
      if (!oldRows[line - 1]?.trim()) continue;
      if (hunks.some((hunk) => hunk.oldCount && hunk.old <= line && line < hunk.old + hunk.oldCount))
        continue;
      // Insertions are after oldStart; changed blocks end before the next unchanged line.
      const shift = hunks.reduce(
        (sum, hunk) =>
          sum +
          ((hunk.oldCount ? line >= hunk.old + hunk.oldCount : line > hunk.old)
            ? hunk.newCount - hunk.oldCount
            : 0),
        0,
      );
      const next = line + shift;
      if (oldRows[line - 1] !== newRows[next - 1] || (!covered(next) && !retainedComment(next)))
        throw Error(`version replacement omits unchanged source line L${line} -> L${next}`);
    }
    for (const hunk of hunks) {
      const touches = hunk.oldCount
        ? hunk.old <= fragment.last && hunk.old + hunk.oldCount > fragment.first
        : hunk.old >= fragment.first - 1 && hunk.old < fragment.last;
      if (!touches) continue;
      for (let line = hunk.next; line < hunk.next + hunk.newCount; line++)
        if (newRows[line - 1]?.trim() && !covered(line) && !retainedComment(line))
          throw Error(`version replacement omits changed/new source line L${line}`);
    }
  }
}

export async function supersedeSourceVersion({
  root,
  file,
  metadata,
  ref,
  request,
  owners,
  reader,
  evidence,
  excerpts = new Map(),
}) {
  const entry = metadata.references[ref],
    replacements = request.replacements;
  if (!entry || owners.has(ref) || entry.binding?.status !== "verified" || metadata.retiredReferences?.[ref])
    throw Error("version supersession requires an orphan with retained verified source evidence");
  if (
    !Array.isArray(replacements) ||
    !replacements.length ||
    new Set(replacements).size !== replacements.length ||
    !request.rationale?.trim()
  )
    throw Error("version supersession requires distinct replacements and a source-change rationale");
  const successorTargets = replacements.flatMap((id) => {
    const replacement = metadata.references[id];
    if (
      id === ref ||
      !replacement ||
      owners.get(id)?.length !== 1 ||
      replacement.binding?.status !== "verified"
    )
      throw Error("version replacement must have a unique owner and verified binding");
    return replacement.targets;
  });
  const oldEvidence = [],
    versionChanges = [];
  for (const target of entry.targets) {
    const successorFile = request.renames?.[target.resolution.file] ?? target.resolution.file;
    const matches = successorTargets.filter((item) => item.resolution?.file === successorFile);
    if (!matches.length)
      throw Error("version supersession requires replacements in the declared successor file");
    const current = await reader(matches[0]);
    if (
      matches.some(
        (item) =>
          item.resolution.project !== current.identity.project ||
          item.resolution.revision !== current.identity.revision ||
          item.resolution.variant !== current.identity.variant,
      )
    )
      throw Error("version replacements mix source/build epochs");
    const priorProject = request.priorProjects?.[target.resolution.configurationDigest];
    const historical = priorProject
      ? await historicalSourceForBuildReview({
          root,
          file,
          session: reader.session,
          previous: target.resolution,
          current,
          priorProject,
        })
      : await historicalSourceForTransition(
          root,
          file,
          reader.session,
          request.transitions,
          target.resolution,
          current,
        );
    if (!historical) throw Error("version supersession requires an explicit matching transition");
    // An explicit build review can authenticate an archived project after it
    // leaves the current registry. Use that already-validated frozen project,
    // rather than requiring an otherwise-unused entry in today's global lock.
    const project =
      reader.session.lock.projects[historical.transition.from] ?? historical.transition.priorProject;
    if (!project) throw Error("version supersession has no authenticated historical project");
    const [before, after] = await Promise.all([
      frozenGitFile(root, reader.session, project, target.resolution.file),
      frozenGitFile(
        root,
        reader.session,
        reader.session.lock.projects[current.identity.project],
        current.identity.file,
      ),
    ]);
    if (before.directory !== after.directory)
      throw Error("version replacement crosses a frozen repository boundary");
    // Keep Git's whole-tree pairing. Limiting detection to two paths could
    // wrongly pair an unrelated deletion and addition from the same change.
    const moved = before.file !== after.file;
    if (moved) {
      const { stdout } = await exec(
        "git",
        [
          "-C",
          before.directory,
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--name-status",
          "-z",
          "--find-renames",
          "--find-copies",
          "--find-copies-harder",
          before.revision,
          after.revision,
        ],
        { maxBuffer: 64 * 2 ** 20 },
      );
      const fields = stdout.split("\0");
      let found = false;
      for (let i = 0; fields[i];) {
        const status = fields[i++],
          name = fields[i++];
        if (!/^[RC]/u.test(status)) continue;
        const destination = fields[i++];
        if (status.startsWith("R") && name === before.file && destination === after.file) found = true;
      }
      if (!found) throw Error("frozen Git trees do not prove the declared source rename");
    }
    const patch = (
      await exec(
        "git",
        [
          "-C",
          before.directory,
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--unified=0",
          ...(moved
            ? [before.revision + ":" + before.file, after.revision + ":" + after.file]
            : [before.revision, after.revision, "--", before.file]),
        ],
        { maxBuffer: 64 * 2 ** 20 },
      )
    ).stdout;
    const retainedExcerpts = replacements
      .filter((id) => metadata.references[id].targets.some((item) => item.resolution.file === successorFile))
      .map((id) => excerpts.get(id))
      .filter(Boolean);
    assertVersionCoverage(
      historical.source.text,
      current.text,
      matches.flatMap((item) => item.resolution.fragments),
      target.resolution.fragments,
      patch,
      retainedExcerpts,
    );
    oldEvidence.push({
      source: target.source,
      lines: target.lines,
      digest: digest(target.resolution.fragments.map((part) => part.text).join("\n")),
      resolution: structuredClone(target.resolution),
    });
    versionChanges.push({
      ...historical.transition,
      file: target.resolution.file,
      ...(moved ? { successorFile } : {}),
      diffDigest: digest(patch),
    });
  }
  const snapshot = structuredClone(entry);
  for (const target of snapshot.targets) delete target.resolutionRef;
  metadata.retiredReferences ??= {};
  metadata.retiredReferences[ref] = {
    entry: snapshot,
    retirement: {
      basis: "session-source-retirement",
      snapshotDigest: digest(canonical(snapshot)),
      replacements: [...replacements],
      sourceEvidence: [...oldEvidence, ...structuredClone(evidence)],
      versionChanges,
      rationale: request.rationale,
    },
  };
  delete metadata.references[ref];
}
