/** Pure document structure: ownership, numbering, source ranges and diagnostics. */
import { parseTitleFence, openingDocumentNode } from "../markdown/document-title-model.mjs";
import { isSectionEnd } from "./section-boundary.mjs";
import { repositoryDocumentTitle } from "../../src/shared/wire/document-identity.mjs";
import { parseSectionContext } from "./section-context-model.mjs";
import { dslInlineText } from "../dsl/syntax/dsl-inline-model.mjs";
import { summarizeSourceLocations } from "../../src/shared/source/source-location-summary.mjs";
import {
  SYMBOL_FIELDS,
  parseNavigationSymbols,
  resolveSectionSymbols,
} from "../../src/shared/navigation/navigation-symbols.mjs";

const SINGLE_FIELDS = new Set(["number", "topic", "summary", "key"]);

const ALL_FIELDS = new Set([...SINGLE_FIELDS, ...SYMBOL_FIELDS, "file", "boundary", "reading_part"]);

/* symbol / file 都是检索键：值常带反引号，统一剥掉；file 还允许直接贴
   @file:Lx 形式的引用（剥掉前导 @ 与行号尾巴，只留文件路径本体）。 */
function cleanToken(value) {
  let trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  trimmed = trimmed.replace(/^@/, "");
  const lm = /^(.*?)(?::L?\d+(?:-L?\d+)?)$/.exec(trimmed);
  if (lm) trimmed = lm[1].trim();
  return trimmed;
}

/* 单行区间只写一个 L：`L19`，不写 `L19-L19`。手写的 `19-19` 也归一到同一形态，
   免得同一个范围在目录、报错与卡片标题里出现两种写法。 */
const rangeLabel = (start, end) => (start === end ? `L${start}` : `L${start}-L${end}`);

function normalizeRanges(value) {
  return value
    .replace(/-(\d+)/gu, "-L$1")
    .replace(/,(\d+)/gu, ",L$1")
    .split(",")
    .map((part) => {
      const pair = /^L(\d+)-L(\d+)$/u.exec(part);
      return pair ? rangeLabel(Number(pair[1]), Number(pair[2])) : part;
    })
    .join(",");
}

function cleanLine(value) {
  let trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!/^L?\d+(?:-L?\d+)?(?:,L?\d+(?:-L?\d+)?)*$/u.test(trimmed)) return null;
  return normalizeRanges(trimmed.replace(/^(\d)/u, "L$1"));
}

function contextLocation(node) {
  if (node?.type !== "code" || node.lang !== "context") return null;
  // SourcePlan attaches resolved headers before this document-level analysis.
  // Re-reading only authored text would lose generated ranges and leak legacy
  // ref IDs into the section/navigation summary.
  const header = node.data?.sourceBinding?.header;
  let source = header?.source ?? null;
  let lines = header?.lines ?? null;
  String(node.value ?? "")
    .split(/\r?\n/u)
    .forEach((line) => {
      source ??= /^source:\s*(.*?)\s*$/u.exec(line)?.[1] ?? null;
      lines ??= /^lines:\s*(.*?)\s*$/u.exec(line)?.[1] ?? null;
    });
  const range = lines ? cleanLine(lines) : null;
  return source && range ? { source: cleanToken(source), range } : null;
}

function contextLocations(node) {
  const refs = node?.data?.reviewContext?.references;
  if (refs)
    return refs
      .filter((ref) => ref.lines.length)
      .map((ref) => ({
        source: `${ref.side}:${ref.path}`,
        range: rangeLabel(ref.start, ref.start + ref.lines.length - 1),
      }));
  const location = contextLocation(node);
  return location ? [location] : [];
}

/* 目录深度折叠需要在浏览器端重新聚合多个子标题的范围，因此除了旧的
   lines 投影外还保留 source ↔ range 关联。这里只按文件分组和精确去重，
   是否跨小段空白合并由目录运行时根据所有被折叠后代统一决定。 */
function groupedLocations(locations = []) {
  const bySource = new Map();
  locations.forEach(({ source, range }) => {
    if (!source || !range) return;
    const entry = bySource.get(source) ?? { file: source, lines: [] };
    if (!entry.lines.includes(range)) entry.lines.push(range);
    bySource.set(source, entry);
  });
  return [...bySource.values()];
}

function sectionId(number) {
  return `section-${number.replace(/\./g, "-")}`;
}

