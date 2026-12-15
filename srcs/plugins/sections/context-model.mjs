/** Context syntax, ordered cards and source ownership, independent of HTML rendering. */
import { parseNavigationSymbols } from "../../src/shared/navigation/navigation-symbols.mjs";
import { applyContextSourceBinding } from "./context-source-binding.mjs";

export const CONTEXT_PHASES = [
  {
    key: "external_entry",
    label: "系统外入口",
    caption: "触发本段行为的外部请求、操作或事件",
  },
  { key: "upstream", label: "上文", caption: "执行本段代码前的调用过程与输入条件" },
  { key: "overview", label: "代码概述", caption: "本段代码的主要职责与处理结果" },
  { key: "downstream", label: "下文", caption: "本段结果的接收方与后续处理" },
  { key: "external_exit", label: "系统外出口", caption: "处理结果对外部调用方或使用者的影响" },
];

const CONTEXT_CASE_TYPES = new Map([
  ["success", "成功"],
  ["retry", "重试"],
  ["failure", "失败"],
  ["neutral", "分支"],
]);

const CONTEXT_COLLECTION_TYPES = new Set(["sequence", "facets", "cases"]);

const CONTEXT_NESTED_DIRECTIVE_RE = /^(?:sequence|facets|cases|common|item|(?:case|facet)(?:\s+[\w -]+)?):/u;

const CONTEXT_SOURCE_LOCATION_RE =
  /^(?:(?:before|after):)?[^\s:]+(?:\/[^\s:]+)*:L\d+(?:-L?\d+)?(?:,L?\d+(?:-L?\d+)?)*$/u;

export const isContextSourceLine = (line) => /^\s*@source:/u.test(line);

function contextIndent(line) {
  if (/^\s*\t/u.test(line)) throw new Error("结构化 context 只能使用空格缩进，不能使用 Tab");
  return /^ */u.exec(line)?.[0].length ?? 0;
}

function nonEmptyTitle(title, directive) {
  const value = title.trim();
  if (!value) throw new Error(`context 的 ${directive} 标题不能为空`);
  return value;
}

export function parseContextSourceRef(line, owner) {
  const match = /^@source:\s*(\S+)(?:\s+—\s+(.+))?$/u.exec(line);
  if (!match || !CONTEXT_SOURCE_LOCATION_RE.test(match[1])) {
    throw new Error(`context 的 ${owner} 源码定位必须写成 @source: path:Lx-Ly — 注释，收到: ${line}`);
  }
  return {
    location: match[1],
    note: (match[2] ?? "").trim(),
  };
}

function contextNodeBody(lines, owner, sourceCards) {
  const copy = [...lines];
  while (copy.length && !copy[0].trim()) copy.shift();
  while (copy.length && !copy.at(-1).trim()) copy.pop();
  const sources = [];
  const bodyLines = [];
  let bodyStarted = false;
  let misplacedSource = false;
  copy.forEach((line) => {
    if (line.startsWith("@source:")) {
      if (bodyStarted) misplacedSource = true;
      const reference = /^@source:\s*ref:([^\s]+)\s*$/u.exec(line);
      if (reference && sourceCards) {
        const targets = sourceCards.get(reference[1]);
        if (!targets) throw Error(`missing source reference: ${reference[1]}`);
        if (targets.unverified) {
          bodyLines.push(line + " — 来源尚未核对");
          return;
        }
        for (const target of targets)
          sources.push(
            parseContextSourceRef(
              `@source: ${target.source}:${target.lines}${target.note ? ` — ${target.note}` : ""}`,
              owner,
            ),
          );
      } else sources.push(parseContextSourceRef(line, owner));
    } else {
      if (line.trim()) bodyStarted = true;
      bodyLines.push(line);
    }
  });
  const duplicate = sources.find(
    (source, index) => sources.findIndex((candidate) => candidate.location === source.location) !== index,
  );
  if (duplicate) throw new Error(`context 的 ${owner} 源码定位不能重复: ${duplicate.location}`);
  if (misplacedSource && sources.length === 1) {
    throw new Error(`context 的 ${owner} @source 必须位于正文之前`);
  }
  const body = bodyLines.join("\n").trim();
  if (!body) throw new Error(`context 的 ${owner} 正文不能为空`);
  return { body, sources };
}

