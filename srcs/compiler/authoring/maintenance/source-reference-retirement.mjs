/** Retire a split/merged unit only after its evidence has an explicit destination. */
import { canonical, digest } from "../../storage/content-identity.mjs";
import { annotationSourceIdentity } from "../../../scripts/authoring/comments/code-annotations.mjs";
import { lineCommentSyntax } from "../../../scripts/authoring/comments/code-comment-syntax.mjs";
import { legacyCompatibleSourceResolution } from "../../source/bindings/source-compilation-identity.mjs";

export function retireSourceReference(
  metadata,
  ref,
  request,
  owners,
  evidence,
  excerpts = new Map(),
  projects = {},
) {
  const entry = metadata.references[ref];
  if (!entry || owners.has(ref)) throw Error("only an orphan reference can be retired");
  if (entry.binding?.status !== "verified") throw Error("retirement requires a verified old binding");
  if (metadata.retiredReferences?.[ref]) throw Error("reference was already retired");
  const replacements = request.replacements;
  if (
    !Array.isArray(replacements) ||
    !replacements.length ||
    new Set(replacements).size !== replacements.length
  )
    throw Error("retirement requires distinct replacement references");
  const successorTargets = replacements.flatMap((id) => {
    const replacement = metadata.references[id];
    if (
      id === ref ||
      !replacement ||
      owners.get(id)?.length !== 1 ||
      replacement.binding?.status !== "verified"
    )
      throw Error("replacement must have a unique current owner and verified binding");
    return replacement.targets;
  });
  for (const target of entry.targets) {
    // Older evidence may record a legacy digest of the same lock project's
    // configuration. Only exact aliases of that configuration are equal.
    const project = target.resolution?.project;
    const configuration = Object.hasOwn(projects, project) ? projects[project].configuration : undefined;
    const aligned = (resolution) =>
      configuration
        ? legacyCompatibleSourceResolution(resolution, target.resolution, configuration)
        : resolution;
    const proof = evidence.find((item) => item.source === target.source && item.lines === target.lines);
    if (!proof || canonical(aligned(proof.resolution)) !== canonical(target.resolution))
      throw Error("retirement must re-read every old frozen source fragment exactly");
    const ranges = successorTargets
      .filter((candidate) => {
        const { fragments: _a, ...a } = aligned(candidate.resolution ?? {});
        const { fragments: _b, ...b } = target.resolution;
        // Authored prefixes can change when a tutorial moves. The resolved
        // project, revision, file, build variant and full-file digest identify
        // the source; a matching spelling alone is neither needed nor enough.
        return canonical(a) === canonical(b);
      })
      .flatMap((candidate) => candidate.resolution.fragments);
    for (const fragment of target.resolution.fragments) {
      const rows = fragment.text.split("\n");
      for (const [index, line] of rows.entries()) {
        if (
          !line.trim() ||
          ranges.some(
            (range) => range.first <= fragment.first + index && range.last >= fragment.first + index,
          )
        )
          continue;
        // Implicit ranges are located by code identity and may omit a leading
        // source comment. Such a gap is safe only if the lexer proves it adds
        // no code/literal bytes AND the comment survives in a successor excerpt.
        const retainedComment = replacements.some((id) => {
          const excerpt = excerpts.get(id);
          if (
            !metadata.references[id].targets.some((candidate) => {
              const { fragments: _a, ...a } = aligned(candidate.resolution ?? {});
              const { fragments: _b, ...b } = target.resolution;
              return canonical(a) === canonical(b);
            })
          )
            return false;
          if (!excerpt || !excerpt.value.split("\n").some((row) => row.trimStart().startsWith(line.trim())))
            return false;
          const identity = (end) =>
            annotationSourceIdentity({
              text: rows.slice(0, end).join("\n"),
              language: excerpt.lang,
              meta: "",
            });
          const before = identity(index),
            after = identity(index + 1);
          if (canonical(before) === canonical(after)) return true;
          // The shared lexer retains a token separator when it sees /*.
          // At the end of a prefix, a standalone opener therefore produces
          // one empty code row rather than a comment row. Admit only that
          // exact delta, in a C-comment language, with the opener literally
          // retained above. An opener inside a raw/string literal adds real
          // bytes; code beside the opener also fails this identity comparison.
          return (
            lineCommentSyntax(excerpt.lang)?.lexer === "c" &&
            /^\s*\/\*\s*$/u.test(line) &&
            after.length === before.length + 1 &&
            after.at(-1) === "" &&
            canonical(before) === canonical(after.slice(0, -1))
          );
        });
        if (!retainedComment) throw Error("replacement ranges must preserve every nonblank old source line");
      }
    }
  }
  if (!request.rationale?.trim()) throw Error("retirement requires a structural rationale");
  const snapshot = structuredClone(entry);
  // Archives are durable inputs. Never leave pointers into the live evidence
  // table, which compaction deliberately rebuilds from active references.
  for (const target of snapshot.targets) delete target.resolutionRef;
  metadata.retiredReferences ??= {};
  metadata.retiredReferences[ref] = {
    entry: snapshot,
    retirement: {
      basis: "session-source-retirement",
      snapshotDigest: digest(canonical(snapshot)),
      replacements: [...replacements],
      sourceEvidence: structuredClone(evidence),
      rationale: request.rationale,
    },
  };
  delete metadata.references[ref];
}
