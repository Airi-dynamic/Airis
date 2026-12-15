import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadSourceSafety, sourceSafetyView } from "../../compiler/source/verification/source-safety.mjs";
import { candidateSafetyProjection } from "../../compiler/source/verification/source-safety-candidate.mjs";
import { verifiedOriginalExcerpts } from "../../compiler/authoring/comments/comment-source-proof.mjs";
import { NavigationCodecGraph } from "../../compiler/navigation/records/navigation-codec.mjs";
import { projectNavigationSourceSafety } from "../../compiler/navigation/inputs/navigation-source-safety.mjs";
import { digest, canonical } from "../../compiler/storage/content-identity.mjs";
import {
  evaluateCoverage,
  coverageExitCode,
  renderSummary,
  computeEvalFingerprint,
} from "../../scripts/eval-coverage.mjs";
import { renderCoverageReport } from "../../scripts/authoring/coverage/coverage-report.mjs";

const secret = "fixture-secret-token-1234";
const source = `before=1\nauth="${secret}"\nafter=2\n`;
async function fixture(t, { credential = secret } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "docs-source-safety-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repository = path.join(root, "repo");
  await fs.mkdir(repository);
  await fs.mkdir(path.join(root, "config"));
  execFileSync("git", ["init", "-q", repository]);
  const actualSource = source.replace(secret, credential);
  await fs.writeFile(path.join(repository, "worker.py"), actualSource);
  execFileSync("git", ["-C", repository, "add", "."]);
  execFileSync("git", [
    "-C",
    repository,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "fixture",
  ]);
  const revision = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const lock = { projects: { fixture: { root: "repo", revision } } };
  await fs.writeFile(path.join(root, "symbols.lock.json"), JSON.stringify(lock));
  const row = actualSource.split("\n")[1],
    startByte = Buffer.byteLength('auth="');
  const config = {
    version: 1,
    redactions: [
      {
        id: "fixture-auth",
        project: "fixture",
        revision,
        file: "worker.py",
        fileSha256: digest(actualSource),
        line: 2,
        lineSha256: digest(row),
        startByte,
        endByte: startByte + credential.length,
        reason: "fixture credential",
      },
    ],
  };
  const save = async (value) =>
    fs.writeFile(path.join(root, "config/source-safety.json"), JSON.stringify(value));
  await save(config);
  const identity = { project: "fixture", revision, file: "worker.py" };
  return { root, config, save, identity, source: actualSource, policy: loadSourceSafety(root) };
}

test("single-line safety witness preserves raw Git evidence and byte coordinates", async (t) => {
  const { policy, identity } = await fixture(t),
    raw = { identity, text: source };
  const view = sourceSafetyView(raw, policy);
  assert.equal(view.text, source);
  assert.equal(digest(view.text), digest(source));
  assert.equal(Buffer.byteLength(view.displayText), Buffer.byteLength(source));
  assert.equal(view.displayText.split("\n").length, source.split("\n").length);
  assert.ok(view.displayText.includes("[REDACTED]"));
  assert.ok(!view.displayText.includes(secret));
  assert.equal(view.safetyRedactions.length, 1);
  assert.throws(() => policy.assertSafe(source), /unredacted protected value/);
  assert.throws(() => policy.displaySource({ ...raw, text: source + "changed" }), /witness/);
  assert.deepEqual(raw, { identity, text: source });
});

test("short signing values use a scoped literal placeholder without rewriting names", async (t) => {
  const { policy, identity, source: raw } = await fixture(t, { credential: "fixture" });
  const view = sourceSafetyView({ identity, text: raw }, policy);
  assert.ok(view.displayText.includes('auth="*******"'));
  assert.equal(Buffer.byteLength(view.displayText), Buffer.byteLength(raw));
  assert.equal(policy.sanitize("fixture project\n" + raw), "fixture project\n" + view.displayText);
  assert.equal(candidateSafetyProjection(raw, view.displayText), view.displayText);
  const proofs = await verifiedOriginalExcerpts(markdown(view.displayText), {
    readSource: async () => view,
    onUnverified: () => {},
  });
  assert.equal(proofs.size, 1);
  assert.equal([...proofs.values()][0].codeIdentityPreserved, false);
});

test("stale, broad, duplicate and malformed rules are rejected without source disclosure", async (t) => {
  const { root, config, save } = await fixture(t);
  const cases = [
    (c) => (c.redactions[0].file = "**/*.py"),
    (c) => (c.redactions[0].line = "2-3"),
    (c) => (c.redactions[0].lineSha256 = "0".repeat(64)),
    (c) => (c.redactions[0].fileSha256 = "0".repeat(64)),
    (c) => (c.redactions[0].revision = "0".repeat(40)),
    (c) => (c.redactions[0].endByte = 999),
    (c) => (c.redactions[0].startByte = -1),
    (c) => (c.redactions[0].reason = ""),
    (c) => (c.redactions[0].unknown = true),
    (c) => c.redactions.push({ ...c.redactions[0] }),
    (c) => c.redactions.push({ ...c.redactions[0], id: "fixture-overlap" }),
    (c) => (c.redactions = []),
  ];
  for (const mutate of cases) {
    const next = structuredClone(config);
    mutate(next);
    await save(next);
    assert.throws(
      () => loadSourceSafety(root),
      (error) => error.code === "SOURCE_SAFETY_INVALID" && !error.message.includes(secret),
    );
  }
});

