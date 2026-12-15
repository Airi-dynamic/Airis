/** Human-readable presentation of an evaluation snapshot; no coverage decisions here. */
import fs from "node:fs";
import path from "node:path";
import { coverageSettings } from "./coverage-config.mjs";

const METHOD = "nonblank-fine-excerpt-v2";
const MARKER = `<!-- coverage-report: ${METHOD}; markdown-v2 -->`;
const OWN_MARKER = /^<!-- coverage-report: nonblank-(?:ordered|fine)-excerpt-v[12]; markdown-v[12] -->\n/u;
const number = (n) => n.toLocaleString("en-US");
const percent = (n) => (n === null ? "N/A" : `${n.toFixed(2)}%`);
const plain = (s) =>
  String(s ?? "")
    .replace(/[\r\n\t]+/gu, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("|", "&#124;")
    .replace(/[\\`*_[\]{}!]/gu, "\\$&");
const link = (label, file, line) =>
  `[${plain(label)}](<${encodeURI(file).replace(/[<>()[\]]/gu, (c) => encodeURIComponent(c))}${line ? `:${line}` : ""}>)`;
const rangeLabel = ({ start, end }) => (start === end ? `L${start}` : `L${start}–L${end}`);

const REASON_LABELS = {
  "no-fine-excerpt": "没有精读摘抄",
  "outside-fine-ranges": "精读行号未覆盖",
  "fine-range-not-matched": "精读声明内未匹配",
};

const ISSUE_NAMES = {
  "missing-source-fence": "缺少相邻源码围栏",
  "unclosed-fence": "源码围栏未闭合",
  "invalid-context-header": "Context 定位头无效",
  "unresolved-source": "源码无法定位",
  "invalid-range": "行号声明无效",
  "out-of-bounds-range": "行号超出源码范围",
  "fine-range-incomplete": "精读摘抄不完整",
  "fine-omission-marker": "精读摘抄含省略标记",
  "fine-code-mismatch": "精读代码无法对应源码",
  "fine-extra-comment": "精读摘抄含额外注释",
  "auxiliary-code-mismatch": "辅助引用代码无法对应源码",
};

/** Merge missing rows of one reason; configured blank lines may join adjacent ranges. */
export function missingGroups(rows, blankRows = [], { bridgeBlankLines = true } = {}) {
  const blanks = new Set(blankRows);
  return Object.keys(REASON_LABELS).flatMap((reason) => {
    const selected = rows.filter((row) => row.reason === reason).sort((a, b) => a.line - b.line);
    if (!selected.length) return [];
    const ranges = [];
    for (const row of selected) {
      const last = ranges.at(-1);
      const bridgeable =
        last &&
        row.line > last.end &&
        (row.line === last.end + 1 ||
          (bridgeBlankLines &&
            Array.from({ length: row.line - last.end - 1 }, (_, i) => last.end + i + 1).every((line) =>
              blanks.has(line),
            )));
      if (bridgeable) last.end = row.line;
      else ranges.push({ start: row.line, end: row.line });
    }
    return [
      {
        reason,
        label: REASON_LABELS[reason],
        count: selected.length,
        commentCount: selected.filter((row) => row.kind === "comment").length,
        ranges,
      },
    ];
  });
}

function table(out, headings, rows) {
  out.push(`| ${headings.join(" | ")} |`, `| ${headings.map(() => "---").join(" | ")} |`);
  for (const row of rows) out.push(`| ${row.join(" | ")} |`);
  out.push("");
}

function chunks(values, size) {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, i) =>
    values.slice(i * size, (i + 1) * size),
  );
}

function groupedIssues(issues) {
  const groups = new Map();
  for (const issue of issues) {
    const key = [issue.document, issue.line, issue.source ?? "", issue.lines ?? ""].join("\0");
    const group = groups.get(key) ?? { ...issue, findings: [] };
    group.findings.push(issue);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function renderCoverageReport(report) {
  const out = [MARKER, "# 源码摘抄覆盖审计", "", `生成时间：${plain(report.generatedAt)}`, ""];
  const summary = report.summary;
  const settings = report.settings ?? coverageSettings();
  const display = settings.report;
  const docLink = (document, label = document, line) =>
    link(label, path.join(report.docsRoot, document), line);
  const names = new Map(report.documents.map((document) => [document.path, path.basename(document.path)]));
  const shortDoc = (document, line) => docLink(document, names.get(document) ?? document, line);
  const sourceRoots = [
    ...new Set([...report.targets, ...report.pendingTargets].map((target) => target.sourceRoot)),
  ];

  out.push("## 1. 精读覆盖结论", "");
  if (report.selection)
    out.push(
      report.selection.directories.includes(".")
        ? `评估范围：全部文档集合（${link(report.docsRoot, report.docsRoot)}）。`
        : `评估范围：${report.selection.directories.map(plain).join("、")}。`,
      "",
    );
  if (!summary.targets)
    out.push(
      summary.pendingTargets ? "当前没有活动覆盖目标；待写目标在下表单列。" : "配置中没有覆盖目标。",
      "",
    );
  else if (
    summary.expected === summary.covered &&
    !summary.issues &&
    !summary.unconfiguredDocuments &&
    !summary.pendingTargets &&
    !summary.pendingDocuments
  ) {
    out.push(
      summary.safetyRedactions
        ? "所有目标的非空行已逐行匹配或经明确的数据安全占位校验。"
        : "所有目标的精读非空源码行均已匹配。",
      "",
    );
  } else {
    out.push(
      `精读摘抄匹配 **${number(summary.covered)} / ${number(summary.expected)}** 个非空源码行，覆盖率 **${percent(summary.coverage)}**；仍缺 ${number(summary.expected - summary.covered)} 行。`,
      "",
    );
  }
  out.push(
    `检查范围：${number(summary.targets)} 个活动目标、${number(summary.expectedFiles)} 个预期源码文件、${number(summary.fineExcerpts)} 个精读摘抄块，以及 ${number(summary.coarseExcerpts)} 个粗读或辅助摘抄块的定位结构。待写项包括 ${number(summary.pendingDocuments)} 条文档声明和 ${number(summary.pendingTargets)} 个目标。`,
    "",
  );
  table(
    out,
    ["目标 / 详细清单", "文档", "有精读摘抄 / 预期文件", "逐行完整文件", "精读非空行", "覆盖率"],
    report.targets.map((target, index) => [
      `[${plain(target.name)}](#target-${index + 1})`,
      target.documents.map((document) => plain(names.get(document) ?? document)).join("、"),
      `${number(target.filesWithFineCoverage)} / ${number(target.expectedFiles)}`,
      number(target.completeFiles),
      `${number(target.covered)} / ${number(target.expected)}`,
      percent(target.coverage),
    ]),
  );
  out.push("同一源码文件属于多个目标时，全局结果按文件和行号去重。空白行不进入分母。", "");
  if (report.safetyRedactions?.length) {
    out.push(
      "### 数据安全屏蔽",
      "",
      "以下行保留真实 Git 来源证明，公开展示采用原位占位符；它们不是原文展示，也不是普通摘抄遗漏。",
      "",
    );
    table(
      out,
      ["规则", "源码", "行", "原因"],
      report.safetyRedactions.map((row) => [
        plain(row.id),
        plain(row.file),
        `L${row.line}`,
        plain(row.reason),
      ]),
    );
  }
  if (report.pendingTargets.length) {
    out.push(
      "### 待写目标",
      "",
      "待写目标的源码 glob 已通过校验，但在对应 Markdown 出现前不进入当前覆盖率分母。",
      "",
    );
    table(
      out,
      ["目标", "待写文档", "预期源码文件", "职责"],
      report.pendingTargets.map((target) => [
        plain(target.name),
        target.documentPatterns.map(plain).join("、"),
        number(target.expectedFiles),
        plain(target.description),
      ]),
    );
  }
  if (report.pendingDocuments.length) {
    out.push("### 待写文档声明", "");
    table(
      out,
      ["文档模式", "计分 Section", "配置说明"],
      report.pendingDocuments.map((document) => [
        document.patterns.map(plain).join("、"),
        document.coverageSections.map((section) => `§${plain(section)}`).join("、"),
        plain(document.reason),
      ]),
    );
  }

  const auxiliaryIssues = report.issues.filter((issue) => issue.reason === "auxiliary-code-mismatch");
  const primaryIssues = report.issues.filter((issue) => issue.reason !== "auxiliary-code-mismatch");
  out.push("## 2. 必须先修的精读块", "");
  if (!primaryIssues.length) out.push("没有发现精读摘抄定位或块内完整性问题。", "");
  else {
    out.push(
      "这些问题来自具体 Context 或相邻源码围栏。修正后应重新运行审计，因为它们可能同时改变文件覆盖率。",
      "",
    );
    table(
      out,
      ["文档位置", "问题", "源码声明", "详情"],
      groupedIssues(primaryIssues).map((issue) => [
        docLink(issue.document, `${names.get(issue.document) ?? issue.document}:L${issue.line}`, issue.line),
        issue.findings.map((finding) => plain(ISSUE_NAMES[finding.reason] ?? finding.reason)).join("；"),
        plain([issue.source, issue.lines].filter(Boolean).join(" · ")) || "—",
        issue.findings
          .map((finding) => plain(finding.detail) || "检查该 Context 与相邻源码围栏。")
          .join("；"),
      ]),
    );
  }

  out.push(
    "## 3. 未覆盖文件与行段",
    "",
    "以下行号均指当前源码。每个文件只列一次；同一原因的区间可跨空白行合并，但不会跨过已匹配的非空源码行。注释包含在缺失总数中，并单列数量。",
    "",
  );
  for (const [targetIndex, target] of report.targets.entries()) {
    const files = target.files
      .filter((file) => file.missingCount)
      .sort((a, b) => b.missingCount - a.missingCount || a.source.localeCompare(b.source));
    const sourceLink = (file, line) => link(file.source, path.join(target.sourceRoot, file.source), line);
    out.push(
      `<a id="target-${targetIndex + 1}"></a>`,
      "",
      `### ${plain(target.name)}`,
      "",
      `${plain(target.description)} 参与文档：${target.documents.map((document) => shortDoc(document)).join("、")}。`,
      "",
    );
    if (!files.length) {
      out.push("该目标没有缺失的精读源码行。", "");
      continue;
    }
    for (const file of files) {
      out.push(
        `- ${sourceLink(file, file.missing[0].line)}：缺失 **${number(file.missingCount)} / ${number(file.expected)}** 个非空行，其中源码注释 ${number(file.missingCommentLines)} 行。`,
      );
      for (const group of missingGroups(file.missing, file.blankRows, display)) {
        const ranges = chunks(group.ranges, display.rangesPerRow);
        ranges.forEach((part, index) =>
          out.push(
            `  - ${index ? `${group.label}（续）` : group.label}：${part.map(rangeLabel).join("、")}${index ? "" : `；${number(group.count)} 行，其中注释 ${number(group.commentCount)} 行`}`,
          ),
        );
      }
      const locations = target.documents.flatMap((document) =>
        file.excerpts
          .filter((excerpt) => excerpt.document === document)
          .map((excerpt) => ({ document, line: excerpt.line })),
      );
      if (locations.length) {
        const entries = locations.map(({ document, line }) =>
          docLink(document, `${names.get(document) ?? document}:L${line}`, line),
        );
        chunks(entries, display.contextsPerRow).forEach((part, index) =>
          out.push(`  - 精读 Context${index ? "（续）" : ""}：${part.join("、")}`),
        );
      }
    }
    out.push("");
  }

  out.push(
    "## 4. 粗读摘抄与辅助引用",
    "",
    "粗读摘抄不为精读覆盖率补分。审计仍检查其 Context 路径、行号范围和围栏结构；粗读中的省略标记可用于展示局部流程。",
    "",
  );
  const evaluated = report.documents.filter((document) => document.state === "evaluated");
  table(
    out,
    ["文档", "计分 Section", "精读块", "粗读块"],
    evaluated.map((document) => [
      shortDoc(document.path),
      document.coverageSections.map((section) => `§${section}`).join("、"),
      number(document.fineExcerpts),
      number(document.coarseExcerpts),
    ]),
  );
  const auxiliary = evaluated.flatMap((document) =>
    document.outsideTargets.map((entry) => [
      shortDoc(document.path),
      plain(entry.source),
      number(entry.fineExcerpts),
      number(entry.coarseExcerpts),
      plain(entry.reason),
    ]),
  );
  if (auxiliary.length) {
    out.push("### 责任目标之外的源码引用", "");
    table(out, ["文档", "源码", "精读块", "粗读块", "说明"], auxiliary);
  } else out.push("没有责任目标之外的源码引用。", "");
  if (auxiliaryIssues.length) {
    out.push(
      "### 辅助引用中无法对应源码的代码",
      "",
      "省略标记仍可用于粗读；下表只列辅助围栏中无法在声明范围内找到的具体代码行。",
      "",
    );
    table(
      out,
      ["文档位置", "源码声明", "详情"],
      groupedIssues(auxiliaryIssues).map((issue) => [
        docLink(issue.document, `${names.get(issue.document) ?? issue.document}:L${issue.line}`, issue.line),
        plain([issue.source, issue.lines].filter(Boolean).join(" · ")) || "—",
        issue.findings.map((finding) => plain(finding.detail)).join("；"),
      ]),
    );
  }

  out.push("## 5. 配置排除项与审计规则", "");
  const excludedDocs = report.documents.filter((document) => document.state === "excluded");
  if (excludedDocs.length) {
    out.push("### 不参与覆盖评估的文档", "");
    table(
      out,
      ["文档", "配置说明"],
      excludedDocs.map((document) => [shortDoc(document.path), plain(document.reason)]),
    );
  }
  const exclusions = report.targets.flatMap((target) =>
    target.excluded.map((entry) => [
      plain(target.name),
      link(entry.source, path.join(target.sourceRoot, entry.source)),
      entry.reasons.map(plain).join("；"),
    ]),
  );
  if (exclusions.length) {
    out.push("### 目标中排除的源码文件", "");
    table(out, ["目标", "文件", "配置说明"], exclusions);
  }
  if (report.externalSources?.length) {
    out.push(
      "### 引用的外部项",
      "",
      "构建环境提供的三方头文件是读者能打开的真实文件，但从不入库，任何源码根目录下都解析不到，因此既不会漂移也无法被覆盖。审计只登记它们的引用位置，不计入覆盖率，也不记为问题。",
      "",
    );
    table(
      out,
      ["文档位置", "源码声明", "行号范围"],
      report.externalSources.map((entry) => [
        docLink(entry.document, `${names.get(entry.document) ?? entry.document}:L${entry.line}`, entry.line),
        plain(entry.source),
        plain(entry.lines) || "—",
      ]),
    );
  }
  const unconfigured = report.documents.filter((document) => document.state === "unconfigured");
  if (unconfigured.length) {
    out.push("### 未配置文档", "");
    unconfigured.forEach((document) => out.push(`- ${shortDoc(document.path)}`));
    out.push("");
  }
  out.push(`文档根目录：${link(report.docsRoot, report.docsRoot)}`, "");
  sourceRoots.forEach((root, index) => out.push(`- 源码根目录 S${index + 1}：${link(root, root)}`));
  out.push("");
  table(
    out,
    ["审计设置", "配置值"],
    [
      ["忽略目录", settings.ignoreDirectories.map(plain).join("、") || "无"],
      ["非源码围栏语言", settings.nonSourceLanguages.map(plain).join("、") || "无"],
      ["外部项路径前缀", settings.externalSourcePrefixes.map(plain).join("、") || "无"],
      ["省略标记", settings.omissionTokens.map(plain).join("、") || "无"],
      ["glob 最大展开数", number(settings.maxGlobExpansions)],
      ["缺失区间 / Context 每行上限", `${number(display.rangesPerRow)} / ${number(display.contextsPerRow)}`],
      ["缺失区间跨空白行合并", display.bridgeBlankLines ? "是" : "否"],
    ],
  );
  out.push(`比较方法：${plain(report.comparison)}`, "");
  return out.join("\n");
}

/** Refuse to overwrite unrelated files or symlinks; migrate earlier generated reports. */
export function writeCoverageReport(file, report) {
  if (path.extname(file) !== ".md") throw new Error("覆盖报告必须是 Markdown 文件");
  let existing;
  try {
    existing = fs.lstatSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) {
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error("拒绝覆盖非普通报告文件");
    if (!OWN_MARKER.test(fs.readFileSync(file, "utf8")))
      throw new Error("拒绝覆盖非 coverage 生成的已有文件");
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, renderCoverageReport(report));
}
