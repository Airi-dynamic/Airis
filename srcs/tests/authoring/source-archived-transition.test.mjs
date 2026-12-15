import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  createSourceSession,
  frozenSourceReader,
} from "../../compiler/source/metadata/source-metadata-files.mjs";
import {
  frozenRangeResolution,
  retainedSourceMatches,
  snippetMatcher,
} from "../../compiler/source/metadata/source-metadata-storage.mjs";
import { digest } from "../../compiler/storage/content-identity.mjs";
import {
  createSourceTransitionPlan,
  validateSourceTransitions,
  historicalSourceForTransition,
} from "../../compiler/authoring/maintenance/source-epoch-transition.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "source-archived-transition-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  await fs.mkdir(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Source fixture");
  git("config", "user.email", "fixture@example.invalid");
  await fs.writeFile(path.join(repo, "main.go"), "package sample\nfunc first() {}\n");
  git("add", "main.go");
  git("commit", "-qm", "initial");
  const before = git("rev-parse", "HEAD");
  const oldProject = {
    root: "repo",
    revision: before,
    index: "a".repeat(64),
    configuration: { providers: [], sourceFiles: ["main.go"] },
  };
  const oldLock = {
    projects: { archived: oldProject },
    collections: { sample: { documents: { "01.md": { project: "archived" } } } },
  };
  const file = path.join(root, "docs/sample/01.md");
  const oldSession = await createSourceSession(root, { lockText: JSON.stringify(oldLock) });
  const oldReader = await frozenSourceReader(root, file, { session: oldSession });
  const previous = frozenRangeResolution(await oldReader({ source: "main.go", lines: "L1-L2" }), [[1, 2]]);
  oldSession.close();
  await fs.writeFile(path.join(repo, "main.go"), "// inserted\npackage sample\nfunc first() {}\n");
  git("add", "main.go");
  git("commit", "-qm", "advance");
  const after = git("rev-parse", "HEAD");
  const currentProject = {
    root: "repo",
    revision: after,
    configuration: { providers: [], sourceFiles: ["main.go", "other.go"] },
  };
  const lock = {
    projects: { current: currentProject },
    collections: { sample: { documents: { "01.md": { project: "current" } } } },
  };
  const session = await createSourceSession(root, { lockText: JSON.stringify(lock) });
  t.after(() => session.close());
  const reader = await frozenSourceReader(root, file, { session });
  const current = await reader({ source: "main.go", lines: "L2-L3" });
  return { root, file, session, previous, current, oldProject };
}

test("archived epoch validates old Git evidence without adding an unused live project", async (t) => {
  const f = await fixture(t);
  const plan = createSourceTransitionPlan(f.session, "archived", "current", { priorProject: f.oldProject });
  assert.equal(f.session.lock.projects.archived, undefined);
  const result = await historicalSourceForTransition(f.root, f.file, f.session, plan, f.previous, f.current);
  assert.equal(result.source.text, "package sample\nfunc first() {}\n");
  assert.equal(result.transition.priorProject.revision, f.previous.revision);
});

test("archived transition rejects repository, compiler, revision and lock drift", async (t) => {
  const f = await fixture(t);
  for (const change of [
    (p) => (p.root = "elsewhere"),
    (p) => (p.configuration.providers = [{ backend: "go" }]),
  ]) {
    const prior = structuredClone(f.oldProject);
    change(prior);
    assert.throws(
      () => createSourceTransitionPlan(f.session, "archived", "current", { priorProject: prior }),
      /repository or build/,
    );
  }
  const plan = createSourceTransitionPlan(f.session, "archived", "current", { priorProject: f.oldProject });
  const wrongRevision = structuredClone(plan);
  wrongRevision.projects[0].fromRevision = "0".repeat(40);
  assert.throws(() => validateSourceTransitions(f.session, wrongRevision), /frozen epochs/);
  assert.throws(
    () => validateSourceTransitions(f.session, { ...plan, lockDigest: "0".repeat(64) }),
    /exact current lock/,
  );
});

test("a forged archived project cannot authenticate old source or configuration proof", async (t) => {
  const f = await fixture(t);
  const plan = createSourceTransitionPlan(f.session, "archived", "current", { priorProject: f.oldProject });
  const badSource = structuredClone(f.previous);
  badSource.fragments[0].text = "forged";
  await assert.rejects(
    historicalSourceForTransition(f.root, f.file, f.session, plan, badSource, f.current),
    /frozen object/,
  );
  const badBuild = { ...f.previous, configurationDigest: "0".repeat(64) };
  await assert.rejects(
    historicalSourceForTransition(f.root, f.file, f.session, plan, badBuild, f.current),
    /old build identity/,
  );
});

test("an archived declaration cannot override a live project with different inputs", async (t) => {
  const f = await fixture(t);
  f.session.lock.projects.archived = { ...f.oldProject, root: "different" };
  assert.throws(
    () => createSourceTransitionPlan(f.session, "archived", "current", { priorProject: f.oldProject }),
    /conflicts/,
  );
});

test("identical full file retains a known repeated position; changed files remain ambiguous", () => {
  const text = "first\nreturn;\nnext\nreturn;\n";
  const previous = { sourceDigest: digest(text), fragments: [{ first: 4, last: 4, text: "return;" }] };
  assert.deepEqual(retainedSourceMatches(previous, text, snippetMatcher(text)), [[{ first: 4, last: 4 }]]);
  const changed = "inserted\n" + text;
  assert.deepEqual(retainedSourceMatches(previous, changed, snippetMatcher(changed)), [
    [
      { first: 3, last: 3 },
      { first: 5, last: 5 },
    ],
  ]);
});

test("a full-file hash alone cannot preserve corrupted fragment text", () => {
  const text = "first\nreturn;\n";
  const previous = { sourceDigest: digest(text), fragments: [{ first: 2, last: 2, text: "forged" }] };
  assert.deepEqual(retainedSourceMatches(previous, text, snippetMatcher(text)), [[]]);
});

test("transition projection accepts operational adapter changes but retains compiler inputs", () => {
  const base = {
    root: "repo",
    revision: "a".repeat(40),
    configuration: {
      providers: [],
      partialProviders: [
        {
          backend: "make",
          adapterSha256: "1".repeat(64),
          compilerFlags: ["-DKEEP"],
          unknownInput: "retain",
        },
      ],
      sourceFiles: ["main.cpp"],
    },
  };
  const after = structuredClone(base);
  after.revision = "b".repeat(40);
  after.configuration.partialProviders[0].adapterSha256 = "2".repeat(64);
  after.configuration.sourceFiles.push("other.cpp");
  const session = { lockDigest: "c".repeat(64), lock: { projects: { before: base, after } } };
  assert.doesNotThrow(() => createSourceTransitionPlan(session, "before", "after"));
  for (const field of ["compilerFlags", "unknownInput"]) {
    const changed = structuredClone(session);
    changed.lock.projects.after.configuration.partialProviders[0][field] =
      field === "compilerFlags" ? ["-DCHANGED"] : "changed";
    assert.throws(() => createSourceTransitionPlan(changed, "before", "after"), /repository or build/);
  }
});