const markdown = (code) =>
  `\`\`\`context\nsource: worker.py\nlines: L1-L3\ncontext:\nexternal_entry:\nA fixture request needs authentication.\nupstream:\nsequence:\n  item: Caller\n    Input is ready.\noverview:\nPrepare authentication.\ndownstream:\nsequence:\n  item: Consumer\n    Continue after authentication.\nexternal_exit:\nReturn the result.\n\`\`\`\n\n\`\`\`python\n${code.trimEnd()}\n\`\`\`\n`;
test("exact placeholder is admitted only by independently validated frozen-source policy", async (t) => {
  const { policy, identity } = await fixture(t),
    view = sourceSafetyView({ identity, text: source }, policy);
  const safe = markdown(view.displayText),
    pending = [];
  const proofs = await verifiedOriginalExcerpts(safe, {
    readSource: async () => view,
    onUnverified: (row) => pending.push(row),
  });
  assert.equal(proofs.size, 1);
  assert.equal(pending.length, 0);
  const proof = [...proofs.values()][0];
  assert.equal(proof.reason, "verified-source-with-data-safety-redaction");
  assert.equal(proof.codeIdentityPreserved, false);
  assert.equal(proof.sourceHash, digest(source));
  assert.equal(proof.safetyRedactions[0].line, 2);
  const rejected = [];
  const noPolicy = await verifiedOriginalExcerpts(safe, {
    readSource: async () => ({ identity, text: source }),
    onUnverified: (row) => rejected.push(row),
  });
  assert.equal(noPolicy.size, 0);
  assert.ok(rejected.some((row) => row.reason === "code-identity-differs"));
  const bad = await verifiedOriginalExcerpts(markdown(view.displayText.replace("after=2", "after=3")), {
    readSource: async () => view,
    onUnverified: () => {},
  });
  assert.equal(bad.size, 0);
  // Owner recovery is explicitly not a source authority.
  assert.equal(candidateSafetyProjection(source, view.displayText), view.displayText);
});

test("public CAS closes over safe source, hover, search metadata and downloads only", async (t) => {
  const { root, policy } = await fixture(t),
    graph = new NavigationCodecGraph(path.join(root, "cache"));
  const empty = await graph.table([]);
  const bytes = Buffer.from(source),
    cut = source.indexOf(secret) + 8;
  const pieces = [bytes.subarray(0, cut), bytes.subarray(cut)];
  let start = 0,
    line = 1,
    column = 0;
  const windows = [];
  for (const [bucket, piece] of pieces.entries()) {
    const text = piece.toString();
    const artifact = {
      abi: "airi-code/3",
      hash: digest(text),
      sourceHash: digest(source),
      language: "python",
      palette: [],
      lines: [],
      lexical: [],
    };
    windows.push([
      String(bucket),
      await graph.put("window", { start, end: start + piece.length, line, column, text, code: artifact }),
    ]);
    start += piece.length;
    const rows = text.split("\n");
    line += rows.length - 1;
    column = rows.length > 1 ? rows.at(-1).length : column + text.length;
  }
  const windowsRef = await graph.table(windows, { resources: true });
  const declaration = `auth="${secret}"`,
    hoverCode = await graph.put("hover-code", {
      code: {
        abi: "airi-code/3",
        hash: digest(declaration),
        sourceHash: digest(declaration),
        links: [{ url: "https://example.invalid/" + secret }],
      },
    });
  const hovers = await graph.put(
    "hovers",
    { items: [{ markdown: declaration, blocks: [{ text: declaration, codeRef: hoverCode }] }] },
    [hoverCode],
  );
  const hoverTable = await graph.table([["0", hovers]], { resources: true });
  const file = await graph.put(
    "file",
    {
      path: "worker.py",
      hash: digest(source),
      bytes: bytes.length,
      windows: windowsRef,
      occurrences: empty,
      hovers: hoverTable,
    },
    [windowsRef, empty, hoverTable],
  );
  const files = await graph.table([["worker.py", file]], { resources: true });
  const symbols = await graph.table(
    [
      [
        "auth",
        {
          tag: "symbol-record",
          definitions: [],
          declarations: [],
          typeDefinitions: [],
          implementations: [],
          references: [],
          hover: {
            declaration,
            code: { abi: "airi-code/3", hash: digest(declaration), sourceHash: digest(declaration) },
          },
        },
      ],
    ],
    { resources: "symbol-records" },
  );
  const ref = await graph.put(
    "index",
    {
      abi: "airi-navigation/4",
      project: "fixture",
      request: "a".repeat(64),
      snapshot: "b".repeat(64),
      inventory: "c".repeat(64),
      files,
      symbols,
      guides: empty,
    },
    [files, symbols, empty],
  );
  const index = { ref, value: await graph.read(ref) };
  const projected = await projectNavigationSourceSafety(graph.store.root, index, policy);
  assert.notEqual(projected.ref.hash, ref.hash);
  assert.equal(projected.sourceSafety.files.length, 1);
  const currentFile = await graph.read(await graph.lookup(projected.value.files, "worker.py"));
  assert.equal(currentFile.originalHash, digest(source));
  assert.equal(currentFile.dataSafety.status, "redacted-display");
  let full = "";
  for (const bucket of ["0", "1"]) {
    const window = await graph.read(await graph.lookup(currentFile.windows, bucket));
    full += window.text;
    assert.equal(window.code.hash, digest(window.text));
    assert.equal(window.code.sourceHash, currentFile.hash);
  }
  assert.equal(currentFile.hash, digest(full));
  assert.equal(full, policy.sanitize(source));
  const currentHovers = await graph.read(await graph.lookup(currentFile.hovers, "0"));
  const currentHoverCode = await graph.read(currentHovers.items[0].blocks[0].codeRef);
  assert.equal(currentHoverCode.code.hash, digest(policy.sanitize(declaration)));
  assert.deepEqual(currentHoverCode.code.links, []);
  const closure = await graph.closure(projected.ref);
  for (const child of closure.values()) {
    const value = await graph.read(child);
    assert.ok(!canonical(value).includes(secret));
  }
  // Private origin remains byte-identical and unreachable from the public DAG.
  assert.ok((await graph.read(windows[0][1])).text.includes("fixture-"));
  assert.ok(!closure.some((row) => row.hash === windows[0][1].hash));
  const again = await projectNavigationSourceSafety(graph.store.root, index, policy);
  assert.equal(again.ref.hash, projected.ref.hash);
});

