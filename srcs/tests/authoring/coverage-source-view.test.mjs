import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createCoverageSourceView } from "../../scripts/authoring/coverage/coverage-source-view.mjs";
import { computeEvalFingerprint, evaluateCoverage } from "../../scripts/eval-coverage.mjs";
import {
  importSourceMetadata,
  verifySourceMetadata,
  sourceMetadataPath,
  stringifySourceMetadata,
} from "../../compiler/source/metadata/source-metadata.mjs";
import { externalizeSourceBindings } from "../../compiler/source/bindings/source-implicit.mjs";
import { digest } from "../../compiler/storage/store.mjs";

const git = (root, ...args) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function commit(root) {
  git(root, "add", ".");
  git(
    root,
    "-c",
    "user.name=Coverage Test",
    "-c",
    "user.email=coverage@example.test",
    "commit",
    "-qm",
    "fixture",
  );
  return git(root, "rev-parse", "HEAD");
}
function repository(root) {
  fs.mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "master");
  write(path.join(root, "sample.go"), "package fixture\nvar Value = 1\n");
  write(path.join(root, "old/helper.go"), "package fixture\nvar Helper = 2\n");
  write(path.join(root, "vendor/ignored.go"), "package ignored\n");
  fs.symlinkSync("/outside/untrusted.go", path.join(root, "link.go"));
  const baseline = commit(root);
  fs.rmSync(path.join(root, "old"), { recursive: true });
  write(path.join(root, "sample.go"), "package fixture\nvar Value = 9\n");
  write(path.join(root, "new.go"), "package fixture\nvar New = 3\n");
  const checkout = commit(root);
  return { root, baseline, checkout };
}
function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-git-view-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("Git source view enumerates and reads the baseline, ignores HEAD and never follows tree symlinks", (t) => {
  const root = temporary(t),
    repo = repository(path.join(root, "repo"));
  const view = createCoverageSourceView(repo.root, {
    revisions: [{ commit: repo.baseline }],
  });
  assert.equal(view.readFile(path.join(repo.root, "sample.go")), "package fixture\nvar Value = 1\n");
  assert.equal(view.hasDirectory(path.join(repo.root, "old")), true);
  assert.equal(view.hasFile(path.join(repo.root, "new.go")), false);
  assert.equal(view.hasFile(path.join(repo.root, "link.go")), false);
  assert.equal(view.hasFile(path.join(repo.root, "../outside.go")), false);
  assert.deepEqual(
    view.listFiles(repo.root, ["vendor"]).map((p) => path.relative(repo.root, p)),
    ["old/helper.go", "sample.go"],
  );
  assert.deepEqual(view.listFiles(path.join(repo.root, "sample.go")), [path.join(repo.root, "sample.go")]);
  write(path.join(repo.root, "sample.go"), "dirty working tree\n");
  assert.equal(view.readFile(path.join(repo.root, "sample.go")), "package fixture\nvar Value = 1\n");
  assert.equal(git(repo.root, "rev-parse", "HEAD"), repo.checkout);
});

test("managed repository symlinks use history, while only explicit dependency mounts can expose nested trees", (t) => {
  const root = temporary(t),
    repo = repository(path.join(root, "cache/core")),
    dependency = repository(path.join(root, "cache/dependency"));
  const projects = path.join(root, "PROJECTS");
  fs.mkdirSync(projects);
  fs.symlinkSync(repo.root, path.join(projects, "core"));
  const data = {
    repositories: [{ id: "core", path: "core", commit: repo.baseline }],
    projectSources: [{ path: "core" }, { path: "unused" }],
    _sourceMounts: [
      {
        mount: path.join(projects, "core"),
        target: repo.root,
        revision: repo.checkout,
      },
      {
        mount: path.join(projects, "core/dep"),
        target: dependency.root,
        revision: dependency.baseline,
      },
    ],
  };
  const view = createCoverageSourceView(projects, data);
  assert.equal(view.readFile(path.join(projects, "core/sample.go")), "package fixture\nvar Value = 1\n");
  assert.equal(
    view.readFile(path.join(projects, "core/dep/old/helper.go")),
    "package fixture\nvar Helper = 2\n",
  );
  assert.ok(!view.listFiles(projects).some((p) => p.includes("/dep/")));
  assert.ok(view.listFiles(path.join(projects, "core/dep")).some((p) => p.endsWith("helper.go")));
  assert.equal(view.hasFile(path.join(projects, "unregistered/sample.go")), false);
});

