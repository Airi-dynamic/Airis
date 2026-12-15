import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { digest } from "../../compiler/storage/content-identity.mjs";
import {
  createSourceSession,
  frozenSourceReader,
} from "../../compiler/source/metadata/source-metadata-files.mjs";
import {
  importSourceMetadata,
  sourceMetadataPath,
  stringifySourceMetadata,
  parseSourceMetadata,
} from "../../compiler/source/metadata/source-metadata.mjs";
import {
  upgradeMetadata,
  frozenRangeResolution,
} from "../../compiler/source/metadata/source-metadata-storage.mjs";
import {
  structuralSuccessors,
  reconcileSourceStructure,
} from "../../compiler/authoring/maintenance/source-structural-reconciliation.mjs";
import { sourceCompilationDigest } from "../../compiler/source/bindings/source-compilation-identity.mjs";
import { maintainSources } from "../../compiler/authoring/maintenance/source-maintenance.mjs";
import {
  nextSourceTasks,
  resolveSourceTask,
} from "../../compiler/authoring/maintenance/source-maintenance-tasks.mjs";

const config = { providers: [], sourceFiles: ["main.go"] };
function entry(first, last, rows, configurationDigest = sourceCompilationDigest(config)) {
  return {
    targets: [
      {
        resolution: {
          project: "sample",
          revision: "a".repeat(40),
          file: "main.go",
          variant: null,
          sourceDigest: "b".repeat(64),
          configurationDigest,
          fragments: [{ first, last, text: rows.join("\n") }],
        },
      },
    ],
  };
}
test("structural comparison keeps exact union, duplicate and build guards", () => {
  const old = entry(1, 2, ["one", "two"]),
    a = { document: "doc", ref: "a", entry: entry(1, 1, ["one"]) },
    b = { document: "doc", ref: "b", entry: entry(2, 2, ["two"]) };
  const projects = { sample: { configuration: structuredClone(config) } };
  assert.deepEqual(structuralSuccessors(old, [a, b], projects), { document: "doc", references: ["a", "b"] });
  assert.equal(structuralSuccessors(old, [a], projects), null);
  assert.equal(structuralSuccessors(old, [a, b, { ...b, ref: "duplicate" }], projects), null);
  assert.equal(structuralSuccessors(old, [a, { ...b, entry: entry(2, 2, ["changed"]) }], projects), null);
  assert.equal(
    structuralSuccessors(old, [a, b, { ...a, document: "other" }, { ...b, document: "other" }], projects),
    null,
  );
  const changed = structuredClone(b);
  changed.entry.targets[0].resolution.sourceDigest = "c".repeat(64);
  assert.equal(structuralSuccessors(old, [a, changed], projects), null);
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "source-structural-batch-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  await fs.mkdir(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Source fixture");
  git("config", "user.email", "fixture@example.invalid");
  const rows = ["package sample", "var A = 1", "var B = 2", "var C = 3"];
  await fs.writeFile(path.join(repo, "main.go"), rows.join("\n") + "\n");
  git("add", "main.go");
  git("commit", "-qm", "source");
  const lock = {
    projects: { sample: { root: "repo", revision: git("rev-parse", "HEAD"), configuration: config } },
    collections: { sample: { documents: { "01.md": { project: "sample" } } } },
  };
  await fs.writeFile(path.join(root, "symbols.lock.json"), JSON.stringify(lock));
  const session = await createSourceSession(root, { lockText: JSON.stringify(lock) });
  t.after(() => session.close());
  const document = "docs/sample/01.md",
    file = path.join(root, document),
    sidecar = sourceMetadataPath(file);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.mkdir(path.dirname(sidecar), { recursive: true });
  const reader = await frozenSourceReader(root, file, { session });
  const block = (a, b) =>
    "```context\nsource: main.go\nlines: L" +
    a +
    "-L" +
    b +
    "\ncontext:\nexternal_entry:\nRead records.\nupstream:\nA caller supplies this range.\noverview:\nRead the range.\ndownstream:\nThe caller consumes the result.\nexternal_exit:\nReturn to the caller.\n```\n```go\n" +
    rows.slice(a - 1, b).join("\n") +
    "\n```\n";
  async function imported(markdown, reservedIds = new Set()) {
    const value = importSourceMetadata(markdown, { reservedIds });
    for (const item of Object.values(value.metadata.references))
      for (const target of item.targets) {
        const m = /L(\d+)-L(\d+)/.exec(target.lines);
        target.resolution = frozenRangeResolution(await reader(target), [[+m[1], +m[2]]]);
      }
    return { ...value, metadata: upgradeMetadata(value.markdown, value.metadata) };
  }
  const old = await imported(block(1, 2) + block(3, 4));
  const current = await imported(
    rows.map((_, i) => block(i + 1, i + 1)).join("\n"),
    new Set(Object.keys(old.metadata.references)),
  );
  const metadata = {
    ...current.metadata,
    references: { ...old.metadata.references, ...current.metadata.references },
  };
  await fs.writeFile(file, current.markdown);
  await fs.writeFile(sidecar, stringifySourceMetadata(metadata, { root }));
  const original = await fs.readFile(sidecar, "utf8"),
    inputHash = digest(current.markdown + original);
  const tasks = Object.keys(old.metadata.references).map((ref, i) => ({
    id: "task-" + i,
    ref,
    reason: "orphan-reference",
    document,
    inputHash,
  }));
  const report = { results: [{ document, applied: true, tasks }], tasks };
  return { root, file, sidecar, original, markdown: current.markdown, report };
}

