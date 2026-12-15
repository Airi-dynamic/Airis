import test from "node:test";
import assert from "node:assert/strict";
import {
  verifySameGitSourceForBuildReview,
  reviewSourceBuildContext,
} from "../../compiler/source/verification/source-build-context-review.mjs";
import { frozenRangeResolution } from "../../compiler/source/metadata/source-metadata-storage.mjs";
const revision = "a".repeat(40),
  project = { root: "PROJECTS/example", revision };
const current = {
  identity: {
    project: "example",
    revision,
    configurationDigest: "b".repeat(64),
    file: "main.go",
    variant: null,
  },
  text: "package main\nfunc main() {}\n",
};
const previous = { ...frozenRangeResolution(current, [[2, 2]]), configurationDigest: "c".repeat(64) };
test("explicit Git source review retains the old digest without asserting build equivalence", () => {
  const before = structuredClone(previous),
    proof = verifySameGitSourceForBuildReview(project, previous, current);
  assert.equal(proof.sourceDigest, previous.sourceDigest);
  assert.equal(proof.fromConfigurationDigest, previous.configurationDigest);
  assert.equal(proof.toConfigurationDigest, current.identity.configurationDigest);
  assert.deepEqual(previous, before);
});
test("Git source review rejects changed source, identities, variants and local snapshots", () => {
  const cases = [
    [{ ...project, kind: "local" }, previous, current],
    [{ ...project, revision: "d".repeat(40) }, previous, current],
    [project, { ...previous, project: "different" }, current],
    [project, { ...previous, file: "other.go" }, current],
    [project, { ...previous, variant: "linux" }, current],
    [project, { ...previous, sourceDigest: "f".repeat(64) }, current],
    [project, { ...previous, fragments: [{ ...previous.fragments[0], first: 1 }] }, current],
    [project, previous, { ...current, text: "// changed outside excerpt\n" + current.text }],
    [project, previous, { ...current, identity: { ...current.identity, variant: "linux" } }],
    [project, { ...previous, fragments: [] }, current],
  ];
  for (const args of cases) assert.throws(() => verifySameGitSourceForBuildReview(...args));
  const dependency = { ...current, identity: { ...current.identity, file: "@dependencies/stdlib/main.go" } };
  assert.throws(() =>
    verifySameGitSourceForBuildReview(project, { ...previous, file: dependency.identity.file }, dependency),
  );
});

test("same-Git review cannot select a duplicate fragment at a different location", async () => {
  const source = { ...current, text: "package main\nfunc main() {}\n// boundary\nfunc main() {}\n" };
  const old = { ...frozenRangeResolution(source, [[2, 2]]), configurationDigest: "c".repeat(64) };
  const target = { source: "main.go", lines: "L2-L2", resolution: old };
  const candidate = {
    source: "main.go",
    lines: "L4-L4",
    resolution: frozenRangeResolution(source, [[4, 4]]),
  };
  const reader = async () => source;
  reader.session = { lock: { projects: { example: project } } };
  await assert.rejects(
    reviewSourceBuildContext({
      entry: { targets: [target] },
      task: { target },
      reader,
      request: {
        reviewMode: "same-git-object",
        source: candidate.source,
        lines: candidate.lines,
        rationale: "Review the exact immutable source",
      },
      evidence: [candidate],
    }),
    /cannot relocate or replace/,
  );
  assert.deepEqual(target.resolution, old);
});