test("declared missing commits fail closed; unversioned fixtures preserve filesystem mode", (t) => {
  const root = temporary(t),
    repo = repository(path.join(root, "repo"));
  assert.equal(createCoverageSourceView(repo.root, {}), null);
  const view = createCoverageSourceView(repo.root, {
    revisions: [{ commit: "f".repeat(40) }],
  });
  assert.throws(() => view.readFile(path.join(repo.root, "sample.go")), /无法读取声明源码/u);
  assert.throws(
    () =>
      createCoverageSourceView(repo.root, {
        revisions: [{ commit: repo.baseline }, { commit: repo.checkout }],
      }),
    /唯一声明提交/u,
  );
});

test("gitlinks read the parent's historical dependency commit, not the mount checkout", (t) => {
  const root = temporary(t),
    repo = repository(path.join(root, "core")),
    dependency = repository(path.join(root, "dependency"));
  git(repo.root, "update-index", "--add", "--cacheinfo", `160000,${dependency.baseline},dep`);
  git(repo.root, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "gitlink");
  const revision = git(repo.root, "rev-parse", "HEAD");
  const view = createCoverageSourceView(repo.root, {
    revisions: [{ commit: revision }],
    _sourceMounts: [
      { mount: path.join(repo.root, "dep"), target: dependency.root, revision: dependency.checkout },
    ],
  });
  const file = path.join(repo.root, "dep/sample.go");
  assert.equal(view.readFile(file), "package fixture\nvar Value = 1\n");
  assert.equal(view.describe(file).revision, dependency.baseline);
  assert.ok(view.matchesBinding(file, fs.realpathSync(repo.root), revision, "dep/sample.go"));
  assert.ok(!view.matchesBinding(file, fs.realpathSync(repo.root), repo.baseline, "dep/sample.go"));
  assert.equal(git(dependency.root, "rev-parse", "HEAD"), dependency.checkout);
});

function collectionFixture(t) {
  const root = temporary(t),
    repo = repository(path.join(root, "cache/core"));
  fs.mkdirSync(path.join(root, "PROJECTS"));
  fs.symlinkSync(repo.root, path.join(root, "PROJECTS/core"));
  const collection = path.join(root, "docs/demo");
  write(path.join(root, "project.yaml"), "site:\n  srcRoot: src\n");
  write(
    path.join(root, "config/resources/sources/core.yaml"),
    JSON.stringify({
      path: "core",
      url: "https://example.test/core.git",
      branch: "master",
      checkout: repo.checkout,
      commits: [repo.baseline, repo.checkout],
    }),
  );
  write(
    path.join(collection, "collection.yaml"),
    JSON.stringify({
      version: 1,
      description: "Git baseline fixture",
      mode: "local",
      symbols: "off",
      sources: [{ id: "core", revision: repo.baseline }],
    }),
  );

  write(
    path.join(collection, "coverage/core.yaml"),
    JSON.stringify({
      description: "core",
      documents: [
        {
          match: ["chapter.md"],
          evaluate: true,
          sections: ["5"],
          reason: "test",
        },
      ],
      include: ["sample.go", "old/"],
      exclude: [],
    }),
  );
  const excerpt = (source, text) =>
    [
      "```context",
      "source: " + source,
      "lines: L1-L2",
      "context:",
      "> test",
      "```",
      "```go",
      text.trimEnd(),
      "```",
    ].join("\n");
  write(
    path.join(collection, "chapter.md"),
    [
      "# Test",
      "```section 1",
      "number: 5",
      "symbol: fixture",
      "topic: test",
      "summary: test",
      "```",
      excerpt("sample.go", "package fixture\nvar Value = 1\n"),
      excerpt("old/helper.go", "package fixture\nvar Helper = 2\n"),
    ].join("\n\n"),
  );
  return { root, repo, collection, docsRoot: path.join(root, "docs") };
}

