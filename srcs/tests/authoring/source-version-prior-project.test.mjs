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
import { frozenRangeResolution } from "../../compiler/source/metadata/source-metadata-storage.mjs";
import { supersedeSourceVersion } from "../../compiler/authoring/maintenance/source-version-supersession.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "source-prior-project-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  await fs.mkdir(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Source fixture");
  git("config", "user.email", "fixture@example.invalid");
  await fs.writeFile(path.join(repo, "main.go"), "package sample\nfunc first() {}\nfunc second() {}\n");
  git("add", "main.go");
  git("commit", "-qm", "initial");
  const before = git("rev-parse", "HEAD");
  await fs.writeFile(path.join(repo, "other.txt"), "unrelated change\n");
  git("add", "other.txt");
  git("commit", "-qm", "advance");
  const after = git("rev-parse", "HEAD"),
    configuration = { providers: [] };
  const priorProject = { root: "repo", revision: before, configuration };
  const lock = {
    projects: { current: { root: "repo", revision: after, configuration } },
    collections: { sample: { documents: { "01.md": { project: "current" } } } },
  };
  const session = await createSourceSession(root, { lockText: JSON.stringify(lock) });
  t.after(() => session.close());
  const file = path.join(root, "docs/sample/01.md"),
    reader = await frozenSourceReader(root, file, { session });
  const current = await reader({ source: "main.go", lines: "L1-L3" });
  const old = { ...frozenRangeResolution(current, [[1, 3]]), project: "archived", revision: before };
  const target = { source: "main.go", lines: "L1-L3", resolution: old };
  const next = { source: "main.go", lines: "L1-L3", resolution: frozenRangeResolution(current, [[1, 3]]) };
  const metadata = {
    references: {
      old: { binding: { status: "verified" }, targets: [target] },
      next: { binding: { status: "verified" }, targets: [next] },
    },
  };
  const request = {
    replacements: ["next"],
    rationale: "All source lines retained under the new frozen epoch",
    priorProjects: { [old.configurationDigest]: priorProject },
  };
  return { root, file, reader, metadata, request, owners: new Map([["next", [{}]]]) };
}

test("version retirement accepts an authenticated prior project absent from the current lock", async (t) => {
  const f = await fixture(t);
  assert.equal(f.reader.session.lock.projects.archived, undefined);
  await supersedeSourceVersion({ ...f, ref: "old", evidence: [] });
  assert.equal(f.metadata.references.old, undefined);
  assert.equal(f.metadata.retiredReferences.old.retirement.versionChanges[0].from, "archived");
  assert.equal(
    f.metadata.retiredReferences.old.entry.targets[0].resolution.fragments[0].text,
    "package sample\nfunc first() {}\nfunc second() {}",
  );
});

test("archived-project fallback still rejects a replacement missing unchanged source", async (t) => {
  const f = await fixture(t),
    current = await f.reader({ source: "main.go", lines: "L1-L2" });
  f.metadata.references.next.targets[0] = {
    source: "main.go",
    lines: "L1-L2",
    resolution: frozenRangeResolution(current, [[1, 2]]),
  };
  await assert.rejects(
    supersedeSourceVersion({ ...f, ref: "old", evidence: [] }),
    /omits unchanged source line/,
  );
  assert.ok(f.metadata.references.old);
  assert.equal(f.metadata.retiredReferences, undefined);
});
