import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadCollectionConfig } from "../../scripts/config-runtime.mjs";
import {
  commentsEnabled,
  sourcesEnabled,
  minimapEnabled,
  assertCollectionSourceAdmission,
} from "../../compiler/document/title/collection-checks.mjs";
import { assertCommittedCommentPolicy } from "../../compiler/authoring/comments/comment-policy.mjs";
import { commentReviewIdentity } from "../../compiler/authoring/comments/comment-gate-contract.mjs";
import { captureAuthoredCodeAdmission } from "../../compiler/authoring/comments/authored-code-preflight.mjs";
import { documentQualityForTask } from "../../compiler/authoring/document-quality.mjs";

const disabled = { checks: { comments: false, sources: false }, minimap: false };

test("collection options are explicit booleans and source checks require navigation to be off", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "collection-checks-"));
  try {
    const file = path.join(root, "collection.yaml");
    await writeFile(
      file,
      "version: 1\nmode: publish\nsymbols: off\nchecks:\n  comments: false\n  sources: false\nminimap: false\n",
    );
    const config = loadCollectionConfig(root, root);
    assert.equal(commentsEnabled(config), false);
    assert.equal(sourcesEnabled(config), false);
    assert.equal(minimapEnabled(config), false);
    for (const yaml of [
      "checks:\n  sources: no\n",
      "checks:\n  surprise: false\n",
      "minimap: off\n",
      "symbols: required\nchecks:\n  sources: false\n",
    ]) {
      await writeFile(file, "version: 1\n" + yaml);
      assert.throws(() => loadCollectionConfig(root, root));
    }
    for (const predicate of [commentsEnabled, sourcesEnabled, minimapEnabled])
      assert.equal(predicate({}), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("source failure stops formal publication before native collection; disabled and local views retain their policy", () => {
  const docs = [{ sourcePath: "fixture.md", sourceDiagnostics: [{ reason: "missing-range" }] }];
  assert.throws(() => assertCollectionSourceAdmission(docs, {}, "publish"), /before semantic collection/);
  assert.doesNotThrow(() => assertCollectionSourceAdmission(docs, disabled, "publish"));
  assert.doesNotThrow(() => assertCollectionSourceAdmission(docs, {}, "local"));
  assert.doesNotThrow(() =>
    assertCollectionSourceAdmission([{ sourceDiagnostics: [{ reason: "orphan-reference" }] }], {}, "publish"),
  );
});

test("disabled author checks do not run an auditor and remain disabled instead of passing", async () => {
  const hash = "a".repeat(64),
    document = { id: "fixture", sourcePath: "fixture.md", input: { hash, size: 4 }, checks: disabled.checks };
  const [captured] = await captureAuthoredCodeAdmission([document], {
    algorithm: "fixture-algorithm",
    resolveAudit: () => {
      throw Error("must not audit disabled input");
    },
  });
  assert.equal(captured.authoredAudit, null);
  const quality = documentQualityForTask({ ...captured, hash });
  assert.equal(quality.summary.qualityAudit, "disabled");
  assert.equal(quality.summary.status, "disabled");
  assert.equal(quality.summary.enforced, false);
  assert.throws(() => documentQualityForTask({ ...captured, hash, checks: { comments: true } }), /尚未完成/);
});

test("publication trusts the captured collection policy, never a disabled claim from the page", () => {
  const receipt = {
    collections: {
      fixture: {
        commentPolicy: commentReviewIdentity(),
        docs: {
          page: {
            sourceHash: "a".repeat(64),
            quality: { summary: { qualityAudit: "disabled" } },
            sourceStatus: { state: "disabled", diagnostics: [] },
          },
        },
        gates: { sources: [] },
      },
    },
    publication: { collections: { fixture: disabled } },
  };
  assert.doesNotThrow(() => assertCommittedCommentPolicy(receipt, { portal: false }));
  receipt.publication.collections.fixture = {};
  assert.throws(
    () => assertCommittedCommentPolicy(receipt, { portal: false }),
    /formal comment verification/,
  );
  receipt.publication.collections.fixture = { checks: { comments: false } };
  assert.throws(
    () => assertCommittedCommentPolicy(receipt, { portal: false }),
    /formal comment verification/,
  );
});