test("coverage and fingerprint share the declared tree despite checkout and dirty-file drift", (t) => {
  const fixture = collectionFixture(t),
    options = { docsRoot: fixture.docsRoot };
  const report = evaluateCoverage(options);
  assert.equal(report.summary.coverage, 100);
  assert.equal(report.summary.expectedFiles, 2);
  assert.equal(report.issues.length, 0);
  const fingerprint = computeEvalFingerprint(options);
  write(path.join(fixture.repo.root, "sample.go"), "dirty\n");
  write(path.join(fixture.repo.root, "old/helper.go"), "fake recreated file\n");
  assert.equal(computeEvalFingerprint(options), fingerprint);
  assert.equal(evaluateCoverage(options).summary.coverage, 100);
  {
    const configFile = path.join(fixture.collection, "collection.yaml");
    const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
    config.sources = [{ id: "core", revision: fixture.repo.checkout }];
    write(configFile, JSON.stringify(config));
  }
  assert.throws(() => evaluateCoverage(options), /未匹配任何文件/u);
  assert.throws(() => computeEvalFingerprint(options), /未匹配任何文件/u);
  const coveragePath = path.join(fixture.collection, "coverage/core.yaml");
  const coverage = JSON.parse(fs.readFileSync(coveragePath, "utf8"));
  coverage.include = ["sample.go"];
  write(coveragePath, JSON.stringify(coverage));
  const newFingerprint = computeEvalFingerprint(options);
  {
    const configFile = path.join(fixture.collection, "collection.yaml");
    const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
    config.sources = [{ id: "core", revision: fixture.repo.baseline }];
    write(configFile, JSON.stringify(config));
  }
  assert.notEqual(computeEvalFingerprint(options), newFingerprint);
});

test("multi-repository coverage resolves module-relative and repository-relative excerpts at each declared commit", (t) => {
  const fixture = collectionFixture(t),
    other = repository(path.join(fixture.root, "cache/other"));
  fs.symlinkSync(other.root, path.join(fixture.root, "PROJECTS/other"));
  write(
    path.join(fixture.root, "config/resources/sources/other.yaml"),
    JSON.stringify({
      path: "other",
      url: "https://example.test/other.git",
      branch: "master",
      checkout: other.checkout,
      commits: [other.baseline, other.checkout],
    }),
  );
  write(
    path.join(fixture.collection, "collection.yaml"),
    JSON.stringify({
      version: 1,
      description: "multiple repositories",
      mode: "local",
      symbols: "off",
      sources: [
        { id: "core", revision: fixture.repo.baseline },
        { id: "other", revision: other.baseline },
      ],
    }),
  );

  write(
    path.join(fixture.collection, "coverage/core.yaml"),
    JSON.stringify({
      description: "both",
      documents: [
        {
          match: ["chapter.md"],
          evaluate: true,
          sections: ["5"],
          sourceBase: "core",
          reason: "test",
        },
      ],
      include: ["core/sample.go", "other/sample.go"],
      exclude: [],
    }),
  );
  const chapter = path.join(fixture.collection, "chapter.md");
  write(
    chapter,
    fs
      .readFileSync(chapter, "utf8")
      .replace("source: old/helper.go", "source: other/sample.go")
      .replace("var Helper = 2", "var Value = 1"),
  );
  const report = evaluateCoverage({ docsRoot: fixture.docsRoot });
  assert.equal(report.summary.expectedFiles, 2);
  assert.equal(report.summary.coverage, 100);
  assert.equal(report.issues.length, 0);
  assert.equal(git(fixture.repo.root, "rev-parse", "HEAD"), fixture.repo.checkout);
  assert.equal(git(other.root, "rev-parse", "HEAD"), other.checkout);
});

function excerptFixture(t, source, excerpt, range) {
  const fixture = collectionFixture(t);
  write(path.join(fixture.repo.root, "sample.go"), source);
  const revision = commit(fixture.repo.root);
  fixture.repo.baseline = revision;
  const sourceConfig = path.join(fixture.root, "config/resources/sources/core.yaml");
  const declaration = JSON.parse(fs.readFileSync(sourceConfig, "utf8"));
  declaration.commits.push(revision);
  write(sourceConfig, JSON.stringify(declaration));
  {
    const configFile = path.join(fixture.collection, "collection.yaml");
    const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
    config.sources = [{ id: "core", revision: revision }];
    write(configFile, JSON.stringify(config));
  }
  const coveragePath = path.join(fixture.collection, "coverage/core.yaml");
  const coverage = JSON.parse(fs.readFileSync(coveragePath, "utf8"));
  coverage.include = ["sample.go"];
  write(coveragePath, JSON.stringify(coverage));
  fixture.document = path.join(fixture.collection, "chapter.md");
  fixture.markdown = [
    "```section 1",
    "number: 5",
    "symbol: fixture",
    "topic: test",
    "summary: test",
    "```",
    "```context",
    "source: sample.go",
    ...(range ? ["lines: " + range] : []),
    "symbol: Value",
    "context:",
    "> fixture",
    "```",
    "```go",
    excerpt.trimEnd(),
    "```",
  ].join("\n");
  write(fixture.document, fixture.markdown);
  return fixture;
}

