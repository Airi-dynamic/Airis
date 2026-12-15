import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  comparableLines,
  computeEvalFingerprint,
  coverageExitCode,
  evaluateCoverage,
  matchLines,
  parseRanges,
  physicalLines,
  renderSummary,
  selectDirectories,
  validateDeclaration,
} from "../../scripts/eval-coverage.mjs";
import { coverageSettings } from "../../scripts/authoring/coverage/coverage-config.mjs";
import { missingGroups, renderCoverageReport } from "../../scripts/authoring/coverage/coverage-report.mjs";
import { parseContextHeader } from "../../plugins/sections/context.mjs";
import { analyzeStructuredDocument } from "../../plugins/sections/structured-document-model.mjs";
import { sourceMarkdownAst } from "../../compiler/authoring/maintenance/source-markdown-ast.mjs";

test("coverage and renderer share current navigation header grammar", () => {
  const header = parseContextHeader(
    "source: sample.cpp\nprimary_symbol: entry\nsecondary_symbol: request\nsecondary_symbol: response\ncontext:\ntext",
  );
  assert.equal(header.symbols.primarySymbol, "entry");
  assert.deepEqual(header.symbols.secondarySymbols, ["request", "response"]);
  assert.throws(() => parseContextHeader("source: a\nsource: b\ncontext:\ntext"), /重复/);
  const sample = fixture();
  try {
    const file = path.join(sample.collection, "chapter.md");
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf8")
        .replace(
          "context:\n",
          "primary_symbol: entry\nsecondary_symbol: request\nsecondary_symbol: response\ncontext:\n",
        ),
    );
    const report = evaluateCoverage({ docsRoot: sample.docsRoot, directories: ["guide"] });
    assert.equal(coverageExitCode(report, true), 0);
  } finally {
    fs.rmSync(sample.root, { recursive: true, force: true });
  }
});

function section(number) {
  return [
    "```section 1",
    `number: ${number}`,
    `symbol: fixture_${number}`,
    `topic: 第 ${number} 节`,
    "summary: 覆盖审计测试",
    "```",
  ];
}

function excerpt({ source = "sample.cpp", lines = "L1-L2", code, language = "cpp" }) {
  return [
    "```context",
    `source: ${source}`,
    `lines: ${lines}`,
    "context:",
    "> 摘抄上下文。",
    "```",
    `\`\`\`${language}`,
    code,
    "```",
  ];
}

test("structured headings include numeric ranges produced by source maintenance", () => {
  const markdown = [
    ...section("1"),
    "",
    ...excerpt({ lines: "4-5", code: "int one;\nint two;" }),
    "",
    ...excerpt({ lines: "L6-L7", code: "int three;\nint four;" }),
  ].join("\n");
  const document = analyzeStructuredDocument(sourceMarkdownAst(markdown), { value: markdown });
  assert.deepEqual(document.sections[0].section.lines, ["L4-L7"]);
});

function writeFixtureConfig(sample, config) {
  const target = config.targets[0];
  const documents = config.documents.map(({ coverageSections, ...rule }) => ({
    ...rule,
    ...(coverageSections ? { sections: coverageSections } : {}),
  }));
  fs.mkdirSync(path.join(sample.collection, "coverage"), { recursive: true });
  fs.writeFileSync(
    sample.configFile,
    JSON.stringify(
      {
        description: target.description,
        ...(target.pending === undefined ? {} : { pending: target.pending }),
        documents,
        include: target.include,
        ...(target.exclude?.length ? { exclude: target.exclude } : {}),
      },
      null,
      2,
    ),
  );
}