// Looking ahead from a Markdown mirror already validates the next section,
// including its three Markdown fragments. Hand that result to the fence's
// consumer once. Its assembled locations and symbols can then be mutated.
const mirrorSections = new WeakMap();
export function parseStructuredSection(node, location = "section", sectionProse) {
  if (node?.type !== "code" || node.lang !== "section") return null;
  const sourceLine = node.position?.start?.line ?? 0;
  const mirror = mirrorSections.get(node);
  if (mirror) {
    mirrorSections.delete(node);
    if (
      mirror.value === node.value &&
      mirror.meta === node.meta &&
      mirror.line === sourceLine &&
      (!sectionProse || !mirror.section.context || sectionProse.has(mirror.section.context))
    )
      return mirror.section;
  }

  const depthText = String(node.meta ?? "").trim();
  if (!/^[1-6]$/.test(depthText)) {
    throw new Error(`${location}: section 层级必须是 1..6，当前为 ${depthText || "<空>"}`);
  }
  const depth = Number(depthText);
  const parsedProse = sectionProse && {};
  const { header, context, contextExempt, overview } = parseSectionContext(
    node.value,
    location,
    sourceLine,
    parsedProse,
  );
  const values = {
    number: null,
    files: [],
    topic: null,
    summary: null,
    key: null,
    boundary: null,
    reading_part: null,
  };

  String(header)
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (!line.trim()) return;
      const match = /^([a-z_]+):\s*(.*?)\s*$/d.exec(line);
      if (!match) {
        throw new Error(`${location}:${index + 1}: 字段必须使用 "name: value" 形式`);
      }
      const [, field, rawValue] = match;

      if (!ALL_FIELDS.has(field)) {
        throw new Error(`${location}:${index + 1}: 未知字段 ${field}`);
      }
      if (!rawValue) {
        throw new Error(`${location}:${index + 1}: ${field} 不能为空`);
      }
      if (SYMBOL_FIELDS.has(field)) return;
      if (field === "file") {
        const token = cleanToken(rawValue);
        if (!token) throw new Error(`${location}:${index + 1}: ${field} 不能为空`);
        values.files.push(token);
        return;
      }
      if (field === "reading_part" && (depth !== 1 || !["overview", "code"].includes(rawValue))) {
        throw new Error(`${location}:${index + 1}: reading_part 仅允许一级 Section 声明 overview 或 code`);
      }
      if (field === "boundary") {
        if (values.boundary !== null) {
          throw new Error(`${location}:${index + 1}: boundary 只能出现一次`);
        }
        if (rawValue !== "true") {
          throw new Error(`${location}:${index + 1}: boundary 只能写作 true`);
        }
        values.boundary = true;
        return;
      }
      if (values[field] !== null) {
        throw new Error(`${location}:${index + 1}: ${field} 只能出现一次`);
      }
      values[field] = rawValue;
    });

  for (const field of ["number", "topic"]) {
    if (values[field] === null) throw new Error(`${location}: 缺少必填字段 ${field}`);
  }
  if (context && values.summary !== null) {
    throw new Error(`${location}: summary 与 context 不能同时声明`);
  }
  if (!/^\d+(?:\.\d+)*$/.test(values.number)) {
    throw new Error(`${location}: number 必须是点分数字，当前为 ${values.number}`);
  }

  if (values.key !== null && /[\s'"<>]/u.test(values.key))
    throw new Error(`${location}: key 不得包含空白、引号或 HTML`);

  if (context && parsedProse) sectionProse.set(context, parsedProse);
  return {
    depth,
    number: values.number,
    ...parseNavigationSymbols(header, { location }),
    files: values.files,
    lines: [],
    locations: [],
    topic: values.topic,
    summary: context ? overview : values.summary,
    ...(context ? { context } : {}),
    ...(contextExempt ? { contextExempt } : {}),
    boundary: values.boundary === true,
    ...(values.reading_part ? { readingPart: values.reading_part } : {}),
    id: values.key ?? sectionId(values.number),
  };
}

function sourceLocation(file, node, kind) {
  const line = node?.position?.start?.line;
  const source = file?.path ?? file?.stem ?? "document";
  return `${source}${line ? `:${line}` : ""}: ${kind}`;
}

/* 源码目录镜像：格式化程序在 section 围栏紧贴的上一行写 `#…# topic`（title 围栏写 `# title`）。
   标题文字是 topic 的纯文本，Markdown 标点以反斜杠转义，因此解析后的标题文本与 topic 纯文本逐字相等。 */
const MIRROR_ESCAPE = /[\\`*_[\]<>!&~|]/gu;
const plainHeading = (value) =>
  String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

export function mirrorHeadingLine(depth, text) {
  const escaped = plainHeading(text)
    .replace(MIRROR_ESCAPE, (ch) => `\\${ch}`)
    .replace(/#+$/u, (tail) => tail.replace(/#/gu, "\\#"));
  return `${"#".repeat(depth)} ${escaped}`;
}

/** 围栏声明的镜像层级与文字；不是可镜像的围栏、或围栏本身有错时返回 null（错误由围栏自身报告）。 */
export function mirrorExpectation(fence, sectionProse) {
  if (fence?.type !== "code" || fence.lang !== "section") return null;
  try {
    if (String(fence.meta ?? "").trim() === "title") {
      const title = parseTitleFence(fence, "document title");
      return title ? { depth: 1, text: plainHeading(title), source: title } : null;
    }
    const section = parseStructuredSection(fence, "section", sectionProse);
    // Legacy symbol warnings carry the diagnostic location passed by the
    // consumer. Reparse those uncommon declarations at their actual location.
    if (!section.symbolWarnings.length)
      mirrorSections.set(fence, {
        value: fence.value,
        meta: fence.meta,
        line: fence.position?.start?.line ?? 0,
        section,
      });
    return { depth: section.depth, text: plainHeading(dslInlineText(section.topic)), source: section.topic };
  } catch {
    return null;
  }
}

function mirrorTarget(next, heading, sectionProse) {
  const end = heading?.position?.end?.line,
    start = next?.position?.start?.line;
  if (!Number.isInteger(end) || start !== end + 1) return null;
  return mirrorExpectation(next, sectionProse);
}

// mdast plain text (text, inline code, nested emphasis/links); mirrors compare against this.
const mdastText = (node) =>
  typeof node?.value === "string" ? node.value : (node?.children ?? []).map(mdastText).join("");
const headingText = (node) => plainHeading(mdastText(node));

/** 顶层第 index 个节点是否为合法的源码目录镜像（供不经结构分析的工具跳过镜像）。 */
export function isMirrorHeading(siblings, index, { derived = false, sectionProse } = {}) {
  const node = siblings?.[index];
  if (node?.type !== "heading") return false;
  const expected = mirrorTarget(siblings[index + 1], node, sectionProse);
  return Boolean(
    expected && (derived || (expected.depth === node.depth && expected.text === headingText(node))),
  );
}

/**
 * 以顶层 mdast 节点建立统一的 Section 层级、编号和来源归属。
 */
export function analyzeStructuredDocument(
  tree,
  file,
  { collectDiagnostics = false, sectionProse, embedded = false } = {},
) {
  const sections = [];
  const byNode = new Map();
  const stack = [];
  const diagnostics = [];
  let documentTitleSeen = false;
  const filenameTitle = embedded || file?.data?.reviewVersion ? null : repositoryDocumentTitle(file?.path);
  const opening = openingDocumentNode(tree, file?.value ?? "");

  const report = (error) => {
    const normalized = error instanceof Error ? error : new Error(String(error));
    if (!collectDiagnostics) throw normalized;
    diagnostics.push(normalized.message);
  };
  const advise = (error) => file?.message?.(error.message ?? String(error));

  for (const [index, node] of (tree.children ?? []).entries()) {
    if (isSectionEnd(node)) {
      stack.pop();
      continue;
    }
    if (node.type === "code" && node.lang === "section" && String(node.meta ?? "").trim() === "title") {
      const location = sourceLocation(file, node, "document title");
      try {
        const title = parseTitleFence(node, location);
        if (documentTitleSeen && title) file?.message?.(`${location}: 多个文档标题，使用首个标题`);
        documentTitleSeen ||= Boolean(title);
        byNode.set(node, filenameTitle !== null ? { mirror: true } : { documentTitle: title });
      } catch (error) {
        report(error);
      }
      continue;
    }
    if (node.type === "code" && node.lang === "section") {
      const location = sourceLocation(file, node, "section");
      let section;
      try {
        section = parseStructuredSection(node, location, sectionProse);
      } catch (error) {
        report(error);
        continue;
      }
      while (stack.length && stack.at(-1).section.depth >= section.depth) stack.pop();
      const parent = stack.at(-1) ?? null;
      const record = {
        node,
        section,
        location,
        parent,
        children: [],
        locations: [],
        contexts: [],
      };
      parent?.children.push(record);
      stack.push(record);
      sections.push(record);
      byNode.set(node, record);
      continue;
    }

    if (node.type === "code" && node.lang === "explain") {
      report(new Error(`${sourceLocation(file, node, "explain")}: explain 已移除，请改用 section 围栏`));
      continue;
    }

    if (node.type === "heading") {
      // 紧邻 Section 的原生标题只是源码镜像，显示文字始终来自 Section。
      // 镜像过期由作者维护修正，不作为正文输入阻断。
      const actual = headingText(node);
      if (
        isMirrorHeading(tree.children, index, { derived: filenameTitle !== null, sectionProse }) ||
        (filenameTitle !== null && node === opening && node.depth === 1)
      ) {
        byNode.set(node, { mirror: true });
        continue;
      }
      if (embedded) continue;
      const location = sourceLocation(file, node, "heading");
      report(
        new Error(
          `${location}: 原生 Markdown 标题不参与编译「${actual}」；请改为 section 围栏，镜像标题由框架维护`,
        ),
      );
      continue;
    }

    const sourceLocations = contextLocations(node);
    if (node?.type === "code" && node.lang === "context") {
      const owner = stack.at(-1);
      if (owner) {
        owner.locations.push(...sourceLocations);
        try {
          owner.contexts.push(
            parseNavigationSymbols(node.value, {
              kind: "context",
              location: sourceLocation(file, node, "context"),
            }),
          );
        } catch (error) {
          report(error);
        }
      }
      continue;
    }
  }

  const seenIds = new Set();
  const seenNumbers = new Set();
  for (const record of sections) {
    const { section, location, locations } = record;
    if (seenNumbers.has(section.number)) report(new Error(`${location}: 重复编号 ${section.number}`));
    if (seenIds.has(section.id)) report(new Error(`${location}: 重复锚点 ${section.id}`));
    seenNumbers.add(section.number);
    seenIds.add(section.id);
    section.locations = groupedLocations(locations);
    section.lines = [...new Set(summarizeSourceLocations(section.locations).flatMap(({ lines }) => lines))];
    Object.assign(section, resolveSectionSymbols(section, record.contexts));
  }

  const siblingState = new Map();
  for (const record of sections) {
    const { section, parent, location } = record;
    const parts = section.number.split(".");
    if (parent && parent.section.depth === section.depth - 1) {
      const key = parent;
      const ordinal = (siblingState.get(key) ?? 0) + 1;
      siblingState.set(key, ordinal);
      const expected = `${parent.section.number}.${ordinal}`;
      if (section.number !== expected) {
        advise(
          new Error(`${location}: Section 同级编号必须连续，期望 ${expected}，当前为 ${section.number}`),
        );
      }
      continue;
    }
    // CLI/测试文档可以从一个非 H1 片段起步；对这类无 Section 父级的
    // 根片段保留首个序号，但同前缀的后续兄弟仍必须递增 1。
    const prefix = parts.slice(0, -1).join(".");
    const key = `root:${section.depth}:${prefix}`;
    const ordinal = Number(parts.at(-1));
    const previous = siblingState.get(key);
    if (previous !== undefined && ordinal !== previous + 1) {
      advise(
        new Error(
          `${location}: Section 同级编号必须连续，期望 ${prefix ? `${prefix}.` : ""}${previous + 1}，当前为 ${section.number}`,
        ),
      );
    }
    siblingState.set(key, ordinal);
  }
  return { sections, byNode, diagnostics };
}

/** 构建前预检使用与正式转换相同的结构分析，但恢复到下一个顶层节点，
 * 因而一次可以报告同一 Markdown 中多个独立的 Section 错误。 */
export function collectStructuredDiagnostics(tree, file) {
  return analyzeStructuredDocument(tree, file, { collectDiagnostics: true }).diagnostics;
}

/** CommonMark permits EOF fences; document structure requires an explicit close. */
export function assertStructuredFenceClosed(node, source) {
  if (node?.type !== "code" || node.lang !== "section") return;
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (!Number.isInteger(start) || !Number.isInteger(end))
    throw Error("Structured fence is missing author offsets");
  const raw = source.slice(start, end);
  const opening = /^(`{3,}|~{3,})/u.exec(raw);
  const last = raw.slice(raw.lastIndexOf("\n") + 1).replace(/\r$/u, "");
  if (
    !opening ||
    !new RegExp("^ {0,3}" + opening[1][0] + "{" + opening[1].length + ",}\\s*$", "u").test(last)
  )
    throw Error(node.lang + " fence at line " + node.position.start.line + ": 围栏未闭合");
}
