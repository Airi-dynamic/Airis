/** Retire historical evidence only when the frozen successor really deleted it. */
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { resolveSymbolSource } from "../../source/bindings/source-bindings.mjs";
import { historicalSourceForBuildReview } from "../../source/verification/source-build-context-review.mjs";
import { historicalSourceForTransition } from "./source-epoch-transition.mjs";
import { sourceCompilationDigest } from "../../source/bindings/source-compilation-identity.mjs";
const exec = promisify(execFile);

export async function retireDeletedSource({ root, file, metadata, ref, request, owners, reader, evidence }) {
  const entry = metadata.references[ref];
  if (
    !entry ||
    owners.has(ref) ||
    entry.binding?.status !== "verified" ||
    metadata.retiredReferences?.[ref] ||
    !request.rationale?.trim() ||
    request.replacements?.length
  )
    throw Error("deleted-source retirement requires an orphan, no replacements and an explicit rationale");
  const deletions = [],
    oldEvidence = [];
  for (const target of entry.targets) {
    const previous = target.resolution;
    const mapped = resolveSymbolSource(reader.binding, target.source, target.lines);
    const project = reader.session.lock.projects[mapped.project];
    if (!project || project.kind === "local" || !/^[a-f0-9]{40}$/u.test(project.revision ?? ""))
      throw Error("deletion requires a current frozen Git epoch");
    const current = {
      identity: {
        project: mapped.project,
        revision: project.revision,
        configurationDigest: sourceCompilationDigest(project.configuration),
        file: mapped.source,
        variant: previous.variant,
      },
    };
    const priorProject = request.priorProjects?.[previous.configurationDigest];
    const historical = priorProject
      ? await historicalSourceForBuildReview({
          root,
          file,
          session: reader.session,
          previous,
          current,
          priorProject,
        })
      : await historicalSourceForTransition(
          root,
          file,
          reader.session,
          request.transitions,
          previous,
          current,
        );
    if (!historical) throw Error("deletion requires an explicit matching source/build transition");
    const directory = path.resolve(root, project.root);
    const tree = (
      await exec("git", ["-C", directory, "ls-tree", "-z", project.revision, "--", mapped.source], {
        maxBuffer: 64 * 2 ** 20,
      })
    ).stdout;
    if (tree.length)
      throw Error("source file still exists in the successor; retirement refuses a file still present");
    const git = async (...args) =>
      (await exec("git", ["-C", directory, ...args], { maxBuffer: 64 * 2 ** 20 })).stdout;
    const changes = (
      await git(
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--name-status",
        "-z",
        "--find-renames",
        "--find-copies",
        "--find-copies-harder",
        previous.revision,
        project.revision,
      )
    )
      .split("\0")
      .filter(Boolean);
    let deletion = false;
    for (let index = 0; index < changes.length;) {
      const status = changes[index++],
        before = changes[index++];
      if (/^[RC]/u.test(status)) {
        index++;
        if (before === mapped.source)
          throw Error("source was renamed/copied; relocate its references instead");
      } else if (status === "D" && before === mapped.source) deletion = true;
    }
    if (!deletion) throw Error("Git net diff does not prove deletion of the old source file");
    const patch = await git(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--unified=0",
      previous.revision,
      project.revision,
      "--",
      mapped.source,
    );
    deletions.push({
      ...historical.transition,
      file: mapped.source,
      deleted: true,
      treeDigest: digest(tree),
      diffDigest: digest(patch),
    });
    oldEvidence.push({
      source: target.source,
      lines: target.lines,
      digest: digest(previous.fragments.map((part) => part.text).join("\n")),
      resolution: structuredClone(previous),
    });
  }
  const snapshot = structuredClone(entry);
  for (const target of snapshot.targets) delete target.resolutionRef;
  metadata.retiredReferences ??= {};
  metadata.retiredReferences[ref] = {
    entry: snapshot,
    retirement: {
      basis: "session-source-retirement",
      action: "retire-deleted-source",
      snapshotDigest: digest(canonical(snapshot)),
      replacements: [],
      deletions,
      versionChanges: structuredClone(deletions),
      sourceEvidence: [...oldEvidence, ...structuredClone(evidence)],
      rationale: request.rationale,
    },
  };
  delete metadata.references[ref];
}