function fixture({
  sourceFiles = { "sample.cpp": "int a;\nint b;\n" },
  markdown,
  coverageSections = ["1"],
  include = ["sample.cpp"],
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-core-"));
  const docsRoot = path.join(root, "docs");
  const collection = path.join(docsRoot, "guide");
  const sourceRoot = path.join(root, "PROJECTS/code");
  fs.mkdirSync(collection, { recursive: true });
  fs.mkdirSync(sourceRoot, { recursive: true });
  fs.mkdirSync(path.join(root, "config/resources/sources"), { recursive: true });
  fs.writeFileSync(path.join(root, "project.yaml"), "site:\n  srcRoot: src\n");
  fs.writeFileSync(
    path.join(root, "config/resources/sources/fixture.yaml"),
    JSON.stringify({
      kind: "local",
      path: "PROJECTS/code",
      include: ["**/*"],
    }),
  );
  fs.writeFileSync(
    path.join(collection, "collection.yaml"),
    JSON.stringify({
      version: 1,
      description: "fixture",
      mode: "local",
      symbols: "off",
      sources: ["fixture"],
    }),
  );
  for (const [name, text] of Object.entries(sourceFiles)) {
    fs.mkdirSync(path.dirname(path.join(sourceRoot, name)), { recursive: true });
    fs.writeFileSync(path.join(sourceRoot, name), text);
  }
  const body =
    markdown ?? ["# Chapter", "", ...section("1"), "", ...excerpt({ code: "int a;\nint b;" }), ""].join("\n");
  fs.writeFileSync(path.join(collection, "chapter.md"), body);
  const config = {
    version: 1,
    description: "fixture",
    sourceRoot: "../../PROJECTS/code",
    documents: [{ match: ["*.md"], evaluate: true, reason: "参与覆盖", coverageSections }],
    targets: [{ id: "core", description: "核心文件", documents: ["chapter.md"], include, exclude: [] }],
  };
  const sample = {
    root,
    docsRoot,
    collection,
    sourceRoot,
    config,
    configFile: path.join(collection, "coverage/core.yaml"),
  };
  writeFixtureConfig(sample, config);
  return sample;
}

test("physical rows and directional comment matching preserve source semantics", () => {
  assert.deepEqual(physicalLines("a\n\nb\n"), ["a", "", "b"]);
  const comparison = coverageSettings().comparison;
  const source = comparableLines("int a;\nint b; // source\n// source note\n", "cpp", comparison);
  const expanded = comparableLines(
    "int a; // 解释\nint b; // source；解释\n// source note；解释\n// 额外解释\n",
    "cpp",
    comparison,
  );
  assert.deepEqual(matchLines(source, expanded, comparison), [
    [0, 0],
    [1, 1],
    [2, 2],
  ]);

  const damaged = comparableLines("int a;\nint b; // replaced\n// replaced note\n", "cpp", comparison);
  assert.deepEqual(matchLines(source, damaged, comparison), [[0, 0]]);
  assert.deepEqual(parseRanges("L1-L2,L4", 4), { rows: [1, 2, 4], invalid: [] });
});

test("raw string content is exact but comments after its terminator may explain it", () => {
  const comparison = coverageSettings().comparison;
  const goSource = comparableLines("const q = `first // literal\n  last`\n", "go", comparison);
  const goExcerpt = comparableLines("const q = `first // literal\n  last` // 解释\n", "go", comparison);
  assert.deepEqual(matchLines(goSource, goExcerpt, comparison), [
    [0, 0],
    [1, 1],
  ]);
  const changedGo = comparableLines("const q = `changed // literal\n  last` // 解释\n", "go", comparison);
  assert.deepEqual(matchLines(goSource, changedGo, comparison), [[1, 1]]);
  const shiftedGo = comparableLines("const q = `first // literal\nlast` // 解释\n", "go", comparison);
  assert.deepEqual(matchLines(goSource, shiftedGo, comparison), [[0, 0]]);

  const cppSource = comparableLines('auto q = R"tag(first // literal\nlast)tag";\n', "cpp", comparison);
  const cppExcerpt = comparableLines(
    'auto q = R"tag(first // literal\nlast)tag"; // 解释\n',
    "cpp",
    comparison,
  );
  assert.deepEqual(matchLines(cppSource, cppExcerpt, comparison), [
    [0, 0],
    [1, 1],
  ]);
});

test("Python and shell excerpts may append native # explanations without changing source", () => {
  const comparison = coverageSettings().comparison;
  const pythonSource = comparableLines(
    'value = "# literal"\ntext = """# literal"""\ncount = 1  # source\n# source note\n',
    "py",
    comparison,
  );
  const pythonExcerpt = comparableLines(
    'value = "# literal"  # 字符串中的井号不是注释\ntext = """# literal"""  # 三引号字符串中的井号保持原义\ncount = 1  # source；保留原注释后追加说明\n# source note；保留独立源码注释\n',
    "python",
    comparison,
  );
  assert.deepEqual(matchLines(pythonSource, pythonExcerpt, comparison), [
    [0, 0],
    [1, 1],
    [2, 2],
    [3, 3],
  ]);

  const shellSource = comparableLines(
    '#!/bin/bash\necho "$# ${name#prefix} https://example.test/#fragment"\nurl=https://example.test/#fragment\nvalue=1 # source\n',
    "sh",
    comparison,
  );
  const shellExcerpt = comparableLines(
    '#!/bin/bash；入口解释\necho "$# ${name#prefix} https://example.test/#fragment" # 引号内井号保持原义\nurl=https://example.test/#fragment # URL 片段不被误判为注释\nvalue=1 # source；保留原注释后追加说明\n',
    "bash",
    comparison,
  );
  assert.deepEqual(matchLines(shellSource, shellExcerpt, comparison), [
    [0, 0],
    [1, 1],
    [2, 2],
    [3, 3],
  ]);

  const damagedPython = comparableLines("count = 2 # 解释\n", "python", comparison);
  assert.deepEqual(matchLines(pythonSource.slice(2, 3), damagedPython, comparison), []);
});

test("coverage declarations require explicit fine sections", () => {
  assert.throws(
    () =>
      validateDeclaration({
        version: 1,
        sourceRoot: ".",
        documents: [{ match: ["*.md"], evaluate: true, reason: "参与覆盖" }],
        targets: [],
      }),
    /coverageSections/u,
  );
  assert.throws(
    () =>
      validateDeclaration({
        version: 1,
        documents: [],
        targets: [{ id: "x", description: "x", documents: ["*.md"], include: ["../x"] }],
      }),
    /sourceRoot|glob/u,
  );
});

test("pending declarations are boolean and only evaluated documents may be pending", () => {
  const base = {
    version: 1,
    sourceRoot: ".",
    documents: [
      { match: ["planned.md"], evaluate: true, pending: true, reason: "待写", coverageSections: ["5"] },
    ],
    targets: [
      {
        id: "planned",
        description: "待写目标",
        documents: ["planned.md"],
        include: ["sample.cpp"],
        pending: true,
      },
    ],
  };
  assert.doesNotThrow(() => validateDeclaration(base));
  assert.throws(
    () =>
      validateDeclaration({
        ...base,
        documents: [{ match: ["planned.md"], evaluate: false, pending: true, reason: "待写" }],
      }),
    /pending 只适用于参与评估/u,
  );
  assert.throws(
    () => validateDeclaration({ ...base, documents: [{ ...base.documents[0], pending: "yes" }] }),
    /documents\.pending 必须是 boolean/u,
  );
  assert.throws(
    () => validateDeclaration({ ...base, targets: [{ ...base.targets[0], pending: "yes" }] }),
    /target planned\.pending 必须是 boolean/u,
  );
});

test("顶层外来键由各自的消费者校验，覆盖率不据以报错", () => {
  const base = { version: 1, sourceRoot: ".", documents: [], targets: [] };
  assert.doesNotThrow(() => validateDeclaration({ ...base, search: { includeInSite: false } }));
  assert.throws(() => validateDeclaration([]), /必须是对象/u);
  assert.throws(() => validateDeclaration(null), /必须是对象/u);
});

test("覆盖率配置接受多仓库版本声明并拒绝失效引用", () => {
  const base = {
    version: 1,
    sourceRoot: ".",
    repositories: [{ id: "catalog", path: "catalog", commit: "a".repeat(40) }],
    revisions: [{ entry: "chapter.md", repositories: ["catalog"] }],
    documents: [],
    targets: [],
  };
  assert.doesNotThrow(() => validateDeclaration(base));
  assert.throws(
    () =>
      validateDeclaration({
        ...base,
        revisions: [{ entry: "chapter.md", repositories: ["missing"] }],
      }),
    /未声明仓库/u,
  );
});

test("unmatched ordinary declarations remain configuration errors", () => {
  const { root, docsRoot, collection } = fixture();
  try {
    fs.rmSync(path.join(collection, "chapter.md"));
    assert.throws(() => evaluateCoverage({ docsRoot, directories: ["guide"] }), /documents 规则未匹配文档/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pending documents and targets are reported until the Markdown appears", () => {
  const sample = fixture();
  try {
    const markdown = fs.readFileSync(path.join(sample.collection, "chapter.md"), "utf8");
    fs.rmSync(path.join(sample.collection, "chapter.md"));
    const config = sample.config;
    config.documents[0] = { ...config.documents[0], match: ["planned.md"], pending: true };
    config.targets[0] = { ...config.targets[0], documents: ["planned.md"], pending: true };
    writeFixtureConfig(sample, config);

    const pending = evaluateCoverage({ docsRoot: sample.docsRoot, directories: ["guide"] });
    assert.equal(pending.summary.pendingDocuments, 1);
    assert.equal(pending.summary.pendingTargets, 1);
    assert.equal(pending.pendingTargets[0].expectedFiles, 1);
    assert.deepEqual(pending.pendingDocuments[0].patterns, ["planned.md"]);
    assert.equal(coverageExitCode(pending, false), 0);
    assert.equal(coverageExitCode(pending, true), 1);
    assert.match(renderSummary(pending), /待写目标: core/u);
    assert.match(renderCoverageReport(pending), /### 待写目标/u);

    fs.writeFileSync(path.join(sample.collection, "planned.md"), markdown);
    const active = evaluateCoverage({ docsRoot: sample.docsRoot, directories: ["guide"] });
    assert.equal(active.summary.pendingDocuments, 0);
    assert.equal(active.summary.pendingTargets, 0);
    assert.equal(active.targets[0].complete, true);
    assert.equal(coverageExitCode(active, true), 0);
  } finally {
    fs.rmSync(sample.root, { recursive: true, force: true });
  }
});

test("pending targets still validate their source includes", () => {
  const sample = fixture();
  try {
    fs.rmSync(path.join(sample.collection, "chapter.md"));
    const config = sample.config;
    config.documents[0] = { ...config.documents[0], match: ["planned.md"], pending: true };
    config.targets[0] = {
      ...config.targets[0],
      documents: ["planned.md"],
      include: ["missing.cpp"],
      pending: true,
    };
    writeFixtureConfig(sample, config);
    assert.throws(
      () => evaluateCoverage({ docsRoot: sample.docsRoot, directories: ["guide"] }),
      /源码 include 未匹配/u,
    );
  } finally {
    fs.rmSync(sample.root, { recursive: true, force: true });
  }
});

test("directory include expands nested files and tracks new source files", () => {
  const sample = fixture({
    sourceFiles: {
      "core/main.cpp": "int main() {}\n",
      "core/sub/helper.h": "int helper();\n",
    },
    include: ["core/"],
  });
  try {
    fs.rmSync(path.join(sample.collection, "chapter.md"));
    const config = sample.config;
    config.documents[0] = { ...config.documents[0], match: ["planned.md"], pending: true };
    config.targets[0] = { ...config.targets[0], documents: ["planned.md"], pending: true };
    writeFixtureConfig(sample, config);
    assert.equal(
      evaluateCoverage({ docsRoot: sample.docsRoot, directories: ["guide"] }).pendingTargets[0].expectedFiles,
      2,
    );

    const before = computeEvalFingerprint({ docsRoot: sample.docsRoot, directories: ["guide"] });
    fs.writeFileSync(path.join(sample.sourceRoot, "core/sub/new.cpp"), "int added;\n");
    assert.equal(
      evaluateCoverage({ docsRoot: sample.docsRoot, directories: ["guide"] }).pendingTargets[0].expectedFiles,
      3,
    );
    assert.notEqual(computeEvalFingerprint({ docsRoot: sample.docsRoot, directories: ["guide"] }), before);

    config.targets[0].include = ["missing/"];
    writeFixtureConfig(sample, config);
    assert.throws(
      () => evaluateCoverage({ docsRoot: sample.docsRoot, directories: ["guide"] }),
      /源码 include 未匹配/u,
    );
    config.targets[0].include = ["core/../"];
    assert.throws(() => validateDeclaration(config), /非法相对 glob/u);
    config.targets[0].include = ["core*/"];
    assert.throws(() => validateDeclaration(config), /目录 include 不接受 glob/u);
  } finally {
    fs.rmSync(sample.root, { recursive: true, force: true });
  }
});

test("评估范围接受集合路径，拒绝绝对路径与点号段", () => {
  const { root, docsRoot } = fixture();
  try {
    assert.deepEqual(selectDirectories(docsRoot, ["guide"]), [path.join(docsRoot, "guide")]);
    assert.throws(() => selectDirectories(docsRoot, [path.join(docsRoot, "guide")]), /集合路径/u);
    assert.throws(() => selectDirectories(docsRoot, ["guide/../etc"]), /集合路径/u);
    assert.throws(() => selectDirectories(docsRoot, ["guide/nested"]), /文档集合不存在/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a configured fine section produces terminal and Markdown reports", () => {
  const { root, docsRoot } = fixture();
  try {
    const report = evaluateCoverage({ docsRoot, directories: ["guide"] });
    assert.equal(report.summary.coverage, 100);
    assert.equal(report.summary.fineExcerpts, 1);
    assert.equal(report.summary.coarseExcerpts, 0);
    assert.equal(report.targets[0].complete, true);
    assert.equal(coverageExitCode(report, true), 0);
    assert.match(renderSummary(report, { columns: 120 }), /有精读摘抄/u);
    const markdown = renderCoverageReport(report);
    assert.match(markdown, /核心文件/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("外部项引用只登记不计分，未声明前缀的路径仍是硬问题", () => {
  const external = coverageSettings().externalSourcePrefixes[0];
  const markdown = [
    "# Chapter",
    "",
    ...section("1"),
    "",
    ...excerpt({ code: "int a;\nint b;" }),
    "",
    ...section("2"),
    "",
    ...excerpt({ source: `${external}gflags/gflags.h`, lines: "L1-L2", code: "int x;\nint y;" }),
    "",
  ].join("\n");
  const { root, docsRoot } = fixture({ markdown });
  try {
    const report = evaluateCoverage({ docsRoot, directories: ["guide"] });
    assert.equal(report.summary.coverage, 100);
    assert.equal(report.summary.issues, 0);
    assert.equal(report.summary.externalSources, 1);
    assert.deepEqual(
      report.externalSources.map((entry) => entry.source),
      [`${external}gflags/gflags.h`],
    );
    assert.equal(coverageExitCode(report, true), 0);
    assert.match(renderSummary(report, { columns: 120 }), /个外部项引用/u);
    assert.match(renderCoverageReport(report), /引用的外部项/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("未声明为外部项的缺失路径仍记为 unresolved-source", () => {
  const markdown = [
    "# Chapter",
    "",
    ...section("1"),
    "",
    ...excerpt({ code: "int a;\nint b;" }),
    "",
    ...section("2"),
    "",
    ...excerpt({ source: "vendor/gflags.h", lines: "L1-L2", code: "int x;\nint y;" }),
    "",
  ].join("\n");
  const { root, docsRoot } = fixture({ markdown });
  try {
    const report = evaluateCoverage({ docsRoot, directories: ["guide"] });
    assert.deepEqual(
      report.issues.map((issue) => issue.reason),
      ["unresolved-source"],
    );
    assert.equal(report.summary.externalSources, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("coarse excerpts cannot fill fine coverage", () => {
  const markdown = [
    "# Chapter",
    "",
    ...section("1"),
    "",
    ...excerpt({ code: "int a;\nint b;" }),
    "",
    ...section("2"),
    "",
    ...excerpt({ lines: "L1", code: "int a;" }),
    "",
  ].join("\n");
  const { root, docsRoot } = fixture({ markdown, coverageSections: ["2"] });
  try {
    const report = evaluateCoverage({ docsRoot, directories: ["guide"] });
    assert.equal(report.summary.coverage, 50);
    assert.equal(report.summary.fineExcerpts, 1);
    assert.equal(report.summary.coarseExcerpts, 1);
    assert.deepEqual(
      report.targets[0].files[0].missing.map((row) => row.line),
      [2],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("coarse omission is allowed while fine omission is a strict defect", () => {
  const markdown = [
    "# Chapter",
    "",
    ...section("1"),
    "",
    ...excerpt({ code: "int a;\n..." }),
    "",
    ...section("2"),
    "",
    ...excerpt({ code: "int a;\n..." }),
    "",
  ].join("\n");
  const { root, docsRoot } = fixture({ markdown, coverageSections: ["2"] });
  try {
    const report = evaluateCoverage({ docsRoot, directories: ["guide"] });
    assert.equal(report.summary.coverage, 50);
    assert.equal(
      report.issues.some((issue) => issue.reason === "fine-omission-marker"),
      true,
    );
    assert.equal(report.issues.filter((issue) => issue.reason === "fine-omission-marker").length, 1);
    assert.equal(coverageExitCode(report, true), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fine blocks allow explanatory comments but preserve every source comment", () => {
  const source = "int a;\nint b; // source\n// source note\n";
  const code = "int a; // 解释\nint b; // source；解释\n// source note；解释\n// 额外解释";
  const markdown = ["# Chapter", "", ...section("1"), "", ...excerpt({ lines: "L1-L3", code }), ""].join(
    "\n",
  );
  const { root, docsRoot } = fixture({ sourceFiles: { "sample.cpp": source }, markdown });
  try {
    const report = evaluateCoverage({ docsRoot, directories: ["guide"] });
    assert.equal(report.summary.coverage, 100);
    assert.equal(report.summary.issues, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const explicitLines of [true, false]) {
  test(`coverage removes only annotation metadata before ${explicitLines ? "explicit" : "inferred"} range comparison`, () => {
    const cases = [
      {
        source: "sample.go",
        language: "go",
        original: "// Original source comment\nvar text = `first\n  second`\n",
        authored:
          "// Original source comment\n// @lines=2 保留同一字符串的两行内容\nvar text = `first\n  second` // 取得字符串值\n",
      },
      {
        source: "sample.sh",
        language: "bash doc-comments",
        original: "# Original source comment\necho 'server {\n  return 204;\n}' >example.conf\n",
        authored:
          "# Original source comment\n// @lines=3 把同一份多行服务器配置写入文件\necho 'server {\n  return 204;\n}' >example.conf // 写入配置文件\n",
      },
    ];
    for (const item of cases) {
      const block = excerpt({
        source: item.source,
        language: item.language,
        lines: `L1-L${physicalLines(item.original).length}`,
        code: item.authored,
      });
      const markdown = [
        "# Chapter",
        "",
        ...section("1"),
        "",
        ...block.filter((row) => explicitLines || !row.startsWith("lines:")),
        "",
      ].join("\n");
      const sample = fixture({
        sourceFiles: { [item.source]: item.original },
        include: [item.source],
        markdown,
      });
      try {
        const report = evaluateCoverage({ docsRoot: sample.docsRoot, directories: ["guide"] });
        assert.equal(report.summary.coverage, 100, JSON.stringify(report.issues));
        assert.equal(report.summary.issues, 0, JSON.stringify(report.issues));
        assert.equal(coverageExitCode(report, true), 0);
      } finally {
        fs.rmSync(sample.root, { recursive: true, force: true });
      }
    }
  });
}

test("annotation metadata comparison never strips marker-like literal contents", () => {
  const original = "var text = `first\n// @lines=2 literal data\nlast`\n";
  for (const changed of [false, true]) {
    const markdown = [
      "# Chapter",
      "",
      ...section("1"),
      "",
      ...excerpt({
        source: "sample.go",
        language: "go",
        lines: "L1-L3",
        code: changed ? original.replace("literal data", "changed bytes") : original,
      }),
      "",
    ].join("\n");
    const sample = fixture({ sourceFiles: { "sample.go": original }, include: ["sample.go"], markdown });
    try {
      const report = evaluateCoverage({ docsRoot: sample.docsRoot, directories: ["guide"] });
      assert.equal(coverageExitCode(report, true), changed ? 1 : 0);
      assert.equal(report.summary.covered, changed ? 2 : 3);
    } finally {
      fs.rmSync(sample.root, { recursive: true, force: true });
    }
  }
});

test("deleted or replaced source comments remain uncovered", () => {
  const source = "int b; // source\n// source note\n";
  const code = "int b;\n// replaced note";
  const markdown = ["# Chapter", "", ...section("1"), "", ...excerpt({ lines: "L1-L2", code }), ""].join(
    "\n",
  );
  const { root, docsRoot } = fixture({ sourceFiles: { "sample.cpp": source }, markdown });
  try {
    const report = evaluateCoverage({ docsRoot, directories: ["guide"] });
    assert.equal(report.summary.covered, 0);
    assert.equal(
      report.issues.some((issue) => issue.reason === "fine-range-incomplete"),
      true,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fine auxiliary references are checked even outside the target", () => {
  const markdown = [
    "# Chapter",
    "",
    ...section("1"),
    "",
    ...excerpt({
      source: "helper.cpp",
      lines: "L1",
      code: "int changed;",
    }),
    "",
  ].join("\n");
  const { root, docsRoot } = fixture({
    sourceFiles: { "sample.cpp": "int a;\n", "helper.cpp": "int helper;\n" },
    markdown,
  });
  try {
    const report = evaluateCoverage({ docsRoot, directories: ["guide"] });
    assert.equal(
      report.issues.some((issue) => issue.reason === "fine-code-mismatch"),
      true,
    );
    assert.deepEqual(report.documents[0].outsideTargets[0], {
      source: "helper.cpp",
      fineExcerpts: 1,
      coarseExcerpts: 0,
      reason: "辅助引用，不属于该文档已声明的责任目标",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("coarse auxiliary references validate displayed code without rejecting omissions", () => {
  const markdown = [
    "# Chapter",
    "",
    ...section("1"),
    "",
    ...excerpt({ source: "helper.cpp", lines: "L1-L2", code: "int changed;\n..." }),
    "",
    ...section("2"),
    "",
    ...excerpt({ lines: "L1", code: "int a;" }),
    "",
  ].join("\n");
  const { root, docsRoot } = fixture({
    sourceFiles: { "sample.cpp": "int a;\n", "helper.cpp": "int helper;\nint detail;\n" },
    markdown,
    coverageSections: ["2"],
  });
  try {
    const report = evaluateCoverage({ docsRoot, directories: ["guide"] });
    assert.equal(
      report.issues.some((issue) => issue.reason === "auxiliary-code-mismatch"),
      true,
    );
    assert.equal(
      report.issues.some((issue) => issue.reason === "fine-omission-marker"),
      false,
    );
    assert.equal(report.summary.coverage, 100);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("coverageSections must name an existing top-level section with a Context", () => {
  const { root, docsRoot } = fixture({ coverageSections: ["9"] });
  try {
    assert.throws(() => evaluateCoverage({ docsRoot, directories: ["guide"] }), /section 9 不存在/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("coverageSections rejects a section without Context blocks", () => {
  const markdown = ["# Chapter", "", ...section("1"), "", "这里没有源码摘抄。", ""].join("\n");
  const { root, docsRoot } = fixture({ markdown });
  try {
    assert.throws(() => evaluateCoverage({ docsRoot, directories: ["guide"] }), /section 1 中没有 Context/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("strict mode fails incomplete coverage", () => {
  const { root, docsRoot } = fixture({ sourceFiles: { "sample.cpp": "int a;\nint b;\nint c;\n" } });
  try {
    const report = evaluateCoverage({ docsRoot, directories: ["guide"] });
    assert.equal(report.summary.coverage < 100, true);
    assert.equal(coverageExitCode(report, true), 1);
    assert.equal(coverageExitCode(report, false), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("missing ranges bridge only configured blank physical lines", () => {
  const rows = [
    { line: 1, reason: "outside-fine-ranges", kind: "code" },
    { line: 3, reason: "outside-fine-ranges", kind: "comment" },
    { line: 5, reason: "fine-range-not-matched", kind: "code" },
  ];
  assert.deepEqual(
    missingGroups(rows, [2], { bridgeBlankLines: true }).map((group) => group.ranges),
    [[{ start: 1, end: 3 }], [{ start: 5, end: 5 }]],
  );
});