function contextBody(lines, minimumIndent, owner, sourceCards) {
  const copy = [...lines];
  while (copy.length && !copy[0].trim()) copy.shift();
  while (copy.length && !copy.at(-1).trim()) copy.pop();
  if (!copy.length) throw new Error(`context 的 ${owner} 正文不能为空`);
  const bodyLines = copy.map((line) => {
    if (!line.trim()) return "";
    const indent = contextIndent(line);
    if (indent < minimumIndent) {
      throw new Error(`context 的 ${owner} 正文必须缩进 ${minimumIndent} 个空格`);
    }
    const value = line.slice(minimumIndent);
    if (CONTEXT_NESTED_DIRECTIVE_RE.test(value)) {
      throw new Error(`context 的 ${owner} 正文不支持嵌套结构指令: ${value}`);
    }
    return value;
  });
  return contextNodeBody(bodyLines, owner, sourceCards);
}

function nextContextSibling(lines, from, minimumBodyIndent) {
  for (let i = from; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    if (contextIndent(lines[i]) < minimumBodyIndent) return i;
  }
  return lines.length;
}

function parseContextItems(lines, owner, sourceCards, lineBase) {
  const items = [];
  let i = 0;
  while (i < lines.length) {
    while (i < lines.length && !lines[i].trim()) i++;
    if (i >= lines.length) break;
    const indent = contextIndent(lines[i]);
    const match = /^ {2}item:\s*(.*)$/u.exec(lines[i]);
    if (indent !== 2 || !match) {
      throw new Error(
        `context 的 ${owner} 只能包含 item 指令，发现游离内容: ${lines[i].trim()}` +
          (Number.isSafeInteger(lineBase) ? `（第 ${lineBase + i} 行）` : ""),
      );
    }
    const end = nextContextSibling(lines, i + 1, 4);
    items.push({
      title: nonEmptyTitle(match[1], "item"),
      ...contextBody(lines.slice(i + 1, end), 4, "item", sourceCards),
    });
    i = end;
  }
  if (!items.length) throw new Error(`context 的 ${owner} 至少需要一个 item`);
  return items;
}

function parseContextCollection(markdown, allowedTypes, owner, sourceCards, lineBase) {
  const lines = markdown.split("\n");
  const match = /^(sequence|facets|cases):\s*$/u.exec(lines[0] ?? "");
  if (!match || !allowedTypes.has(match[1])) {
    throw new Error(`context 的 ${owner} 必须从 ${[...allowedTypes].join(" 或 ")}: 开始`);
  }
  if (match[1] === "cases") throw new Error("context 的 cases 只能用于 downstream");
  return {
    type: match[1],
    items: parseContextItems(lines.slice(1), match[1], sourceCards, lineBase + 1),
  };
}

function parseContextCases(lines, sourceCards, lineBase) {
  const cases = [];
  let i = 0;
  while (i < lines.length) {
    while (i < lines.length && !lines[i].trim()) i++;
    if (i >= lines.length) break;
    const indent = contextIndent(lines[i]);
    const match = /^ {2}case\s+([^:]+):\s*(.*)$/u.exec(lines[i]);
    if (indent !== 2 || !match) {
      throw new Error(
        `context 的 cases 只能包含 case 指令，发现游离内容: ${lines[i].trim()}` +
          (Number.isSafeInteger(lineBase) ? `（第 ${lineBase + i} 行）` : ""),
      );
    }
    const caseType = match[1].trim();
    if (!caseType) throw new Error("context case 类型不能为空");
    if (caseType === "unknown") throw new Error(`context case 类型无法识别: ${caseType}`);
    const semanticType = CONTEXT_CASE_TYPES.has(caseType) ? caseType : "neutral";
    const end = nextContextSibling(lines, i + 1, 4);
    cases.push({
      type: semanticType,
      label: CONTEXT_CASE_TYPES.get(caseType) ?? caseType,
      title: nonEmptyTitle(match[2], `case ${caseType}`),
      ...contextBody(lines.slice(i + 1, end), 4, `case ${caseType}`, sourceCards),
    });
    i = end;
  }
  if (cases.length < 2) throw new Error("context 的 cases 至少需要两个 case");
  return cases;
}