test("stale task generation leaves every orphan and source object active", async (t) => {
  const f = await fixture(t);
  const result = await reconcileSourceStructure({
    ...f,
    maintain: async () => ({
      ...f.report,
      tasks: f.report.tasks.map((task) => ({ ...task, inputHash: "changed" })),
    }),
  });
  assert.deepEqual(result, []);
  assert.equal(await fs.readFile(f.sidecar, "utf8"), f.original);
});
test("document drift while validating the batch aborts its atomic commit", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    reconcileSourceStructure({
      ...f,
      maintain: async () => {
        await fs.writeFile(f.file, f.markdown + "external edit\n");
        return f.report;
      },
    }),
    /changed|generation|concurrent|conflict/i,
  );
  assert.equal(await fs.readFile(f.sidecar, "utf8"), f.original);
  assert.equal(await fs.readFile(f.file, "utf8"), f.markdown + "external edit\n");
});

async function decisions(f) {
  const report = await maintainSources({
    root: f.root,
    scope: "docs/sample/01.md",
    force: true,
    reconcile: false,
  });
  assert.equal(report.tasks.length, 2);
  const page = await nextSourceTasks(f.root, report, { owner: "batch-test", limit: 100, budget: 1000000 });
  const metadata = parseSourceMetadata(await fs.readFile(f.sidecar, "utf8"), { root: f.root });
  const old = new Set(report.tasks.map((t) => t.ref));
  return page.items.map((task) => {
    const target = metadata.references[task.ref].targets[0];
    return {
      document: task.document,
      taskId: task.id,
      inputHash: task.inputHash,
      leaseToken: task.lease.token,
      action: "retire-reference",
      replacements: Object.keys(metadata.references).filter((id) => !old.has(id)),
      rationale: "The split excerpts retain every original source line in the same frozen file.",
      evidence: [
        {
          source: target.source,
          lines: target.lines,
          digest: digest(target.resolution.fragments.map((f) => f.text).join("\n")),
        },
      ],
    };
  });
}
test("leased retirement batch validates every member and commits all source archives", async (t) => {
  const f = await fixture(t),
    requests = await decisions(f);
  const result = await resolveSourceTask(f.root, requests);
  assert.equal(result.resolved.length, 2);
  const stored = parseSourceMetadata(await fs.readFile(f.sidecar, "utf8"), { root: f.root });
  assert.equal(Object.keys(stored.references).length, 4);
  assert.equal(Object.keys(stored.retiredReferences).length, 2);
  assert.equal(await fs.readFile(f.file, "utf8"), f.markdown);
});
test("a failed batch member leaves earlier valid decisions uncommitted", async (t) => {
  const f = await fixture(t),
    requests = await decisions(f);
  requests[1].evidence[0].digest = "0".repeat(64);
  await assert.rejects(resolveSourceTask(f.root, requests), /digest mismatch/);
  assert.equal(await fs.readFile(f.sidecar, "utf8"), f.original);
  const stored = parseSourceMetadata(f.original, { root: f.root });
  assert.equal(Object.keys(stored.references).length, 6);
});
test("batch rejects a missing lease, mixed generation, mixed document and duplicate task", async (t) => {
  const f = await fixture(t),
    requests = await decisions(f);
  const invalidLease = structuredClone(requests);
  invalidLease[1].leaseToken = "wrong";
  await assert.rejects(resolveSourceTask(f.root, invalidLease), /lease/);
  for (const field of ["inputHash", "document"]) {
    const changed = structuredClone(requests);
    changed[1][field] = "different";
    await assert.rejects(resolveSourceTask(f.root, changed), /one document, input generation/);
  }
  await assert.rejects(resolveSourceTask(f.root, [requests[0], requests[0]]), /duplicate/);
  await assert.rejects(resolveSourceTask(f.root, []), /1 to 100/);
  assert.equal(await fs.readFile(f.sidecar, "utf8"), f.original);
});
