import { createDslSourceMap } from "../../dsl/syntax/dsl-model-source.mjs";

const NUMBER_SOURCE = "[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)";
const ITEM_RE = new RegExp(`^(edge|mark)\\s+(${NUMBER_SOURCE})\\s+(.+)$`, "u");
const SPAN_RE = new RegExp(`^span\\s+(${NUMBER_SOURCE})\\s+(${NUMBER_SOURCE})\\s+(.+)$`, "u");

export class GaugeSyntaxError extends Error {
  constructor(message, dslLine = 1) {
    super(`scale DSL 第 ${dslLine} 行：${message}`);
    this.name = "GaugeSyntaxError";
    this.dslLine = dslLine;
  }
}

const fail = (message, line) => {
  throw new GaugeSyntaxError(message, line);
};

/**
 * Gauge 只表达一个真实数值域上的边界、游标和区间。强制作者显式声明
 * domain/scale，是为了禁止把真实秒数、容量或编码先手算成 0..100 的旧写法。
 */
export function parseGauge(body, meta = "") {
  const title = String(meta).trim();
  if (!title) fail("标题必须写在 fence info string 中，例如 ```scale 副本检查进度", 1);
  if (/\r|\n/u.test(title)) fail("标题只能占一行", 1);

  const source = createDslSourceMap(body);
  const locations = { axis: null, domain: null, scale: null, prose: [] };
  const lines = String(body).split(/\r?\n/u);
  let axis = "";
  let domain = null;
  let scale = "";
  let phase = "axis";
  let proseStarted = false;
  const items = [];
  const spans = [];
  const prose = [];

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index];
    const lineNumber = index + 1;
    if (!raw.trim()) continue;
    if (raw.includes("\t")) fail("禁止 Tab；指令必须顶格，尾注层级使用每级两个空格", lineNumber);
    if (/^\s/u.test(raw)) fail("指令必须顶格书写", lineNumber);
    const line = raw.trimEnd();

    if (line.startsWith(">")) {
      if (!/^>\s+\S/u.test(line)) fail("尾注必须写为 `> 文本`", lineNumber);
      if (phase !== "items" || !items.length) fail("尾注只能位于所有 edge/mark/span 之后", lineNumber);
      proseStarted = true;
      prose.push(line.slice(2));
      locations.prose.push(source.lineSpan(index));

      continue;
    }
    if (proseStarted) fail("尾注之后不能再声明图元", lineNumber);

    if (phase === "axis") {
      const match = /^axis\s+(.+)$/u.exec(line);
      if (!match) fail("第一条指令必须是 `axis <轴说明>`", lineNumber);
      axis = match[1].trim();
      locations.axis = source.lineSpan(index);

      phase = "domain";
      continue;
    }
    if (phase === "domain") {
      const match = new RegExp(`^domain\\s+(${NUMBER_SOURCE})\\s+(${NUMBER_SOURCE})$`, "u").exec(line);
      if (!match) fail("axis 之后必须紧接 `domain <min> <max>`", lineNumber);
      const min = Number(match[1]);
      const max = Number(match[2]);
      if (!(max > min)) fail("domain 上界必须大于下界", lineNumber);
      domain = { min, max, minText: match[1], maxText: match[2] };
      locations.domain = source.lineSpan(index);
      phase = "scale";
      continue;
    }
    if (phase === "scale") {
      const match = /^scale\s+(linear|log)$/u.exec(line);
      if (!match) fail("domain 之后必须紧接 `scale linear|log`", lineNumber);
      scale = match[1];
      locations.scale = source.lineSpan(index);
      phase = "items";
      continue;
    }

    let important = false;
    let statement = line;
    if (statement.startsWith("! ")) {
      important = true;
      statement = statement.slice(2).trim();
    }
    if (/^(?:axis|domain|scale)\b/u.test(statement)) {
      fail("axis/domain/scale 各只能声明一次，且必须位于图元之前", lineNumber);
    }

    let match = ITEM_RE.exec(statement);
    if (match) {
      const value = Number(match[2]);
      const label = match[3].trim();
      if (label.startsWith("! ") || label === "!")
        fail("重点标记 `!` 必须放在整条 edge/mark 之前", lineNumber);
      items.push({
        kind: match[1],
        value,
        valueText: match[2],
        label,
        important,
        line: lineNumber,
        span: source.lineSpan(index),
      });

      continue;
    }
    match = SPAN_RE.exec(statement);
    if (match) {
      const start = Number(match[1]);
      const end = Number(match[2]);
      if (!(end > start)) fail("span 必须从较小真实值写到较大真实值，不会自动倒置", lineNumber);
      const label = match[3].trim();
      if (label.startsWith("! ") || label === "!") fail("重点标记 `!` 必须放在整条 span 之前", lineNumber);
      spans.push({
        start,
        end,
        startText: match[1],
        endText: match[2],
        label,
        important,
        line: lineNumber,
        span: source.lineSpan(index),
      });

      continue;
    }
    fail("无法识别的指令；只允许 edge、mark、span 和块尾 `> ` 说明", lineNumber);
  }

  return validateGaugeModel({
    title,
    axis,
    domain,
    scale,
    items,
    spans,
    prose,
    span: source.span,
    locations,
  });
}