function parseContextDownstream(markdown, sourceCards, lineBase) {
  const lines = markdown.split("\n");
  const collectionMatch = /^(sequence|facets|cases):\s*$/u.exec(lines[0] ?? "");
  if (!collectionMatch || !CONTEXT_COLLECTION_TYPES.has(collectionMatch[1])) {
    throw new Error("context 的 downstream 必须从 sequence、facets 或 cases: 开始");
  }
  const commonIndexes = lines.flatMap((line, index) => (/^common:\s*/u.test(line) ? [index] : []));
  if (commonIndexes.length > 1) throw new Error("context 的 downstream 只能包含一个 common");
  const commonIndex = commonIndexes[0] ?? lines.length;
  const collectionLines = lines.slice(1, commonIndex);
  let common = null;
  if (commonIndex < lines.length) {
    const match = /^common:\s*(.*)$/u.exec(lines[commonIndex]);
    common = {
      title: nonEmptyTitle(match[1], "common"),
      ...contextBody(lines.slice(commonIndex + 1), 2, "common", sourceCards),
    };
  }
  const type = collectionMatch[1];
  return {
    type,
    items: type === "cases" ? null : parseContextItems(collectionLines, type, sourceCards, lineBase + 1),
    cases: type === "cases" ? parseContextCases(collectionLines, sourceCards, lineBase + 1) : null,
    common,
  };
}

function parseContextSemantics(phases, { legacyReview = false, sourceCards, phaseLines = {} } = {}) {
  if (legacyReview && !phases.external_entry) {
    const legacy = {};
    for (const key of ["upstream", "downstream"]) {
      // Older bound review documents used item cards without a collection head.
      // Preserve their cards instead of displaying directives as Markdown prose.
      if (/^item:/u.test(phases[key])) {
        const lines = phases[key].split("\n"),
          items = [];
        for (let i = 0; i < lines.length;) {
          const heading = /^\s*item:\s*(.+)$/u.exec(lines[i]);
          if (!heading) throw new Error("legacy review item 标题缺失");
          let end = i + 1;
          while (end < lines.length && !/^\s*item:/u.test(lines[end])) end++;
          const body = lines.slice(i + 1, end).map((line) => line.replace(/^ {2,4}/u, ""));
          const sources = body.filter((line) => /^\s*@source:/u.test(line)).map((line) => line.trimStart());
          items.push({
            title: heading[1],
            ...contextNodeBody(
              [...sources, ...body.filter((line) => !/^\s*@source:/u.test(line))],
              "legacy review item",
              sourceCards,
            ),
          });
          i = end;
        }
        legacy[key] = {
          type: "facets",
          items,
          ...(key === "downstream" ? { cases: null, common: null } : {}),
        };
      }
    }
    if (Object.keys(legacy).length) return legacy;
  }
  const endpoints = {};
  for (const key of ["external_entry", "external_exit"]) {
    if (!phases[key]) continue;
    if (key === "external_exit" && /^(?:sequence|facets|cases):/u.test(phases[key]))
      endpoints[key] = parseContextDownstream(phases[key], sourceCards, phaseLines[key]);
    else if (/^(?:sequence|facets):/u.test(phases[key]))
      endpoints[key] = parseContextCollection(
        phases[key],
        new Set(["sequence", "facets"]),
        key,
        sourceCards,
        phaseLines[key],
      );
    else if (phases[key].split("\n").some((line) => CONTEXT_NESTED_DIRECTIVE_RE.test(line.trimStart())))
      throw new Error(`context 的 ${key} 存在未绑定的结构指令，必须从 sequence 或 facets: 开始`);
  }
  const hasStructuredDirective =
    /^(?:sequence|facets):/u.test(phases.upstream) || /^(?:sequence|facets|cases):/u.test(phases.downstream);
  if (!hasStructuredDirective) {
    for (const key of ["upstream", "overview", "downstream"])
      if (phases[key].split("\n").some((line) => CONTEXT_NESTED_DIRECTIVE_RE.test(line.trimStart())))
        throw new Error(`context 的 ${key} 存在未绑定的结构指令`);
    return Object.keys(endpoints).length ? endpoints : null;
  }
  if (
    !/^(?:sequence|facets):/u.test(phases.upstream) ||
    !/^(?:sequence|facets|cases):/u.test(phases.downstream)
  ) {
    throw new Error("结构化 context 必须同时结构化 upstream 与 downstream");
  }
  return {
    ...endpoints,
    upstream: parseContextCollection(
      phases.upstream,
      new Set(["sequence", "facets"]),
      "upstream",
      sourceCards,
      phaseLines.upstream,
    ),
    overview: {
      type: "overview",
      ...contextNodeBody(phases.overview.split("\n"), "overview", sourceCards),
    },
    downstream: parseContextDownstream(phases.downstream, sourceCards, phaseLines.downstream),
  };
}