test("strict coverage reports safety placeholders separately and never accepts a missing row", async (t) => {
  const { root, policy, identity, save, config } = await fixture(t);
  const collection = path.join(root, "docs/demo");
  await fs.mkdir(path.join(collection, "coverage"), { recursive: true });
  await fs.mkdir(path.join(root, "config/resources/sources"), { recursive: true });
  await fs.mkdir(path.join(root, "PROJECTS"));
  await fs.symlink(path.join(root, "repo"), path.join(root, "PROJECTS/fixture"));
  await fs.writeFile(path.join(root, "project.yaml"), "site:\n  srcRoot: src\n");
  await fs.writeFile(
    path.join(root, "config/resources/sources/fixture.yaml"),
    JSON.stringify({
      path: "fixture",
      url: "https://example.invalid/fixture.git",
      branch: "master",
      checkout: identity.revision,
      commits: [identity.revision],
    }),
  );
  await fs.writeFile(
    path.join(collection, "collection.yaml"),
    JSON.stringify({
      version: 1,
      description: "safety fixture",
      mode: "local",
      symbols: "off",
      sources: [{ id: "fixture", revision: identity.revision }],
    }),
  );
  await fs.writeFile(
    path.join(collection, "coverage/core.yaml"),
    JSON.stringify({
      description: "fixture",
      documents: [{ match: ["chapter.md"], evaluate: true, sections: ["5"], reason: "fixture" }],
      include: ["worker.py"],
      exclude: [],
    }),
  );
  const chapter = path.join(collection, "chapter.md"),
    safe = sourceSafetyView({ identity, text: source }, policy).displayText;
  const heading = "```section 1\nnumber: 5\nprimary_symbol: none\ntopic: Fixture\nsummary: Fixture\n```\n\n";
  await fs.writeFile(chapter, heading + markdown(safe));
  const options = { docsRoot: path.join(root, "docs"), directories: ["demo"], sourceSafetyRoot: root };
  const report = evaluateCoverage(options);
  assert.equal(coverageExitCode(report, true), 0);
  assert.equal(report.summary.expected, 3);
  assert.equal(report.summary.covered, 3);
  assert.equal(report.summary.originalCovered, 2);
  assert.equal(report.summary.safetyRedactions, 1);
  assert.equal(report.safetyRedactions[0].line, 2);
  assert.ok(renderSummary(report).includes("数据安全屏蔽"));
  assert.ok(renderCoverageReport(report).includes("不是原文展示"));
  const before = computeEvalFingerprint(options);
  const next = structuredClone(config);
  next.redactions[0].reason = "updated approval";
  await save(next);
  assert.notEqual(computeEvalFingerprint(options), before);
  await fs.writeFile(
    chapter,
    heading +
      markdown(
        safe
          .split("\n")
          .filter((row) => !row.startsWith("auth="))
          .join("\n"),
      ),
  );
  const missing = evaluateCoverage(options);
  assert.equal(coverageExitCode(missing, true), 1);
  assert.equal(missing.summary.covered, 2);
  assert.equal(missing.summary.safetyRedactions, 0);
  assert.equal(missing.targets[0].files[0].missing[0].line, 2);
});