/** Numeric meaning is checked before layout projection (linear or log). */
export function validateGaugeGeometry(model) {
  if (!model || typeof model.title !== "string" || !model.title.trim()) fail("缺少标题", 1);
  const { domain, scale, items, spans, prose } = model;
  if (!domain) fail("缺少 domain", 1);
  if (!scale) fail("缺少 scale", 1);
  if (!["linear", "log"].includes(scale)) fail("无效 scale", 1);
  if (!Number.isFinite(domain.min) || !Number.isFinite(domain.max) || domain.max <= domain.min)
    fail("domain 必须为递增有限数值域", 1);
  const matchesValue = (text, value) =>
    typeof text === "string" && text.trim() !== "" && Number(text) === value;
  if (!matchesValue(domain.minText, domain.min) || !matchesValue(domain.maxText, domain.max))
    fail("domain 数值与显示文本不一致", 1);
  if (!Array.isArray(items) || !Array.isArray(spans)) fail("图元必须为数组", 1);
  if (!Array.isArray(prose) || prose.some((value) => typeof value !== "string")) fail("尾注必须保留文本", 1);
  if (!items.length) fail("至少需要一个 edge 和一个 mark", 1);
  if (!items.some((item) => item.kind === "mark")) fail("至少需要一个 mark 表达当前位置或观测样本", 1);
  for (const item of items) {
    if (!["mark", "edge"].includes(item.kind) || !Number.isFinite(item.value))
      fail("图元种类、数值或标签无效", item.origin?.range?.start.line ?? item.line);
    if (!matchesValue(item.valueText, item.value))
      fail("图元数值与显示文本不一致", item.origin?.range?.start.line ?? item.line);
    if (item.value < domain.min || item.value > domain.max) {
      fail(
        `${item.kind} 真实值 ${item.valueText} 超出 domain ${domain.minText}..${domain.maxText}`,
        item.origin?.range?.start.line ?? item.line,
      );
    }
  }
  for (const span of spans) {
    if (!Number.isFinite(span.start) || !Number.isFinite(span.end) || span.end <= span.start)
      fail("span 必须为有标签的递增有限区间", span.origin?.range?.start.line ?? span.line);
    if (!matchesValue(span.startText, span.start) || !matchesValue(span.endText, span.end))
      fail("span 数值与显示文本不一致", span.origin?.range?.start.line ?? span.line);
    if (span.start < domain.min || span.end > domain.max) {
      fail(
        `span ${span.startText}..${span.endText} 超出 domain ${domain.minText}..${domain.maxText}`,
        span.origin?.range?.start.line ?? span.line,
      );
    }
  }
  if (!items.some((item) => item.kind === "edge" && item.value === domain.min)) {
    fail(`需要 edge ${domain.minText} 显式标明 domain 左端`, 1);
  }
  if (!items.some((item) => item.kind === "edge" && item.value === domain.max)) {
    fail(`需要 edge ${domain.maxText} 显式标明 domain 右端`, 1);
  }

  return model;
}

/** Raw syntax callers retain their string contract; normalized models reuse
 * the same numeric constraints without recovering labels from generated HTML. */
export function validateGaugeModel(model) {
  validateGaugeGeometry(model);
  if (typeof model.axis !== "string" || !model.axis) fail("缺少 axis", 1);
  for (const item of [...model.items, ...model.spans])
    if (typeof item.label !== "string" || !item.label.trim())
      fail("图元标签无效", item.origin?.range?.start.line ?? item.line);
  return model;
}