function parseContextPhases(markdown, { allowLegacyReview = false } = {}) {
  const lines = markdown.split("\n");
  const markers = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(external_entry|upstream|overview|downstream|external_exit):\s*$/u.exec(lines[i]);
    if (match) markers.push({ key: match[1], line: i });
  }
  if (markers.length === 0) {
    throw new Error(
      "context 必须依次包含 external_entry、upstream、overview、downstream、external_exit 五段",
    );
  }
  const expected = CONTEXT_PHASES.map(({ key }) => key);
  const legacy = ["upstream", "overview", "downstream"];
  const selected =
    allowLegacyReview &&
    markers.length === legacy.length &&
    markers.every((marker, i) => marker.key === legacy[i])
      ? legacy
      : expected;
  if (markers.length !== selected.length || markers.some((marker, i) => marker.key !== selected[i])) {
    throw new Error(
      "context 必须依次包含 external_entry、upstream、overview、downstream、external_exit 五段",
    );
  }
  if (markers[0].line !== 0) {
    throw new Error(`context 的正文必须从 ${selected[0]}: 开始`);
  }
  const phases = {},
    rawPhases = {};
  for (let i = 0; i < markers.length; i++) {
    const start = markers[i].line + 1;
    const end = markers[i + 1]?.line ?? lines.length;
    const bodyLines = lines.slice(start, end);
    while (bodyLines.length && !bodyLines[0].trim()) bodyLines.shift();
    while (bodyLines.length && !bodyLines.at(-1).trim()) bodyLines.pop();
    const body = bodyLines.join("\n");
    if (!body.trim()) throw new Error(`context 的 ${markers[i].key}: 正文不能为空`);
    rawPhases[markers[i].key] = body;
    phases[markers[i].key] = body.trim();
  }
  if (
    /^common:/mu.test(phases.external_exit ?? "") &&
    !/^(?:sequence|facets|cases):/u.test(phases.external_exit)
  ) {
    throw new Error("context 的 common: 必须位于 downstream 内、external_exit 之前");
  }
  return { phases, rawPhases };
}

/**
 * `context` 不是独立图块，而是紧邻其后的源码围栏的上下文外壳：
 *
 * source: src/example.cpp
 * lines: L10-L24
 * symbol: Example::run()
 * context:
 * external_entry:
 * - 用户从系统外发起什么请求
 * upstream:
 * - 执行本段代码前的调用过程与输入条件
 * overview:
 * - 当前源码块负责什么
 * downstream:
 * - 本段结果的接收方与后续处理
 * external_exit:
 * - 系统外最终产生什么效果
 */
