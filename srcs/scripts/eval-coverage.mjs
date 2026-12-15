#!/usr/bin/env node
/** Excerpt coverage, not test coverage. Expected files come only from declarations. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { unified } from "unified";
import remarkParse from "remark-parse";
import { ACTIVE_DSL_FENCES } from "../plugins/sections/custom-block-validation.mjs";
import { parseDslSource } from "../plugins/dsl/syntax/dsl-annotations.mjs";
import { parseStructuredSection } from "../plugins/sections/structured-document-model.mjs";
import { physicalLines, comparableLines as compareExcerptLines } from "../render/code/excerpt-lines.mjs";
import { globRegex } from "../platform/relative-glob.mjs";
export { physicalLines, globRegex };
import { projectConfig, projectConfigPath, projectRootPath } from "./project-config.mjs";
import { findProjectRoot } from "./project-location.mjs";
import { validateCollectionRevisions } from "./document-revisions.mjs";
import { terminalTable, wrapTerminal } from "./page/terminal-table.mjs";
import { writeCoverageReport } from "./authoring/coverage/coverage-report.mjs";
import { coverageSettings, coverageReportPath } from "./authoring/coverage/coverage-config.mjs";
import { PIPELINES } from "./authoring/source/source-collections.mjs";
import { COLLECTION_CONFIG_NAME, loadCollectionConfig } from "./config-runtime.mjs";
import { createCoverageSourceView } from "./authoring/coverage/coverage-source-view.mjs";
import {
  coverageBindingInputs,
  coverageSourceBindings,
} from "./authoring/coverage/coverage-source-bindings.mjs";
import { parseContextHeader } from "../plugins/sections/context-model.mjs";
import { annotationBlockFacts } from "./authoring/comments/code-annotation-model.mjs";
import { lineCommentSyntax } from "./authoring/comments/code-comment-syntax.mjs";
import { collectionIncluded } from "./config/collection-selection.mjs";
import { loadSourceSafety } from "../compiler/source/verification/source-safety.mjs";

export const CONFIG_NAME = COLLECTION_CONFIG_NAME;
// Lexical comparison lives in render/code/excerpt-lines; this entry supplies coverage policy.
const EVAL_CACHE_VERSION = "v10";
const slash = (s) => s.split(path.sep).join("/");
const percent = (n, d) => (d ? Number(((100 * n) / d).toFixed(2)) : null);
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
const inside = (root, p) => p === root || p.startsWith(root + path.sep);

/** Portable, deliberately small glob grammar: *, **, ?, and {a,b}. */

import {
  walk,
  sourceIncludePattern,
  allowedSourcePath,
  expandSources,
} from "./authoring/source/source-scope.mjs";