test("unbound file-only Contexts require a unique contiguous source-preserving excerpt", (t) => {
  const source = "package fixture\n// Original comment\nvar Value = 1\n";
  const fixture = excerptFixture(t, source, source.replace("= 1", "= 1 // added explanation"));
  const report = evaluateCoverage({ docsRoot: fixture.docsRoot });
  assert.equal(report.summary.coverage, 100);
  assert.equal(report.issues.length, 0);
  assert.equal(report.targets[0].files[0].excerpts[0].lines, "L1-L3");
});

test("unbound file-only Contexts reject duplicate, absent and non-contiguous snippets", (t) => {
  for (const [source, shown, expected] of [
    ["var Value = 1\nvar Other = 2\nvar Value = 1\n", "var Value = 1\n", /多个匹配/u],
    ["var Value = 1\n", "var Value = 8\n", /连续原样/u],
    ["var Value = 1\nvar Other = 2\nvar Final = 3\n", "var Value = 1\nvar Final = 3\n", /连续原样/u],
  ]) {
    const fixture = excerptFixture(t, source, shown);
    const report = evaluateCoverage({ docsRoot: fixture.docsRoot });
    assert.equal(report.summary.covered, 0);
    assert.equal(report.issues[0].reason, "invalid-range");
    assert.match(report.issues[0].detail, expected);
  }
});

test("coverage consumes projected compilation identities and authenticates exact legacy evidence", async (t) => {
  const { sourceCompilationDigest } =
    await import("../../compiler/source/bindings/source-compilation-identity.mjs");
  for (const legacy of [false, true]) {
    const source = "package fixture\nvar Value = 1\n";
    const fixture = excerptFixture(t, source, source, "L1-L2");
    const configuration = {
      providers: [{ backend: "go", adapterSha256: "old", environment: { GOOS: "linux" } }],
    };
    const identity = {
      project: "core-test",
      revision: fixture.repo.baseline,
      file: "sample.go",
      variant: null,
      configurationDigest: legacy
        ? digest(JSON.stringify(configuration))
        : sourceCompilationDigest(configuration),
    };
    const imported = importSourceMetadata(fixture.markdown);
    const verified = await verifySourceMetadata(
      imported.markdown,
      imported.metadata,
      async () => ({ identity, text: source }),
      { establish: true },
    );
    const surfaced = externalizeSourceBindings(imported.markdown, verified.metadata);
    write(fixture.document, surfaced.markdown);
    write(sourceMetadataPath(fixture.document), stringifySourceMetadata(surfaced.metadata));
    const save = () =>
      write(
        path.join(fixture.root, "symbols.lock.json"),
        JSON.stringify({
          projects: {
            "core-test": { root: "PROJECTS/core", revision: fixture.repo.baseline, configuration },
          },
          collections: { demo: { documents: { "chapter.md": { project: "core-test" } } } },
        }),
      );
    save();
    assert.equal(evaluateCoverage({ docsRoot: fixture.docsRoot }).issues.length, 0);
    configuration.providers[0].adapterSha256 = "new";
    save();
    if (legacy)
      assert.throws(
        () => evaluateCoverage({ docsRoot: fixture.docsRoot }),
        /stale coverage source evidence/u,
      );
    else
      assert.equal(
        evaluateCoverage({ docsRoot: fixture.docsRoot }).issues.length,
        0,
        "projected proofs survive a collector change",
      );
    configuration.providers[0].environment.GOOS = "windows";
    save();
    assert.throws(
      () => evaluateCoverage({ docsRoot: fixture.docsRoot }),
      /stale coverage source evidence/u,
      "real platform changes require review",
    );
  }
});