// Shared by rendering, coverage and synchronization. Body interpretation stays
// with parseContext; inventory consumers must not invent another header grammar.
export function parseContextHeader(body) {
  const lines = body.replaceAll("\r\n", "\n").split("\n");
  const contextAt = lines.findIndex((line) => /^context:\s*$/u.test(line));
  if (contextAt < 0) throw new Error("context 必须包含 context: 正文");
  const header = new Map();
  for (const [index, line] of lines.slice(0, contextAt).entries()) {
    if (!line.trim()) continue;
    const match =
      /^(source|lines|symbol|primary_symbol|secondary_symbol|diff|source-ref|schema):\s*(.+)$/u.exec(line);
    if (!match) throw new Error(`context 头字段无法识别: ${line}（第 ${index + 1} 行）`);
    if (header.has(match[1]) && !["secondary_symbol", "symbol"].includes(match[1]))
      throw new Error(`context 头字段重复: ${match[1]} 只能出现一次（第 ${index + 1} 行）`);
    header.set(match[1], match[2].trim());
  }
  const symbols = parseNavigationSymbols(lines.slice(0, contextAt).join("\n"), { kind: "context" });
  const schema = header.get("schema");
  if (schema !== undefined && schema !== "legacy/1") throw new Error(`context schema 无法识别: ${schema}`);
  return { header, symbols, schema, lines, contextAt };
}

export function parseContext(body, references = [], { allowLegacyReview = false, sourceBinding } = {}) {
  const { header, symbols, schema, lines, contextAt } = parseContextHeader(body);
  if (sourceBinding?.header && header.has("lines"))
    throw Error("conflicting inline lines beside source reference");
  if (sourceBinding?.header && !header.has("source")) throw Error("missing Context source header");
  const sourceCards = sourceBinding
    ? new Map([
        ...sourceBinding.cards.map((card) => [card.id, card.targets]),
        ...(sourceBinding.unverifiedReferences ?? []).map((id) => [id, { unverified: true }]),
      ])
    : undefined;
  if ((header.has("diff") || header.has("source-ref")) && !references.length)
    throw new Error("Context 引用尚未绑定源码");
  const source =
    sourceBinding?.header?.source ??
    header.get("source") ??
    references
      .map((ref) => ref.path)
      .filter((p, i, a) => a.indexOf(p) === i)
      .join(" · ");
  const range = sourceBinding?.header?.lines ?? header.get("lines") ?? "";
  const context = lines
    .slice(contextAt + 1)
    .join("\n")
    .trim();
  if (!source) throw new Error("context 缺少 source: 源码路径");
  if (!context) throw new Error("context 的 context 正文不能为空");
  const { phases, rawPhases } = parseContextPhases(context, {
    allowLegacyReview: allowLegacyReview || schema === "legacy/1",
  });
  if (schema === "legacy/1" && Object.keys(phases).length !== 3)
    throw new Error("context legacy/1 必须保留 upstream、overview、downstream 三段");
  // Phase and card errors stay anchored to authored lines. Metadata targets may
  // expand to many display citations, but never participate in this position scan.
  const phaseLines = {};
  for (let i = contextAt + 1; i < lines.length; i++) {
    const marker = /^(external_entry|upstream|overview|downstream|external_exit):\s*$/u.exec(lines[i]);
    if (!marker) continue;
    let start = i + 1;
    while (start < lines.length && !lines[start].trim()) start++;
    phaseLines[marker[1]] = start + 1;
  }
  const semantics = parseContextSemantics(phases, {
    legacyReview: allowLegacyReview || schema === "legacy/1",
    sourceCards,
    phaseLines,
  });
  const plainPhases = Object.fromEntries(
    Object.entries(phases)
      .filter(([key]) => !semantics?.[key])
      .map(([key, markdown]) => [key, parsePlainContextPhase(rawPhases[key] ?? markdown, key, sourceCards)]),
  );
  return validateContextModel(
    {
      source,
      range,
      ...symbols,
      symbol: symbols.primarySymbol,
      ...(schema ? { schema } : {}),
      references,
      // Keep the existing serialized phase projection only after parsing the
      // author's unchanged lines. It is presentation data, never a diagnostic input.
      phases: sourceBinding?.cards.length
        ? Object.fromEntries(
            Object.entries(phases).map(([key, value]) => [
              key,
              applyContextSourceBinding(value, { header: null, cards: sourceBinding.cards }),
            ]),
          )
        : phases,
      semantics,
      plainPhases,
    },
    { allowLegacyReview },
  );
}