function patterns(value, owner, normalize = (pattern) => pattern) {
  if (!Array.isArray(value) || !value.length) throw new Error(`${owner} 必须是非空路径数组`);
  return value.map((pattern) => globRegex(normalize(pattern)));
}
function keys(object, allowed, owner) {
  if (!object || Array.isArray(object) || typeof object !== "object") throw new Error(`${owner} 必须是对象`);
  for (const key of Object.keys(object))
    if (!allowed.includes(key)) throw new Error(`${owner} 未知字段: ${key}`);
}
function reason(value, owner) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${owner} 必须有非空 reason`);
}

export function validateDeclaration(config) {
  // 顶层键由多个消费者共享：搜索读 search、发布读集合级 publish、版本记录读 revisions。
  // 覆盖率只校验自己读取的字段，外来的顶层键放行；下面的嵌套 keys() 仍守着覆盖率自己的结构。
  if (!config || Array.isArray(config) || typeof config !== "object")
    throw new Error(`${CONFIG_NAME} 必须是对象`);
  if (config.version !== 1) throw new Error("coverage version 必须为 1");
  if (config.revisions !== undefined || config.repositories !== undefined) {
    const errors = validateCollectionRevisions(config, projectConfig.collections?.defaultBranch ?? "master", {
      requireSourceBaseline: false,
    });
    if (errors.length) throw new Error(errors.join("; "));
  }
  if (!Array.isArray(config.documents) || !Array.isArray(config.targets))
    throw new Error("documents/targets 必须为数组");
  // 产物管线决定这个集合出文档页还是评审报告，写错会让构建在渲染阶段才炸，且只有一处报错。
  if (config.pipeline !== undefined && !PIPELINES.includes(config.pipeline)) {
    throw new Error(`pipeline 只能是 ${PIPELINES.join("/")}，当前为 ${JSON.stringify(config.pipeline)}`);
  }
  if (config.targets.length && (typeof config.sourceRoot !== "string" || !config.sourceRoot.trim()))
    throw new Error("含 targets 的声明必须指定 sourceRoot");
  for (const d of config.documents) {
    keys(
      d,
      ["match", "evaluate", "pending", "reason", "coverageSections", "sourceBase", "sourceAliases"],
      "documents[]",
    );
    patterns(d.match, "documents.match");
    if (typeof d.evaluate !== "boolean") throw new Error("documents.evaluate 必须是 boolean");
    if (d.pending !== undefined && typeof d.pending !== "boolean")
      throw new Error("documents.pending 必须是 boolean");
    if (d.pending && !d.evaluate) throw new Error("documents.pending 只适用于参与评估的文档");
    reason(d.reason, "documents[]");
    if (d.evaluate) {
      if (
        !Array.isArray(d.coverageSections) ||
        !d.coverageSections.length ||
        d.coverageSections.some((section) => typeof section !== "string" || !/^\d+$/u.test(section)) ||
        new Set(d.coverageSections).size !== d.coverageSections.length
      ) {
        throw new Error("参与评估的 documents[] 必须提供不重复的一级 section 编号 coverageSections");
      }
    } else if (d.coverageSections !== undefined) {
      throw new Error("不参与评估的 documents[] 不应设置 coverageSections");
    }
    if (
      d.sourceBase !== undefined &&
      (typeof d.sourceBase !== "string" ||
        path.isAbsolute(d.sourceBase) ||
        d.sourceBase.split(/[\\/]/u).includes(".."))
    )
      throw new Error("sourceBase 必须是 sourceRoot 内的相对目录");
    if (d.sourceAliases !== undefined) {
      keys(d.sourceAliases, Object.keys(d.sourceAliases ?? {}), "sourceAliases");
      for (const [from, to] of Object.entries(d.sourceAliases)) {
        if (
          !from ||
          typeof to !== "string" ||
          !to ||
          path.isAbsolute(to) ||
          to.includes("\\") ||
          to.split("/").includes("..")
        ) {
          throw new Error("sourceAliases 必须把源码标签映射到 sourceRoot 内的相对文件路径");
        }
      }
    }
  }
  const ids = new Set();
  for (const t of config.targets) {
    keys(t, ["id", "description", "documents", "include", "exclude", "pending"], "targets[]");
    if (typeof t.id !== "string" || !/^[a-zA-Z0-9_-]+$/u.test(t.id) || ids.has(t.id))
      throw new Error(`重复或非法 target id: ${t.id}`);
    ids.add(t.id);
    if (t.pending !== undefined && typeof t.pending !== "boolean")
      throw new Error(`target ${t.id}.pending 必须是 boolean`);
    reason(t.description, `target ${t.id} 的 description`);
    patterns(t.documents, `target ${t.id}.documents`);
    patterns(t.include, `target ${t.id}.include`, sourceIncludePattern);
    if (t.exclude !== undefined && !Array.isArray(t.exclude)) throw new Error("exclude 必须是数组");
    for (const e of t.exclude ?? []) {
      keys(e, ["match", "reason"], "exclude[]");
      patterns(e.match, "exclude.match");
      reason(e.reason, "exclude[]");
    }
  }
}

/** Keep every disjoint interval; never turn L1-L2,L8 into L1-L8. */
export function parseRanges(value, lineCount) {
  const range = String(value ?? "").trim();
  parseDslSource(range, 1, "coverage lines");
  if (range.includes(":")) throw new Error("lines 只接受行号，不接受路径");
  const rows = new Set();
  const invalid = [];
  for (const piece of range.split(",")) {
    const match = /^L?(\d+)(?:-L?(\d+))?$/u.exec(piece);
    const start = Number(match[1]),
      end = Number(match[2] ?? match[1]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start)
      throw new Error(`非法范围: ${piece}`);
    if (end > lineCount) invalid.push(piece);
    for (let row = start; row <= Math.min(end, lineCount); row += 1) rows.add(row);
  }
  return { rows: [...rows].sort((a, b) => a - b), invalid };
}

export function comparableLines(text, language, comparison = coverageSettings().comparison) {
  return compareExcerptLines(text, language, comparison);
}

function preservesSource(source, excerpt, comparison) {
  // A full file and a detached excerpt can enter the same physical row with
  // different lexer state. Identical bytes preserve the row in either state.
  if (source.raw === excerpt.raw || source.raw === excerpt.authored) return true;
  if (excerpt.blank) return false;
  if (source.kind === "comment") {
    if (excerpt.kind !== "comment") return false;
    if (!comparison.preserveSourceComments) return source.key === excerpt.key;
    return excerpt.key === source.key || excerpt.key.startsWith(source.key);
  }
  if (excerpt.kind !== "code") return false;
  const sourceKey = source.protectedLiteral ? source.key : source.codeKey;
  const excerptKey = excerpt.protectedLiteral ? excerpt.key : excerpt.codeKey;
  if (sourceKey !== excerptKey) return false;
  if (!comparison.allowAppendedComments) return source.commentKey === excerpt.commentKey;
  if (comparison.preserveSourceComments && source.hasComment) {
    return (
      excerpt.hasComment &&
      (excerpt.commentKey === source.commentKey || excerpt.commentKey.startsWith(source.commentKey))
    );
  }
  return true;
}

/** Hunt–Szymanski LCS with source-preserving, direction-aware comment matching. */
export function matchLines(sourceRows, excerptRows, comparison = coverageSettings().comparison) {
  const positions = new Map(),
    exactPositions = new Map(),
    commentPositions = [];
  sourceRows.forEach((r, i) => {
    if (!exactPositions.has(r.raw)) exactPositions.set(r.raw, []);
    exactPositions.get(r.raw).push(i);
    if (r.kind === "comment") {
      commentPositions.push(i);
      return;
    }
    const key = r.protectedLiteral ? r.key : r.codeKey;
    if (!positions.has(key)) positions.set(key, []);
    positions.get(key).push(i);
  });
  const tails = [],
    links = [];
  for (let j = 0; j < excerptRows.length; j += 1) {
    const row = excerptRows[j];
    const key = row.protectedLiteral ? row.key : row.codeKey;
    const lexical = row.kind === "comment" ? commentPositions : (positions.get(key) ?? []);
    const exact = exactPositions.get(row.raw) ?? [];
    const authored = row.authored === row.raw ? [] : (exactPositions.get(row.authored) ?? []);
    const candidates = [...new Set([...lexical, ...exact, ...authored])]
      .filter((i) => preservesSource(sourceRows[i], row, comparison))
      .sort((a, b) => a - b);
    for (let k = candidates.length - 1; k >= 0; k -= 1) {
      const i = candidates[k];
      let lo = 0,
        hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tails[mid] < i) lo = mid + 1;
        else hi = mid;
      }
      if (tails[lo] === i) continue;
      const link = {
        source: i,
        excerpt: j,
        previous: lo ? links[lo - 1] : null,
      };
      tails[lo] = i;
      links[lo] = link;
    }
  }
  const result = [];
  for (let link = links.at(-1); link; link = link.previous) result.push([link.source, link.excerpt]);
  return result.reverse();
}

function coverageExcerptText(node) {
  const facts = annotationBlockFacts({ text: node.value, language: node.lang, meta: node.meta ?? "" });
  if (!lineCommentSyntax(node.lang)?.markers.includes("//")) return facts.sourceLines.join("\n");

  // The comparison lexer already separates native slash comments. In this
  // language the generic display projection cannot distinguish a plain //
  // source comment from an added explanation; keep it for native matching.
  // Explicit annotation markers and proven literal ranges remain metadata.
  const ranges = new Set(facts.ranges.map(({ index }) => index));
  const explicit = new Set(
    facts.annotations.flatMap(({ line, start }) =>
      /^(?:\/\/@|#@|\/\*@|<!--@)/u.test(facts.displayLines[line].slice(start)) ? [line] : [],
    ),
  );
  return facts.displayLines
    .map((row, index) => (ranges.has(index) || explicit.has(index) ? facts.sourceLines[index] : row))
    .join("\n");
}

function extractExcerpts(markdown, settings = coverageSettings(), bindings = new Map()) {
  const excerpts = [],
    issues = [],
    rootSections = new Set(),
    contextSections = new Set();
  const markdownLines = physicalLines(markdown);
  const tree = unified().use(remarkParse).parse(markdown);
  let activeRootSection = null;
  const closed = (node) => {
    const start = node.position.start,
      end = node.position.end;
    const opening = /^(\x60{3,}|~{3,})/u.exec(markdownLines[start.line - 1].slice(start.column - 1));
    return (
      opening &&
      end.line > start.line &&
      new RegExp(`^[ \\t>]*${opening[1][0]}{${opening[1].length},}[ \\t]*$`, "u").test(
        markdownLines[end.line - 1],
      )
    );
  };
  const inspect = (parent) => {
    for (let i = 0; i < (parent.children?.length ?? 0); i += 1) {
      const node = parent.children[i];
      if (node.type === "code" && node.lang === "section" && String(node.meta ?? "").trim() === "1") {
        try {
          const section = parseStructuredSection(node, `section:L${node.position.start.line}`);
          activeRootSection = section.number;
          rootSections.add(section.number);
        } catch {
          // Section validation belongs to the normal document build. Coverage
          // keeps scanning so malformed Context fences can still be reported.
          activeRootSection = null;
        }
      }
      if (node.type === "code" && node.lang === "context") {
        const line = node.position.start.line;
        if (activeRootSection) contextSections.add(activeRootSection);
        const code = parent.children[i + 1];
        let fields = {},
          badHeader = false;
        try {
          fields = Object.fromEntries(parseContextHeader(node.value).header);
        } catch {
          badHeader = true;
        }
        if (!closed(node)) {
          issues.push({
            line,
            reason: "unclosed-fence",
            detail: "context 围栏未闭合，不计入覆盖",
          });
        } else if (badHeader || !fields.source || (fields.schema && fields.schema !== "legacy/1")) {
          issues.push({
            line,
            reason: "invalid-context-header",
            detail: "需要有效且不重复的 source、可选 lines/schema 及 context: 分隔符",
          });
        } else if (
          code?.type !== "code" ||
          !code.lang ||
          settings.nonSourceLanguages.includes(code.lang) ||
          ACTIVE_DSL_FENCES.has(code.lang)
        ) {
          issues.push({
            line,
            reason: "missing-source-fence",
            detail: "context 后必须紧跟实际源码围栏；正文与图块不计摘抄",
          });
        } else if (!closed(code)) {
          issues.push({
            line,
            reason: "unclosed-fence",
            detail: "源码围栏未闭合，不计入覆盖",
          });
        } else {
          excerpts.push({
            line,
            rootSection: activeRootSection,
            source: bindings.get(line)?.source ?? fields.source,
            lines: bindings.get(line)?.lines ?? fields.lines,
            boundLines: bindings.has(line),
            language: code.lang,
            codeLine: code.position.start.line + 1,
            authoredLines: physicalLines(code.value),
            code: coverageExcerptText(code),
          });
        }
      }
      if (node.children) inspect(node);
    }
  };
  inspect(tree);
  return { excerpts, issues, rootSections, contextSections };
}

export function selectDirectories(docsRoot, directories = []) {
  if (!Array.isArray(directories) || directories.some((d) => typeof d !== "string" || !d.trim()))
    throw new Error("directories 必须是目录名数组");
  if (!directories.length) return [docsRoot];
  const selected = directories.map((directory) => {
    /* 集合 id 就是 docs 下的相对路径，可以带 `/`（`team/main`）；只挡绝对路径、
       反斜杠与 `.`/`..` 段，不限定层数。 */
    if (
      path.isAbsolute(directory) ||
      directory.includes("\\") ||
      directory.split("/").some((part) => !part || part === "." || part === "..")
    ) {
      throw new Error(`评估范围必须是 docs 下的集合路径: ${directory}`);
    }
    const found = path.join(docsRoot, directory);
    if (!fs.statSync(found, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`文档集合不存在: ${directory}`);
    }
    return found;
  });
  return [...new Set(selected)].sort();
}

/* 覆盖率把「有 collection.yaml 的目录」认作集合，而不是「直接含 Markdown 的
   目录」—— 文档全部待写时目录里一个 Markdown 都没有，但它仍是被声明过的集合（pending
   就是给这个状态用的）。集合可以嵌在分组目录下（`team/main`），所以递归找而不是只看一级；
   命中 config 就不再往下走，集合不嵌套，嵌套是错误（见下）。 */
function collectionRoots(directory, ignoreDirectories) {
  const walk = (dir) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith("."));
    if (entries.some((entry) => entry.isFile() && entry.name === CONFIG_NAME)) return [dir];
    return entries.flatMap((entry) =>
      entry.isDirectory() && !ignoreDirectories.includes(entry.name) ? walk(path.join(dir, entry.name)) : [],
    );
  };
  return walk(directory);
}

function loadDeclarations(docsRoot, selections, settings) {
  const selection = {
    excluded: projectConfig.collections?.excludeDefault,
    explicit: selections
      .filter((directory) => directory !== docsRoot)
      .map((directory) => slash(path.relative(docsRoot, directory))),
  };
  /* 被选中的目录可以是集合本身，也可以是一组集合的共同父目录（`make verify ACTION=coverage COLLECTIONS=team`
     覆盖 team/main 与 team/periphery）。 */
  const roots = [
    ...new Set(selections.flatMap((selection) => collectionRoots(selection, settings.ignoreDirectories))),
  ]
    .filter((directory) => collectionIncluded(slash(path.relative(docsRoot, directory)), selection))
    .sort();
  const nestedConfigs = roots.filter((inner) =>
    roots.some((outer) => outer !== inner && inside(outer, inner)),
  );
  if (nestedConfigs.length) {
    throw new Error(`${CONFIG_NAME} 只能位于集合根目录: ${nestedConfigs.map(slash).join(", ")}`);
  }
  const configs = roots.flatMap((dir) => {
    const file = path.join(dir, CONFIG_NAME);
    if (!isFile(file)) return [];
    const data = loadCollectionConfig(dir);
    try {
      validateDeclaration(data);
    } catch (error) {
      throw new Error(`${file}: ${error.message}`, { cause: error });
    }
    let root = path.resolve(path.dirname(file), data.sourceRoot ?? ".");
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory())
      throw new Error(`${file}: sourceRoot 目录不存在: ${root}`);
    root = fs.realpathSync(root);
    const sourceView = createCoverageSourceView(root, data);
    return [{ file, dir, root, data, sourceView, docs: [], pendingDocuments: [] }];
  });
  /* 文档从选中的目录整棵走，而不是只看配置覆盖到的目录：没有配置的 Markdown 仍然以
     state=unconfigured 出现在报告里，否则一个漏配的目录会静默消失在审计范围外。
     docs 根目录自己的 Markdown 是独立介绍页，不属于任何集合。 */
  const documents = [
    ...new Set(selections.flatMap((selection) => walk(selection, settings.ignoreDirectories))),
  ]
    .filter(
      (file) =>
        file.endsWith(".md") &&
        path.dirname(file) !== docsRoot &&
        collectionIncluded(slash(path.relative(docsRoot, file)), selection),
    )
    .map((file) => {
      const config = configs.find((candidate) => inside(candidate.dir, file));
      const doc = {
        file,
        path: slash(path.relative(docsRoot, file)),
        state: "unconfigured",
        targets: [],
      };
      if (!config) return doc;
      const relative = slash(path.relative(config.dir, file));
      const rules = config.data.documents.filter((r) =>
        patterns(r.match, "match").some((re) => re.test(relative)),
      );
      if (rules.length > 1) throw new Error(`${file}: 被多条 documents 规则同时匹配；请消除歧义`);
      doc.config = config;
      doc.relative = relative;
      config.docs.push(doc);
      if (rules[0]) {
        doc.rule = rules[0];
        doc.state = rules[0].evaluate ? "evaluated" : "excluded";
        doc.reason = rules[0].reason;
      }
      return doc;
    });
  for (const config of configs) {
    for (const r of config.data.documents) {
      if (config.docs.some((d) => d.rule === r)) continue;
      if (r.pending) {
        config.pendingDocuments.push(r);
        continue;
      }
      throw new Error(`${config.file}: documents 规则未匹配文档: ${r.match.join(", ")}`);
    }
  }
  return {
    configs,
    documents,
    pendingDocuments: configs.flatMap((config) => config.pendingDocuments.map((rule) => ({ config, rule }))),
  };
}

function resolveSource(root, base, source, aliases = {}, mounts = [], sourceView = null) {
  if (path.isAbsolute(source) || source.includes("\\")) return null;
  // The documented convention is module-relative first, repository-relative second.
  const candidates = Object.hasOwn(aliases, source)
    ? [path.resolve(root, aliases[source])]
    : [...new Set([path.resolve(root, base, source), path.resolve(root, source)])];
  for (const p of candidates) {
    if (
      inside(root, p) &&
      (sourceView ? sourceView.hasFile(p) : isFile(p) && allowedSourcePath(root, p, mounts))
    )
      return p;
  }
  return null;
}

/**
 * Third-party headers supplied by the build environment are real files a reader can
 * open, but they never enter the substrate, so no path inside sourceRoot can resolve
 * them. Inline `@source:` citations to them are already skipped when unresolvable;
 * scoring the same file as a defect only because a document quotes it through a
 * `context` fence would make the two forms disagree about the same file.
 */
function isExternalSource(source, settings) {
  return settings.externalSourcePrefixes.some((prefix) => source.startsWith(prefix));
}

function rangeGroups(rows) {
  const result = [];
  for (const row of rows) {
    const last = result.at(-1);
    if (last && last.end + 1 === row) last.end = row;
    else result.push({ start: row, end: row });
  }
  return result;
}

const MISSING_REASONS = {
  "no-fine-excerpt": "参与文档的精读范围中没有该文件的有效源码摘抄",
  "outside-fine-ranges": "该非空源码行未被任何精读摘抄的 lines 声明覆盖",
  "fine-range-not-matched": "位于精读摘抄声明区间内，但围栏没有保序保全该源码行",
};

function isOmission(row, settings) {
  const text = row.raw ?? row.text ?? "";
  return row.kind !== "comment" && settings.omissionTokens.some((token) => text.includes(token));
}

function lineList(rows) {
  return rangeGroups(rows)
    .map(({ start, end }) => (start === end ? `L${start}` : `L${start}-L${end}`))
    .join(", ");
}

function coverageScope(docsRoot, sourceSafetyRoot) {
  const root = path.resolve(docsRoot ?? path.join(projectRootPath, projectConfig.site.srcRoot));
  return {
    docsRoot: root,
    sourceSafetyRoot: sourceSafetyRoot === undefined ? findProjectRoot(root) : sourceSafetyRoot,
  };
}

export function evaluateCoverage({ docsRoot, directories = [], sourceSafetyRoot } = {}) {
  const settings = coverageSettings();
  ({ docsRoot, sourceSafetyRoot } = coverageScope(docsRoot, sourceSafetyRoot));
  const safety = loadSourceSafety(sourceSafetyRoot);
  if (!fs.existsSync(docsRoot) || !fs.statSync(docsRoot).isDirectory())
    throw new Error(`docsRoot 不存在: ${docsRoot}`);
  const selections = selectDirectories(docsRoot, directories);
  const {
    configs,
    documents,
    pendingDocuments: pendingDocumentDeclarations,
  } = loadDeclarations(docsRoot, selections, settings);
  const targets = [],
    pendingTargets = [],
    issues = [],
    sourceCache = new Map();
  const readSource = (file, sourceView) => {
    const key = sourceView?.identity(file) ?? file;
    if (!sourceCache.has(key)) {
      const text = sourceView ? sourceView.readFile(file) : fs.readFileSync(file, "utf8");
      if (text.includes("\0")) throw new Error(`源码目标必须是文本文件: ${file}`);
      const name = path.basename(file);
      const ext =
        name === "CMakeLists.txt" ? "cmake" : name === "Makefile" ? "make" : path.extname(file).slice(1);
      const identity = sourceView && safety?.coverageIdentity(sourceView.describe(file));
      const display = identity ? safety.displaySource({ identity, text }) : text;
      const rows = comparableLines(display, ext, settings.comparison);
      sourceCache.set(key, {
        rows,
        originalRows: new Set(rows.map((row) => row.raw)),
        safetyRedactions: identity ? safety.report(identity) : [],
      });
    }
    return sourceCache.get(key);
  };
  for (const config of configs)
    for (const target of config.data.targets) {
      const match = patterns(target.documents, "target.documents");
      const members = config.docs.filter((d) => match.some((re) => re.test(d.relative)));
      const excluded = [],
        expected = [];
      for (const source of expandSources(
        config.root,
        target.include,
        settings,
        config.data._sourceMounts,
        config.sourceView,
      )) {
        if (
          !config.sourceView &&
          !allowedSourcePath(config.root, path.join(config.root, source), config.data._sourceMounts)
        )
          throw new Error(`源码目标链接越出 sourceRoot: ${source}`);
        const exclusions = (target.exclude ?? []).filter((e) =>
          patterns(e.match, "exclude").some((re) => re.test(source)),
        );
        if (exclusions.length) excluded.push({ source, reasons: exclusions.map((e) => e.reason) });
        else expected.push(source);
      }
      if (!expected.length) throw new Error(`${target.id}: 排除后没有预期源码文件`);
      const missingPatterns = target.documents.filter(
        (pattern, index) => !members.some((d) => match[index].test(d.relative)),
      );
      if (missingPatterns.length) {
        if (!target.pending) {
          if (!members.length) throw new Error(`${config.file}: target ${target.id} 未匹配文档`);
          throw new Error(`${target.id}: documents 存在空匹配模式 ${missingPatterns.join(", ")}`);
        }
        if (members.some((d) => d.state !== "evaluated"))
          throw new Error(`${target.id}: target 包含未启用评估的文档`);
        pendingTargets.push({
          id: slash(path.relative(docsRoot, config.file)) + "#" + target.id,
          name: target.id,
          description: target.description,
          config: slash(path.relative(docsRoot, config.file)),
          sourceRoot: config.root,
          documentPatterns: target.documents,
          matchedDocuments: members.map((d) => d.path),
          missingDocumentPatterns: missingPatterns,
          expectedFiles: expected.length,
          excluded,
        });
        continue;
      }
      if (members.some((d) => d.state !== "evaluated"))
        throw new Error(`${target.id}: target 包含未启用评估的文档`);
      const id = slash(path.relative(docsRoot, config.file)) + "#" + target.id;
      members.forEach((d) => d.targets.push(id));
      targets.push({
        id,
        name: target.id,
        description: target.description,
        config,
        members,
        expected,
        excluded,
      });
    }
  for (const doc of documents) {
    if (doc.state !== "evaluated") continue;
    if (!doc.targets.length) throw new Error(`${doc.file}: 已启用评估但未分配 target`);
    const text = fs.readFileSync(doc.file, "utf8");
    doc.coverage = new Map();
    doc.excerpts = [];
    const bindings = coverageSourceBindings(doc.file, text, doc.config.sourceView, (source) =>
      resolveSource(
        doc.config.root,
        doc.rule.sourceBase ?? ".",
        source,
        doc.rule.sourceAliases,
        doc.config.data._sourceMounts,
        doc.config.sourceView,
      ),
    );
    const extracted = extractExcerpts(text, settings, bindings);
    issues.push(...extracted.issues.map((i) => ({ document: doc.path, ...i })));
    for (const section of doc.rule.coverageSections) {
      if (!extracted.rootSections.has(section))
        throw new Error(`${doc.file}: coverageSections 指定的一级 section ${section} 不存在`);
      if (!extracted.contextSections.has(section))
        throw new Error(`${doc.file}: coverageSections 指定的一级 section ${section} 中没有 Context`);
    }
    const base = doc.rule.sourceBase ?? ".";
    if (
      doc.config.sourceView
        ? !doc.config.sourceView.hasDirectory(path.join(doc.config.root, base))
        : !fs.existsSync(path.join(doc.config.root, base)) ||
          !fs.statSync(path.join(doc.config.root, base)).isDirectory()
    ) {
      throw new Error(`${doc.file}: sourceBase 目录不存在: ${base}`);
    }
    for (const e of extracted.excerpts) {
      const mode = doc.rule.coverageSections.includes(e.rootSection) ? "fine" : "coarse";
      const info = {
        line: e.line,
        rootSection: e.rootSection,
        mode,
        source: e.source,
        lines: e.lines,
        codeLine: e.codeLine,
      };
      const file = resolveSource(
        doc.config.root,
        base,
        e.source,
        doc.rule.sourceAliases,
        doc.config.data._sourceMounts,
        doc.config.sourceView,
      );
      doc.excerpts.push(info);
      const issue = (reason, detail) => issues.push({ document: doc.path, ...info, reason, detail });
      if (!file) {
        if (isExternalSource(e.source, settings)) {
          info.external = true;
          continue;
        }
        issue("unresolved-source", "源码路径不存在、越出 sourceRoot 或不是文件");
        continue;
      }
      info.resolvedSource = slash(path.relative(doc.config.root, file));
      const source = readSource(file, doc.config.sourceView);
      const projected = comparableLines(e.code, e.language, settings.comparison);
      // The projection can blank native full-line comments, including the
      // final row. Retain their authored bytes for exact matching only.
      const excerptRows = Array.from(
        { length: Math.max(projected.length, e.authoredLines.length) },
        (_, index) => ({
          ...(projected[index] ?? { raw: "", blank: true, kind: "comment" }),
          index,
          authored: e.authoredLines[index],
        }),
      ).filter((row) => !row.blank || row.authored?.trim());
      let ranges;
      try {
        // Navigation metadata may bind only code-bearing rows. An authored
        // excerpt can also retain original comments immediately outside those
        // rows. Admit them only after proving the ENTIRE contiguous excerpt at
        // the already verified anchor; never turn nearby/unmatched comments or
        // additional code into coverage merely because they border the range.
        const bound = e.boundLines && /^L?(\d+)(?:-L?(\d+))?$/u.exec(e.lines);
        if (bound) {
          let first = Number(bound[1]),
            last = Number(bound[2] ?? bound[1]);
          // A proven range can include blank boundary rows. They do not occur
          // in the nonblank contiguous matcher below and must not prevent an
          // otherwise exact excerpt from retaining adjacent source comments.
          while (first <= last && source.rows[first - 1]?.blank) first++;
          while (last >= first && source.rows[last - 1]?.blank) last--;
          const shown = excerptRows.filter((row) => !row.blank || source.originalRows.has(row.authored));
          const originals = source.rows.flatMap((row, index) =>
            row.blank ? [] : [{ row, line: index + 1 }],
          );
          const matches = [];
          for (let at = 0; shown.length && at + shown.length <= originals.length; at++) {
            const start = originals[at].line,
              end = originals[at + shown.length - 1].line;
            if (start > first || end < last) continue;
            if (
              originals.slice(at, at + shown.length).some(({ row, line }, index) => {
                if (line >= first && line <= last) return false;
                const excerpt = shown[index];
                return (
                  row.kind !== "comment" &&
                  !(excerpt.kind === "comment" && (row.raw === excerpt.raw || row.raw === excerpt.authored))
                );
              })
            )
              continue;
            if (
              shown.every((row, index) =>
                preservesSource(originals[at + index].row, row, settings.comparison),
              )
            )
              matches.push([start, end]);
          }
          if (matches.length === 1) e.lines = info.lines = `L${matches[0][0]}-L${matches[0][1]}`;
        }
        if (!e.lines) {
          const shown = excerptRows.filter((row) => !row.blank || source.originalRows.has(row.authored));
          const originals = source.rows.flatMap((row, index) =>
            row.blank ? [] : [{ row, line: index + 1 }],
          );
          const matches = [];
          if (!shown.length) throw Error("省略 lines 的摘抄不能为空");
          for (let at = 0; at + shown.length <= originals.length; at++) {
            if (
              shown.every((row, index) =>
                preservesSource(originals[at + index].row, row, settings.comparison),
              )
            ) {
              matches.push([originals[at].line, originals[at + shown.length - 1].line]);
              if (matches.length > 1) break;
            }
          }
          if (matches.length !== 1)
            throw Error(
              matches.length
                ? "省略 lines 的连续摘抄存在多个匹配，必须维护明确来源绑定"
                : "省略 lines 的摘抄不是源码中的连续原样片段",
            );
          e.lines = info.lines = `L${matches[0][0]}-L${matches[0][1]}`;
        }
        ranges = parseRanges(e.lines, source.rows.length);
      } catch (error) {
        issue("invalid-range", error.message);
        continue;
      }
      if (ranges.invalid.length)
        issue(
          "out-of-bounds-range",
          `源文件共 ${source.rows.length} 行，越界: ${ranges.invalid.join(", ")}；只核对有效部分`,
        );
      const selected = ranges.rows.filter((row) => !source.rows[row - 1].blank);
      const pairs = matchLines(
        selected.map((row) => source.rows[row - 1]),
        excerptRows,
        settings.comparison,
      );
      const covered = pairs.map(([i]) => selected[i]);
      const matchedSourceRows = new Set(pairs.map(([i]) => i));
      const matchedDocRows = new Set(pairs.map(([, j]) => j));
      info.matched = rangeGroups(covered);
      info.declaredNonblank = selected.length;
      info.matchedNonblank = covered.length;
      info.safetyRedactions = source.safetyRedactions.filter((row) => covered.includes(row.line));
      info.unmatchedSource = selected.filter((_, i) => !matchedSourceRows.has(i));
      info.unmatchedExcerpt = excerptRows.flatMap((r, j) =>
        matchedDocRows.has(j) || r.blank ? [] : [{ line: e.codeLine + r.index, kind: r.kind, text: r.raw }],
      );
      const unmatchedCode = info.unmatchedExcerpt.filter((row) => row.kind !== "comment");
      const omissions = unmatchedCode.filter((row) => isOmission(row, settings));
      const changed = unmatchedCode.filter((row) => !isOmission(row, settings));
      const responsible = targets.some(
        (target) =>
          target.members.includes(doc) &&
          target.config === doc.config &&
          target.expected.includes(info.resolvedSource),
      );
      info.auxiliary = !responsible;
      if (mode === "coarse") {
        // A coarse excerpt assigned to this document's target is illustrative:
        // its coordinates are checked, while omissions and partial selections are valid.
        // An out-of-target auxiliary excerpt still has to preserve every concrete
        // code line it displays, otherwise it cannot serve as a reliable citation.
        if (info.auxiliary && changed.length) {
          issue(
            "auxiliary-code-mismatch",
            `辅助源码围栏含 ${changed.length} 个无法对应声明范围的代码行：${lineList(changed.map((row) => row.line))}`,
          );
        }
        continue;
      }
      if (info.unmatchedSource.length) {
        issue(
          "fine-range-incomplete",
          `声明的 ${selected.length} 个非空源码行只匹配 ${covered.length} 个；未命中 ${lineList(info.unmatchedSource)}`,
        );
      }
      if (omissions.length) {
        issue(
          "fine-omission-marker",
          `精读源码围栏含 ${omissions.length} 个省略标记：${lineList(omissions.map((row) => row.line))}`,
        );
      }
      if (changed.length) {
        issue(
          "fine-code-mismatch",
          `精读源码围栏含 ${changed.length} 个无法对应源码的代码行：${lineList(changed.map((row) => row.line))}`,
        );
      }
      if (!settings.comparison.allowExtraCommentLines) {
        const comments = info.unmatchedExcerpt.filter((row) => row.kind === "comment");
        if (comments.length)
          issue(
            "fine-extra-comment",
            `精读源码围栏含 ${comments.length} 个额外注释行：${lineList(comments.map((row) => row.line))}`,
          );
      }
      const entry = doc.coverage.get(file) ?? {
        covered: new Set(),
        declared: new Set(),
        excerpts: [],
      };
      covered.forEach((row) => entry.covered.add(row));
      ranges.rows.forEach((row) => entry.declared.add(row));
      entry.excerpts.push(info);
      doc.coverage.set(file, entry);
    }
  }
  const globalFiles = new Map();
  const results = targets.map((t) => {
    const files = t.expected.map((relative) => {
      const file = path.join(t.config.root, relative),
        source = readSource(file, t.config.sourceView);
      const covered = new Set(),
        declared = new Set(),
        excerpts = [];
      for (const doc of t.members) {
        const entry = doc.coverage.get(file);
        if (entry) {
          entry.covered.forEach((r) => covered.add(r));
          entry.declared.forEach((r) => declared.add(r));
          excerpts.push(...entry.excerpts.map((e) => ({ document: doc.path, ...e })));
        }
      }
      const missing = source.rows.flatMap((r, i) =>
        r.blank || covered.has(i + 1)
          ? []
          : [
              {
                line: i + 1,
                kind: r.kind,
                reason: !excerpts.length
                  ? "no-fine-excerpt"
                  : declared.has(i + 1)
                    ? "fine-range-not-matched"
                    : "outside-fine-ranges",
                text: r.raw,
              },
            ],
      );
      const expected = source.rows.filter((r) => !r.blank).length;
      const identity = t.config.sourceView?.identity(file) ?? file;
      const global = globalFiles.get(identity) ?? {
        expected,
        covered: new Set(),
      };
      covered.forEach((r) => global.covered.add(r));
      globalFiles.set(identity, global);
      return {
        source: relative,
        expected,
        covered: covered.size,
        safetyRedactions: source.safetyRedactions.filter((row) => covered.has(row.line)),
        missingCount: missing.length,
        coverage: percent(covered.size, expected),
        complete: !missing.length,
        missingCommentLines: missing.filter((r) => r.kind === "comment").length,
        blankRows: source.rows.flatMap((row, i) => (row.blank ? [i + 1] : [])),
        missing,
        excerpts,
      };
    });
    const expected = files.reduce((n, f) => n + f.expected, 0),
      covered = files.reduce((n, f) => n + f.covered, 0);
    return {
      id: t.id,
      name: t.name,
      description: t.description,
      sourceRoot: t.config.root,
      documents: t.members.map((d) => d.path),
      expectedFiles: files.length,
      filesWithFineCoverage: files.filter((f) => f.covered > 0).length,
      completeFiles: files.filter((f) => f.complete).length,
      expected,
      covered,
      safetyRedactions: files.flatMap((file) => file.safetyRedactions),
      coverage: percent(covered, expected),
      complete: expected === covered,
      excluded: t.excluded,
      files,
    };
  });
  const expected = [...globalFiles.values()].reduce((n, f) => n + f.expected, 0);
  const covered = [...globalFiles.values()].reduce((n, f) => n + f.covered.size, 0);
  const documentResults = documents.map((d) => ({
    path: d.path,
    state: d.state,
    reason: d.reason,
    config: d.config ? slash(path.relative(docsRoot, d.config.file)) : null,
    targets: d.targets,
    coverageSections: d.rule?.coverageSections ?? [],
    fineExcerpts: d.excerpts?.filter((e) => e.mode === "fine").length ?? 0,
    coarseExcerpts: d.excerpts?.filter((e) => e.mode === "coarse").length ?? 0,
    outsideTargets: d.excerpts
      ? [
          ...new Set(
            d.excerpts.flatMap((entry) => {
              if (!entry.resolvedSource) return [];
              const outside = !targets.some(
                (t) => t.members.includes(d) && t.expected.includes(entry.resolvedSource),
              );
              return outside ? [entry.resolvedSource] : [];
            }),
          ),
        ].map((source) => ({
          source,
          fineExcerpts: d.excerpts.filter((e) => e.resolvedSource === source && e.mode === "fine").length,
          coarseExcerpts: d.excerpts.filter((e) => e.resolvedSource === source && e.mode === "coarse").length,
          reason: "辅助引用，不属于该文档已声明的责任目标",
        }))
      : [],
  }));
  const fineExcerpts = documents.reduce(
    (n, d) => n + (d.excerpts?.filter((e) => e.mode === "fine").length ?? 0),
    0,
  );
  const coarseExcerpts = documents.reduce(
    (n, d) => n + (d.excerpts?.filter((e) => e.mode === "coarse").length ?? 0),
    0,
  );
  // Counted and listed rather than scored: the reader can open these files, but no
  // commit tree contains them, so they can neither drift nor be covered.
  const externalSources = documents.flatMap((d) =>
    (d.excerpts ?? []).flatMap((e) =>
      e.external ? [{ document: d.path, source: e.source, lines: e.lines, line: e.line }] : [],
    ),
  );
  const pendingDocuments = pendingDocumentDeclarations.map(({ config, rule }) => ({
    config: slash(path.relative(docsRoot, config.file)),
    patterns: rule.match,
    reason: rule.reason,
    coverageSections: rule.coverageSections,
    sourceBase: rule.sourceBase ?? ".",
  }));
  const safetyRedactions = [
    ...new Map(results.flatMap((target) => target.safetyRedactions).map((row) => [row.id, row])).values(),
  ];
  return {
    version: 2,
    generatedAt: new Date().toISOString(),
    docsRoot,
    selection: {
      directories: selections.map((p) => slash(path.relative(docsRoot, p)) || "."),
    },
    settings: structuredClone(settings),
    method: "nonblank-fine-excerpt-v2",
    missingReasons: MISSING_REASONS,
    comparison: `只有 coverageSections 指定的精读 Context 计入非空物理行覆盖率；保序一对一匹配。缩进${settings.comparison.ignoreIndentation ? "忽略" : "保留"}，行尾空白${settings.comparison.ignoreTrailingWhitespace ? "忽略" : "保留"}。文档可在代码行或完整保留的源码注释后追加说明；原始字符串内容保持原义。`,
    summary: {
      targets: results.length,
      expectedFiles: globalFiles.size,
      expected,
      covered,
      safetyRedactions: safetyRedactions.length,
      originalCovered: covered - safetyRedactions.length,
      coverage: percent(covered, expected),
      evaluatedDocuments: documents.filter((d) => d.state === "evaluated").length,
      excludedDocuments: documents.filter((d) => d.state === "excluded").length,
      unconfiguredDocuments: documents.filter((d) => d.state === "unconfigured").length,
      pendingDocuments: pendingDocuments.length,
      pendingTargets: pendingTargets.length,
      fineExcerpts,
      coarseExcerpts,
      externalSources: externalSources.length,
      issues: issues.length,
    },
    documents: documentResults,
    targets: results,
    pendingDocuments,
    pendingTargets,
    externalSources,
    issues,
    safetyRedactions,
  };
}

export function renderSummary(report, { columns = process.stdout.columns || 100 } = {}) {
  columns = Math.max(20, Number.isFinite(columns) ? Math.floor(columns) : 100);
  const number = (n) => n.toLocaleString("en-US");
  const ratio = (a, b) => `${number(a)} / ${number(b)}`;
  const pct = (value) => (value === null ? "N/A" : `${value.toFixed(2)}%`);
  const documents = [...new Set(report.targets.flatMap((t) => t.documents))];
  const chapter = (d) => /^(\d{2})-/.exec(path.basename(d))?.[1];
  const labels = new Map(),
    legend = [];
  for (const d of documents) {
    const id = chapter(d);
    if (id && documents.filter((other) => chapter(other) === id).length === 1) labels.set(d, id);
    else {
      const label = `D${legend.length + 1}`;
      labels.set(d, label);
      legend.push(`${label} = ${d}`);
    }
  }
  const documentLabel = (members) => {
    const ids = members.map((d) => labels.get(d));
    if (ids.length > 1 && ids.every((id) => /^\d{2}$/u.test(id))) {
      ids.sort();
      if (ids.every((id, i) => Number(id) === Number(ids[0]) + i)) return `${ids[0]}–${ids.at(-1)}`;
    }
    return ids.join(", ");
  };
  const ratios = (left, right) => {
    const pairs = report.targets.map((t) => [number(t[left]), number(t[right])]);
    const widths = [0, 1].map((i) => Math.max(0, ...pairs.map((pair) => pair[i].length)));
    return pairs.map(([a, b]) => `${a.padStart(widths[0])} / ${b.padStart(widths[1])}`);
  };
  const files = ratios("filesWithFineCoverage", "expectedFiles"),
    lines = ratios("covered", "expected");
  const data = report.targets.map((t, i) => [
    t.name,
    documentLabel(t.documents),
    files[i],
    number(t.completeFiles),
    lines[i],
    pct(t.coverage),
  ]);
  const table = terminalTable(
    ["目标", "文档", "有精读摘抄 / 预期文件", "逐行完整文件", "精读非空行", "覆盖率"],
    data,
    { columns, right: [2, 3, 4, 5] },
  );
  const rows =
    table ??
    data.flatMap(([name, docs, files, complete, lines, coverage]) => [
      name,
      `  文档：${docs}`,
      `  有精读摘抄 / 预期文件：${files}；逐行完整文件：${complete}`,
      `  精读非空行：${lines}；覆盖率：${coverage}`,
      "",
    ]);
  rows.push(
    "",
    "文档列使用章节编号或 D 编号；精读非空行是已匹配 / 预期；逐行完整文件是没有精读缺口的文件数。",
    ...legend,
  );
  const s = report.summary;
  rows.push(
    "",
    `合并去重：${ratio(s.covered, s.expected)} 非空行，${pct(s.coverage)}；${number(s.expectedFiles)} 个预期文件。`,
    `摘抄块：${number(s.fineExcerpts)} 个精读、${number(s.coarseExcerpts)} 个粗读或辅助引用${s.externalSources ? `、${number(s.externalSources)} 个外部项引用（只计数不计分）` : ""}。`,
    `文档：${s.evaluatedDocuments} 参与、${s.excludedDocuments} 明确排除、${s.unconfiguredDocuments} 未配置；${s.pendingDocuments} 条待写文档声明、${s.pendingTargets} 个待写目标。摘抄问题：${s.issues}。`,
    "N/A 表示没有非空行。",
  );
  if (s.safetyRedactions)
    rows.push(`数据安全屏蔽：${s.safetyRedactions} 行使用固定提交及原文摘要核验的占位符，未计为原文展示。`);
  if (report.selection)
    rows.push(
      `评估目录：${report.selection.directories.includes(".") ? `全部（${report.docsRoot}）` : report.selection.directories.join(", ")}`,
    );
  for (const d of report.documents.filter((d) => d.state === "unconfigured")) rows.push(`未配置: ${d.path}`);
  for (const d of report.pendingDocuments) rows.push(`待写文档: ${d.patterns.join(", ")} — ${d.reason}`);
  for (const t of report.pendingTargets)
    rows.push(
      `待写目标: ${t.name} — ${t.documentPatterns.join(", ")}；${number(t.expectedFiles)} 个预期源码文件`,
    );
  const issueLimit = (report.settings ?? coverageSettings()).report.summaryIssueLimit;
  const orderedIssues = [...report.issues].sort((a, b) => {
    const priority = (issue) =>
      issue.reason.startsWith("fine-") ? 0 : issue.reason === "auxiliary-code-mismatch" ? 2 : 1;
    return priority(a) - priority(b);
  });
  for (const i of orderedIssues.slice(0, issueLimit))
    rows.push(`摘抄问题: ${i.document}:${i.line} ${i.reason} — ${i.detail}`);
  if (s.issues > issueLimit) rows.push(`其余 ${s.issues - issueLimit} 个摘抄问题见 eval-verbose 报告。`);
  return rows.flatMap((row) => wrapTerminal(row, columns)).join("\n");
}

export function coverageExitCode(report, strict) {
  return strict &&
    (!report.summary.targets ||
      report.summary.unconfiguredDocuments ||
      report.summary.issues ||
      report.summary.pendingDocuments ||
      report.summary.pendingTargets ||
      report.targets.some((t) => !t.complete))
    ? 1
    : 0;
}

export function parseCoverageArgs(args) {
  const options = { directories: [] };
  let strict = false,
    verbose = false,
    noCache = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help") return { help: true };
    if (!arg.startsWith("-")) {
      options.directories.push(arg);
      continue;
    }
    if (arg === "--strict") {
      strict = true;
      continue;
    }
    if (arg === "--verbose") {
      verbose = true;
      continue;
    }
    if (arg === "--no-cache") {
      noCache = true;
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }
  return { options, strict, verbose, noCache };
}

export function evalCacheDir() {
  return path.join(projectRootPath, projectConfig.site.buildCacheDir, "eval-coverage");
}

function scopeOfSelections(docsRoot, selections) {
  return selections
    .map((p) => slash(path.relative(docsRoot, p)) || ".")
    .sort()
    .join("|");
}

function cacheFilePath(cacheDir, scopeDigest) {
  return path.join(cacheDir, `${scopeDigest}.json`);
}

function loadEvalCache(cacheDir, scopeDigest, fingerprint) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(cacheFilePath(cacheDir, scopeDigest), "utf8"));
  } catch {
    return null;
  }
  return record && record.version === EVAL_CACHE_VERSION && record.fingerprint === fingerprint
    ? record.report
    : null;
}

function storeEvalCache(cacheDir, scopeDigest, fingerprint, report) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = cacheFilePath(cacheDir, scopeDigest);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ version: EVAL_CACHE_VERSION, fingerprint, report }));
  fs.renameSync(tmp, file);
}

/** Lightweight scan approximating extractExcerpts' context-fence source fields,
 * so auxiliary files influence the fingerprint without re-parsing Markdown.
 * Over-matching (a stray prose "source:" line) only costs a spurious miss. */
function sourceRefsIn(text) {
  const refs = new Set();
  let inContext = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (inContext) {
      const field = /^source:\s*(\S+)/u.exec(line);
      if (field) refs.add(field[1]);
      if (/^(`{3,}|~{3,})[ \t]*$/u.test(line)) inContext = false;
    } else if (/^(`{3,}|~{3,})context\b/u.test(line)) {
      inContext = true;
    }
  }
  return refs;
}

/** Conservative fingerprint of everything the report can depend on: coverage
 * settings, the project config, every collection config, every evaluated
 * Markdown document, every expected source file, and every auxiliary source
 * referenced by a context excerpt. Any change to these — or to the file set a
 * target expands to — invalidates the cache entry. */
export function computeEvalFingerprint({ docsRoot, directories = [], sourceSafetyRoot } = {}) {
  const settings = coverageSettings();
  ({ docsRoot, sourceSafetyRoot } = coverageScope(docsRoot, sourceSafetyRoot));
  if (!fs.existsSync(docsRoot) || !fs.statSync(docsRoot).isDirectory())
    throw new Error(`docsRoot 不存在: ${docsRoot}`);
  const selections = selectDirectories(docsRoot, directories);
  const { configs, documents } = loadDeclarations(docsRoot, selections, settings);
  const hash = createHash("sha256");
  const add = (value) => hash.update(JSON.stringify(value));
  add([EVAL_CACHE_VERSION, "fingerprint-v1"]);
  add(["settings", settings]);
  add(["projectConfig", fs.readFileSync(projectConfigPath, "utf8")]);
  add(["sourceSafety", sourceSafetyRoot, loadSourceSafety(sourceSafetyRoot)?.key ?? null]);
  for (const config of configs) {
    const files = [config.file];
    const coverage = path.join(config.dir, "coverage");
    if (fs.existsSync(coverage))
      files.push(
        ...fs
          .readdirSync(coverage)
          .filter((name) => name.endsWith(".yaml"))
          .map((name) => path.join(coverage, name)),
      );
    for (const file of files.sort())
      if (fs.existsSync(file)) add(["collection", file, fs.readFileSync(file, "utf8")]);
    for (const target of config.data.targets) {
      for (const relative of expandSources(
        config.root,
        target.include,
        settings,
        config.data._sourceMounts,
        config.sourceView,
      )) {
        add([
          "source",
          path.join(config.root, relative),
          config.sourceView?.identity(path.join(config.root, relative)) ?? null,
          config.sourceView
            ? config.sourceView.readFile(path.join(config.root, relative))
            : fs.readFileSync(path.join(config.root, relative), "utf8"),
        ]);
      }
    }
  }
  for (const doc of documents.filter((d) => d.state === "evaluated")) {
    const text = fs.readFileSync(doc.file, "utf8");
    add(["doc", doc.file, text]);
    const bindingInputs = coverageBindingInputs(doc.file);
    if (bindingInputs) {
      add(["sourceMetadata", bindingInputs.metadataFile, bindingInputs.metadataText]);
      add(["symbolsLock", bindingInputs.lockFile, bindingInputs.lockText]);
    }
    const base = doc.rule.sourceBase ?? ".";
    for (const source of sourceRefsIn(text)) {
      add(["auxRef", doc.file, base, source, JSON.stringify(doc.rule.sourceAliases ?? null)]);
      const file = resolveSource(
        doc.config.root,
        base,
        source,
        doc.rule.sourceAliases,
        doc.config.data._sourceMounts,
        doc.config.sourceView,
      );
      if (file)
        add([
          "aux",
          file,
          doc.config.sourceView?.identity(file) ?? null,
          doc.config.sourceView ? doc.config.sourceView.readFile(file) : fs.readFileSync(file, "utf8"),
        ]);
    }
  }
  return hash.digest("hex");
}

export function runCachedCoverage({
  directories = [],
  docsRoot,
  sourceSafetyRoot,
  cacheDir,
  noCache = false,
} = {}) {
  const root = path.resolve(docsRoot ?? path.join(projectRootPath, projectConfig.site.srcRoot));
  const selections = selectDirectories(root, directories);
  const fingerprint = computeEvalFingerprint({ docsRoot: root, directories, sourceSafetyRoot });
  const scopeDigest = createHash("sha256")
    .update(scopeOfSelections(root, selections))
    .digest("hex")
    .slice(0, 16);
  const dir = cacheDir ?? evalCacheDir();
  if (!noCache) {
    const cached = loadEvalCache(dir, scopeDigest, fingerprint);
    if (cached) {
      cached.generatedAt = new Date().toISOString();
      return { report: cached, cacheHit: true, fingerprint };
    }
  }
  const report = evaluateCoverage({ docsRoot: root, directories, sourceSafetyRoot });
  if (!noCache) storeEvalCache(dir, scopeDigest, fingerprint, report);
  return { report, cacheHit: false, fingerprint };
}

function main(args) {
  const parsed = parseCoverageArgs(args);
  if (parsed.help) {
    console.log(
      `用法: node srcs/scripts/eval-coverage.mjs [collection ...] [--verbose] [--strict] [--no-cache]\ncollection 是 docs 下的集合 id，可含层级（team/main）；省略时评估全部集合。--verbose 写入固定 Markdown 报告 ${projectConfig.site.distRoot}/audit/code-coverage.md；--strict 在精读缺失、待写目标、摘抄问题、未配置或无目标时返回 1，配置或 I/O 错误返回 2。--no-cache 跳过内容缓存，强制重新评估。`,
    );
    return;
  }
  const { options, verbose, strict, noCache } = parsed;
  const { report: result, cacheHit } = runCachedCoverage({
    ...options,
    noCache,
  });
  const reportPath = verbose ? coverageReportPath(projectConfig, projectRootPath) : undefined;
  if (reportPath) writeCoverageReport(reportPath, result);
  console.log(renderSummary(result));
  if (reportPath) console.log(`详细报告: ${reportPath}`);
  else console.log("详细缺失行和原因: make verify ACTION=coverage DETAIL=1");
  if (cacheHit) console.log("[cache] 输入未变化，直接复用上次评估结果；--no-cache 可强制重算。");
  process.exitCode = coverageExitCode(result, strict);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`[coverage] ${error.message}`);
    process.exitCode = 2;
  }
}
