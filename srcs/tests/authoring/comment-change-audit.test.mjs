import test from "node:test";
import assert from "node:assert/strict";
import { parseAddedComments } from "../../scripts/authoring/comments/comment-change-audit.mjs";

test("Chinese paths and staged-style additions keep exact new-side coordinates", () => {
  const diff = [
    "diff --git a/src/guide/中文.md b/src/guide/中文.md",
    "--- a/src/guide/中文.md",
    "+++ b/src/guide/中文.md",
    "@@ -5,2 +5,3 @@",
    "-old",
    "+int x; // 来自配置中的并发上限",
    "+",
    "+// 设置 x 这一字段或配置项，并保留示例所需取值",
    "@@ -19 +20 @@",
    "-// old",
    "+<!--@ 由消费者读取的版本身份 -->",
    "diff --git a/deleted.md b/deleted.md",
    "--- a/deleted.md",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-// deleted",
  ].join("\n");
  const rows = parseAddedComments(diff);
  assert.deepEqual(
    rows.map(({ file, line, knownPlaceholder }) => ({ file, line, knownPlaceholder })),
    [
      { file: "src/guide/中文.md", line: 5, knownPlaceholder: false },
      { file: "src/guide/中文.md", line: 7, knownPlaceholder: true },
      { file: "src/guide/中文.md", line: 20, knownPlaceholder: false },
    ],
  );
});

test("file headers and removed lines never become comment candidates", () => {
  assert.deepEqual(parseAddedComments("--- a/x.md\n+++ b/x.md\n@@ -1 +1 @@\n-// removed\n+value"), []);
});

test("incremental comment-change audits keep other documents outside the requested scope", async (t) => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { auditCommentChanges } = await import("../../scripts/authoring/comments/comment-change-audit.mjs");
  const root = await mkdtemp(join(tmpdir(), "comment-audit-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await writeFile(join(root, "wanted.md"), "// selected note\n");
  await writeFile(join(root, "other.md"), "// unrelated note\n");
  const report = auditCommentChanges(root, { paths: ["wanted.md"] });
  assert.deepEqual(
    report.untracked.map((row) => row.file),
    ["wanted.md"],
  );
  assert.equal(auditCommentChanges(root).untracked.length, 2);
});