/**
 * Validate domain shape and cross-field constraints before presentation.
 * This cannot prove preservation against an older revision: that comparison
 * belongs to the input/output evidence gate, not a self-certified model hash.
 */
export function validateContextModel(model, options = {}) {
  return validateContextStructure(model, options);
}
export function validateContextStructure(
  model,
  {
    allowLegacyReview = false,
    bodyText = (value) => value,
    titleText = (value) => value,
    noteText = (value) => value,
  } = {},
) {
  const fail = (message) => {
    throw new Error(`context 模型无效：${message}`);
  };
  const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const text = (value) => typeof value === "string" && value.trim().length > 0;
  if (!record(model) || !text(model.source)) fail("缺少 source");
  if (typeof model.range !== "string") fail("range 必须保留原始行范围文本");
  if (!Array.isArray(model.references)) fail("references 必须为数组");
  for (const reference of model.references) {
    if (!record(reference) || !text(reference.path)) fail("reference 缺少源码路径");
    if (!["before", "after"].includes(reference.side)) fail("reference 缺少有效快照侧");
    if (!Number.isSafeInteger(reference.start) || reference.start < 0) fail("reference 绝对起始行无效");
    if (!Array.isArray(reference.lines) || reference.lines.some((line) => typeof line !== "string"))
      fail("reference 源码行必须保留原文");
  }
  if (model.schema !== undefined && model.schema !== "legacy/1") fail("schema 无法识别");
  if (!record(model.phases)) fail("缺少 phases");
  const keys = Object.keys(model.phases);
  const full = CONTEXT_PHASES.map((phase) => phase.key);
  const legacy = ["upstream", "overview", "downstream"];
  const isLegacy = keys.length === 3 && legacy.every((key) => Object.hasOwn(model.phases, key));
  if (isLegacy) {
    if (!allowLegacyReview && model.schema !== "legacy/1" && !model.references.length)
      fail("三段模型仅可用于已绑定历史 review 或 legacy/1");
  } else if (keys.length !== full.length || !full.every((key) => Object.hasOwn(model.phases, key))) {
    fail("必须保留 external_entry、upstream、overview、downstream、external_exit 五段");
  }
  if (model.schema === "legacy/1" && !isLegacy) fail("legacy/1 必须保留原始三段");
  for (const key of keys) if (!text(model.phases[key])) fail(`${key} 正文不能为空`);
  if (typeof model.primarySymbol !== "string" || model.symbol !== model.primarySymbol)
    fail("主符号身份不一致");
  if (!Array.isArray(model.secondarySymbols) || model.secondarySymbols.some((value) => !text(value)))
    fail("次要符号无效");
  if (
    new Set(model.secondarySymbols).size !== model.secondarySymbols.length ||
    model.secondarySymbols.includes(model.primarySymbol)
  )
    fail("主次符号身份重复");
  const symbols = [...(model.primarySymbol ? [model.primarySymbol] : []), ...model.secondarySymbols];
  if (!Array.isArray(model.symbols) || JSON.stringify(model.symbols) !== JSON.stringify(symbols))
    fail("符号集合与主次符号不一致");
  if (!Array.isArray(model.symbolWarnings) || model.symbolWarnings.some((value) => typeof value !== "string"))
    fail("符号诊断必须保留");

  const checkSources = (sources) => {
    if (!Array.isArray(sources)) fail("卡片 sources 必须为数组");
    const locations = new Set();
    for (const source of sources) {
      if (
        !record(source) ||
        !CONTEXT_SOURCE_LOCATION_RE.test(source.location) ||
        typeof noteText(source.note) !== "string"
      )
        fail("卡片来源必须保留有效定位及说明");
      if (locations.has(source.location)) fail("同一卡片出现重复来源");
      locations.add(source.location);
    }
  };
  const checkBody = (item) => {
    if (!record(item) || !text(bodyText(item.body))) fail("卡片正文不能为空");
    checkSources(item.sources);
  };
  const checkCard = (item) => {
    checkBody(item);
    if (!text(titleText(item.title))) fail("卡片标题不能为空");
  };
  const semantics = model.semantics;
  if (semantics !== null && !record(semantics)) fail("semantics 必须为记录或 null");
  if (
    !isLegacy &&
    (semantics?.upstream || semantics?.downstream || semantics?.overview) &&
    (!semantics?.upstream || !semantics?.overview || !semantics?.downstream)
  )
    fail("结构化上下文必须同时保留 upstream、overview 和 downstream");
  for (const [key, semantic] of Object.entries(semantics ?? {})) {
    if (!keys.includes(key) || !record(semantic)) fail("结构化阶段没有对应的原文阶段");
    if (key === "overview") {
      if (semantic.type !== "overview") fail("overview 类型无效");
      checkBody(semantic);
      continue;
    }
    if (!CONTEXT_COLLECTION_TYPES.has(semantic.type)) fail("集合类型无效");
    if (semantic.type === "cases") {
      if (!["downstream", "external_exit"].includes(key)) fail("cases 只能用于出口阶段");
      if (!Array.isArray(semantic.cases) || semantic.cases.length < 2 || semantic.items !== null)
        fail("cases 必须保留至少两个分支");
      for (const item of semantic.cases) {
        checkCard(item);
        if (!CONTEXT_CASE_TYPES.has(item.type) || !text(item.label)) fail("case 类型或标签无效");
      }
    } else {
      if (!Array.isArray(semantic.items) || !semantic.items.length) fail("集合必须保留至少一个卡片");
      semantic.items.forEach(checkCard);
      if (semantic.cases != null) fail("非 cases 集合不能包含 cases");
    }
    if (semantic.common != null) {
      if (!["downstream", "external_exit"].includes(key)) fail("common 只能用于出口阶段");
      checkCard(semantic.common);
    }
  }
  for (const key of keys) {
    const directive = /^(sequence|facets|cases):/u.exec(model.phases[key])?.[1];
    if (directive && semantics?.[key]?.type !== directive) fail(`${key} 结构指令没有对应的领域集合`);
    if (model.plainPhases?.[key]) {
      if (semantics?.[key]) fail(`${key} 同时成为普通和结构化阶段`);
      checkBody(model.plainPhases[key]);
    }
  }
  if (model.plainPhases !== undefined) {
    if (!record(model.plainPhases)) fail("plainPhases 必须为记录");
    const expected = keys.filter((key) => !semantics?.[key]);
    if (
      Object.keys(model.plainPhases).length !== expected.length ||
      expected.some((key) => !Object.hasOwn(model.plainPhases, key))
    )
      fail("普通阶段模型与原文阶段不一致");
  }
  return model;
}

export function parsePlainContextPhase(markdown, key, sourceCards) {
  // Plain phases and structured cards share source metadata. Metadata is not
  // prose, including in older authoring files that place it after the paragraph.
  const lines = markdown.split("\n"),
    width = (line) => /^ */u.exec(line)[0].length;
  // Keep the first line until the common authoring indent is known. Dropping
  // it first makes a nested Markdown list look like a uniformly indented body.
  const bodyLines = lines.filter((line) => !isContextSourceLine(line));
  const meaningful = bodyLines.filter((line) => line.trim());
  const indent = meaningful.length ? Math.min(...meaningful.map(width)) : 0;
  const prose = bodyLines.map((line) => line.slice(Math.min(indent, width(line))));
  const node = contextNodeBody(
    [...lines.filter(isContextSourceLine).map((line) => line.trim()), ...prose],
    key,
    sourceCards,
  );
  return node;
}