test("durable ranges resolve repeated snippets, are verified against Git, and participate in fingerprints", async (t) => {
  const source = "package fixture\nvar Value = 1\nvar Other = 2\nvar Value = 1\n";
  const fixture = excerptFixture(t, source, "var Value = 1\n", "L4-L4");
  const identity = {
    project: "core-test",
    revision: fixture.repo.baseline,
    configurationDigest: digest(JSON.stringify({})),
    file: "sample.go",
    variant: null,
  };
  const imported = importSourceMetadata(fixture.markdown);
  const established = await verifySourceMetadata(
    imported.markdown,
    imported.metadata,
    async () => ({ identity, text: source }),
    { establish: true },
  );
  const surfaced = externalizeSourceBindings(imported.markdown, established.metadata);
  write(fixture.document, surfaced.markdown);
  write(sourceMetadataPath(fixture.document), stringifySourceMetadata(surfaced.metadata));
  write(
    path.join(fixture.root, "symbols.lock.json"),
    JSON.stringify({
      projects: {
        "core-test": { root: "PROJECTS/core", revision: fixture.repo.baseline, configuration: {} },
      },
      collections: { demo: { documents: { "chapter.md": { project: "core-test" } } } },
    }),
  );
  const options = { docsRoot: fixture.docsRoot };
  const report = evaluateCoverage(options);
  assert.equal(report.issues.length, 0);
  assert.equal(report.targets[0].files[0].excerpts[0].lines, "L4-L4");
  assert.equal(
    report.targets[0].files[0].excerpts[0].line,
    surfaced.markdown.split("\n").findIndex((line) => line === "```context") + 1,
  );
  const fingerprint = computeEvalFingerprint(options);
  const target = Object.values(surfaced.metadata.references)[0].targets[0];
  target.lines = "L2-L2";
  write(sourceMetadataPath(fixture.document), stringifySourceMetadata(surfaced.metadata));
  assert.notEqual(computeEvalFingerprint(options), fingerprint);
  assert.throws(() => evaluateCoverage(options), /stale coverage source evidence/u);
});

test("code-only navigation bindings count verbatim adjacent source comments but never invent them", async (t) => {
  const source = "// Original leading comment\nvar Value = 1\n// Original trailing comment\n";
  const fixture = excerptFixture(t, source, source, "L2-L2");
  const identity = {
    project: "core-test",
    revision: fixture.repo.baseline,
    configurationDigest: digest(JSON.stringify({})),
    file: "sample.go",
    variant: null,
  };
  const imported = importSourceMetadata(fixture.markdown);
  const established = await verifySourceMetadata(
    imported.markdown,
    imported.metadata,
    async () => ({ identity, text: source }),
    { establish: true },
  );
  const surfaced = externalizeSourceBindings(imported.markdown, established.metadata);
  write(fixture.document, surfaced.markdown);
  write(sourceMetadataPath(fixture.document), stringifySourceMetadata(surfaced.metadata));
  write(
    path.join(fixture.root, "symbols.lock.json"),
    JSON.stringify({
      projects: {
        "core-test": { root: "PROJECTS/core", revision: fixture.repo.baseline, configuration: {} },
      },
      collections: { demo: { documents: { "chapter.md": { project: "core-test" } } } },
    }),
  );
  const options = { docsRoot: fixture.docsRoot };
  const report = evaluateCoverage(options);
  assert.equal(report.summary.coverage, 100);
  assert.equal(report.issues.length, 0);
  assert.equal(report.targets[0].files[0].excerpts[0].lines, "L1-L3");
  assert.equal(Object.values(surfaced.metadata.references)[0].targets[0].lines, "L2-L2");
  write(fixture.document, surfaced.markdown.replace("// Original leading comment", "// Other explanation"));
  const changed = evaluateCoverage(options);
  assert.ok(changed.summary.coverage < 100);
  assert.ok(changed.targets[0].files[0].missing.some((row) => row.line === 1));
  write(
    fixture.document,
    surfaced.markdown
      .replace("// Original leading comment\n", "")
      .replace("// Original trailing comment\n", ""),
  );
  const absent = evaluateCoverage(options);
  assert.ok(absent.summary.coverage < 100);
  assert.ok(absent.targets[0].files[0].missing.some((row) => row.line === 1));
  assert.ok(absent.targets[0].files[0].missing.some((row) => row.line === 3));
});
