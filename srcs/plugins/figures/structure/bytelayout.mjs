import { parseInline } from "../../dsl/syntax/dsl-syntax.mjs";
import { dslSourceLines } from "../../dsl/syntax/dsl-source-lines.mjs";
import { validateProse, validateInlineItem } from "../../domain/domain-model-validation.mjs";

function blFail(line, message) {
  throw new Error(`bytelayout 第 ${line} 行${message}`);
}

function blSafeExpr(value, line, role) {
  const input = value.trim();
  // Preserve lexical-error precedence without retaining one record per token.
  if (/[^\s0-9A-Za-z_+\-*/(),]/u.test(input)) blFail(line, `的${role}不是安全表达式：${value}`);
  if (!input) blFail(line, `的${role}不能为空`);
  const number = /\d+/uy,
    identifier = /[A-Za-z_][A-Za-z0-9_]*/uy;
  let cursor = 0;
  const next = () => {
    while (cursor < input.length && /\s/u.test(input[cursor])) cursor++;
    if (cursor === input.length) return "";
    number.lastIndex = cursor;
    identifier.lastIndex = cursor;
    if (number.exec(input)) {
      cursor = number.lastIndex;
      return "number";
    }
    if (identifier.exec(input)) {
      cursor = identifier.lastIndex;
      return "identifier";
    }
    return input[cursor++];
  };
  const incomplete = () => blFail(line, `的${role}不是完整表达式：${value}`);
  // The grammar validates expression shape; it never evaluates values.
  // An ancestor cursor stack replaces recursive additive/primary calls.
  // A unary sign belongs to exactly one primary. A completed primary accepts
  // an operator, its closing delimiter or a function argument separator.
  const parents = [];
  let token = next(),
    operand = true;
  for (;;) {
    if (operand) {
      if (token === "+" || token === "-") token = next();
      if (token === "number" || token === "identifier") {
        const call = token === "identifier";
        token = next();
        if (call && token === "(") {
          parents.push("call");
          token = next();
          if (token === ")") blFail(line, `的${role}函数调用不能为空：${value}`);
        } else operand = false;
      } else if (token === "(") {
        parents.push("group");
        token = next();
      } else incomplete();
      continue;
    }
    if (token === "+" || token === "-" || token === "*" || token === "/") {
      operand = true;
      token = next();
    } else if (parents.length) {
      if (token === ")") {
        parents.pop();
        token = next();
      } else if (token === "," && parents.at(-1) === "call") {
        operand = true;
        token = next();
      } else incomplete();
    } else {
      if (token) blFail(line, `的${role}含有多余内容：${value}`);
      return input.replace(/\s/gu, "");
    }
  }
}

function blNumeric(value) {
  return /^\d+$/u.test(value) ? Number(value) : null;
}

function blInlineName(raw, line, role) {
  const head = raw.split(/\s+(?:=>|\/\/|@)/u, 1)[0].trim();
  if (!head) blFail(line, `的${role}不能为空`);
  return head;
}

/** Emit complete syntax records in source order. The frontier retains mode,
 * current parent identities and declaration flags, never prior fields, groups
 * or a whole source-line table. Global continuity and reference checks still
 * belong to the final model consumer before a product can be published. */
export function* parseBytelayoutRecords(body, meta = "", { signal } = {}) {
  const title = meta.trim();
  if (!title) throw new Error("bytelayout 的标题必须写在 fence info string 中");
  let mode,
    word = null,
    abi = false,
    afterTotal = false,
    group = -1,
    unit = -1,
    currentUnit = null,
    lastSpan;
  for (const entry of dslSourceLines(body)) {
    signal?.throwIfAborted();
    const { raw, line, span } = entry,
      text = raw.trim();
    lastSpan = span;
    if (!text) continue;
    if (/\[\/\//u.test(raw)) blFail(line, "仍使用旧式 [// ...] 注释；请改用 // 注释");
    if (!mode) {
      const match = /^mode\s+(bytes|bits|packed)$/u.exec(text);
      if (!match) blFail(line, "必须首先声明 mode bytes、mode bits 或 mode packed");
      mode = match[1];
      yield { kind: "header", title, mode };
      if (mode === "bytes")
        yield { kind: "group", ordinal: ++group, group: { label: "", line: 0, span: null } };
      continue;
    }
    if (text === ">") continue;
    if (text.startsWith("> ")) {
      yield { kind: "prose", text: text.slice(2), span };
      continue;
    }
    if (afterTotal) blFail(line, "位于 total 之后；total 后只允许 > 说明");
    let match;
    if ((match = /^total\s+(\S+)\s+(byte|bit)(?:\s+(.+))?$/u.exec(text))) {
      const expectedUnit = mode === "bits" ? "bit" : "byte";
      if (match[2] !== expectedUnit) blFail(line, `${mode} 模式的 total 单位必须是 ${expectedUnit}`);
      const totalDetail = (match[3] ?? "").trim();
      if (totalDetail && !/^(?:=>|\/\/|@)/u.test(totalDetail))
        blFail(line, "的 total 说明必须使用 =>、// 或 @来源");
      const totalExpr = blSafeExpr(match[1], line, "total"),
        totalUnit = match[2];
      yield {
        kind: "total",
        total: `${totalExpr} ${totalUnit}`,
        totalExpr,
        totalUnit,
        totalDetail,
        totalLine: line,
        totalSpan: span,
      };
      afterTotal = true;
      continue;
    }
    if (/^total\b/u.test(text)) blFail(line, "的 total 必须写成 total <表达式> byte 或 total <表达式> bit");
    if (/^mode\s+/u.test(text)) blFail(line, "重复声明 mode");
    if (mode === "bytes") {
      if (raw !== raw.trimStart()) blFail(line, "不允许缩进；bytes 字段必须显式写 field");
      if ((match = /^group\s+(.+)$/u.exec(text))) {
        yield { kind: "group", ordinal: ++group, group: { label: match[1].trim(), line, span } };
        continue;
      }
      if ((match = /^field\s+(\S+)\s+(\S+)\s+(.+)$/u.exec(text))) {
        const offset = blSafeExpr(match[1], line, "offset"),
          sizeExpr = blSafeExpr(match[2], line, "size");
        yield {
          kind: "field",
          parent: group,
          field: {
            line,
            offset,
            sizeExpr,
            offsetNumber: blNumeric(offset),
            sizeNumber: blNumeric(sizeExpr),
            raw: match[3],
            span,
          },
        };
        continue;
      }
      blFail(line, `无法识别：${text}`);
    }
    if (mode === "bits") {
      if (raw !== raw.trimStart()) blFail(line, "不允许缩进");
      if ((match = /^word\s+(\d+)\s+(msb-to-lsb|lsb-to-msb)$/u.exec(text))) {
        if (word !== null) blFail(line, "重复声明 word");
        word = Number(match[1]);
        yield { kind: "word", word, direction: match[2] };
        continue;
      }
      if ((match = /^(bits|reserved)\s+(\d+)(?:\.\.(\d+))?(?:\s+(.+))?$/u.exec(text))) {
        if (word === null) blFail(line, "必须先声明 word");
        const hi = Number(match[2]),
          lo = match[3] === undefined ? hi : Number(match[3]),
          rawLabel = (match[4] ?? (match[1] === "reserved" ? "预留" : "")).trim();
        if (!rawLabel) blFail(line, "的字段名不能为空");
        yield {
          kind: "bit",
          field: { line, kind: match[1], hi, lo, size: Math.abs(hi - lo) + 1, raw: rawLabel, span },
        };
        continue;
      }
      blFail(line, `无法识别：${text}`);
    }
    if (mode === "packed") {
      const indent = raw.length - raw.trimStart().length;
      if ((match = /^abi\s+(.+)$/u.exec(text))) {
        if (indent) blFail(line, "的 abi 不允许缩进");
        if (abi) blFail(line, "重复声明 abi");
        abi = true;
        yield { kind: "abi", text: match[1].trim() };
        continue;
      }
      if ((match = /^unit\s+(\d+)\s+(\d+)\s+(.+)$/u.exec(text))) {
        if (indent) blFail(line, "的 unit 不允许缩进");
        currentUnit = ++unit;
        yield {
          kind: "unit",
          ordinal: unit,
          unit: { line, offset: Number(match[1]), size: Number(match[2]), carrier: match[3].trim(), span },
        };
        continue;
      }
      if ((match = /^(part|padding)\s+(\d+)(?:\s+(.+))?$/u.exec(text))) {
        if (indent !== 2) blFail(line, "的 part/padding 必须在 unit 下缩进两个空格");
        if (currentUnit === null) blFail(line, "的 part/padding 前没有 unit");
        const rawLabel = (match[3] ?? (match[1] === "padding" ? "padding" : "")).trim();
        if (!rawLabel) blFail(line, "的 part 名不能为空");
        const name = match[1] === "part" ? blInlineName(rawLabel, line, "part 名") : "";
        if (name && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
          blFail(line, `的 part 名必须是单一标识符：${name}`);
        yield {
          kind: "part",
          parent: currentUnit,
          field: { line, kind: match[1], bits: Number(match[2]), name, raw: rawLabel, span },
        };
        continue;
      }
      if ((match = /^compose\s+([A-Za-z_][A-Za-z0-9_]*)\s+(\d+)\s+from\s+(.+)$/u.exec(text))) {
        if (indent) blFail(line, "的 compose 不允许缩进");
        const tail = match[3],
          marker = tail.search(/\s+(?==>|\/\/|@)/u),
          refText = (marker < 0 ? tail : tail.slice(0, marker)).trim(),
          detail = marker < 0 ? "" : tail.slice(marker).trim(),
          refs = refText.split(/\s+/u).filter(Boolean);
        if (!refs.length || refs.some((ref) => !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(ref)))
          blFail(line, "的 compose from 后必须列出 part 标识符");
        yield {
          kind: "compose",
          compose: { line, name: match[1], bits: Number(match[2]), refs, detail, span },
        };
        currentUnit = null;
        continue;
      }
      blFail(line, `无法识别：${text}`);
    }
  }
  if (!mode) throw new Error("bytelayout 不能为空");
  yield { kind: "end", span: { start: { line: 1, column: 1, offset: 0 }, end: lastSpan.end } };
}

/** Both public syntax and the formal IR consume this single record grammar.
 * The chosen label/prose adapter constructs only the model owned by its caller. */
export function consumeBytelayoutRecords(
  records,
  { label = parseInline, prose = (value) => value, compose = (value) => value } = {},
) {
  let model;
  for (const record of records) {
    if (record.kind === "header") {
      const { mode, title } = record;
      model = {
        mode,
        title,
        total: "",
        totalExpr: "",
        totalUnit: "",
        totalDetail: "",
        totalLine: 0,
        totalItem: label(""),
        totalSpan: null,
        proses: [],
        proseSpans: [],
        groups: mode === "bytes" ? [] : undefined,
        word: null,
        direction: "",
        abi: prose(""),
        bits: mode === "bits" ? [] : undefined,
        units: mode === "packed" ? [] : undefined,
        composes: mode === "packed" ? [] : undefined,
      };
    } else if (record.kind === "group") {
      model.groups.push({ ...record.group, label: prose(record.group.label), fields: [] });
    } else if (record.kind === "field") {
      model.groups.at(-1).fields.push({ ...record.field, item: label(record.field.raw) });
    } else if (record.kind === "bit") {
      model.bits.push({ ...record.field, item: label(record.field.raw) });
    } else if (record.kind === "word") {
      model.word = record.word;
      model.direction = record.direction;
    } else if (record.kind === "abi") {
      model.abi = prose(record.text);
    } else if (record.kind === "unit") {
      model.units.push({ ...record.unit, parts: [] });
    } else if (record.kind === "part") {
      model.units.at(-1).parts.push({ ...record.field, item: label(record.field.raw) });
    } else if (record.kind === "compose") {
      model.composes.push(compose({ ...record.compose, item: label(record.compose.detail) }));
    } else if (record.kind === "prose") {
      model.proses.push(record.text);
      model.proseSpans.push(record.span);
    } else if (record.kind === "total") {
      const { kind: _, ...total } = record;
      Object.assign(model, total, { totalItem: label(record.totalDetail) });
    } else model.span = record.span;
  }
  return model;
}

export function parseBytelayout(body, meta = "") {
  return validateBytelayoutModel(consumeBytelayoutRecords(parseBytelayoutRecords(body, meta)));
}

export function* bytelayoutFields(model) {
  if (model.mode === "bytes") for (const group of model.groups) yield* group.fields;
  else if (model.mode === "bits") yield* model.bits;
  else for (const unit of model.units) yield* unit.parts;
}

export function validateBytelayoutModel(ast) {
  return validateBytelayoutStructure(ast);
}
export function validateBytelayoutStructure(
  ast,
  { inline = validateInlineItem, text = (value) => (typeof value === "string" ? value : null) } = {},
) {
  const reject = (message) => blFail(1, `模型：${message}`);
  if (
    !ast ||
    !["bytes", "bits", "packed"].includes(ast.mode) ||
    typeof ast.title !== "string" ||
    !ast.title.trim()
  )
    reject("模式或标题无效");
  validateProse(ast.proses, reject);
  if (!ast.total) throw new Error("bytelayout 必须且只能声明一条 total");
  if (
    typeof ast.totalExpr !== "string" ||
    blSafeExpr(ast.totalExpr, ast.totalLine, "total") !== ast.totalExpr ||
    ast.totalUnit !== (ast.mode === "bits" ? "bit" : "byte") ||
    ast.total !== `${ast.totalExpr} ${ast.totalUnit}`
  )
    reject("total 表达式或单位不一致");
  inline(ast.totalItem, reject);
  if (typeof ast.totalDetail !== "string") reject("total 说明缺失");
  const field = (entry) => {
    if (!entry || typeof entry.raw !== "string" || !entry.raw.trim()) reject("字段文字缺失");
    inline(entry.item, reject);
  };
  if (ast.mode === "bytes") {
    if (!Array.isArray(ast.groups)) reject("缺少字节分组");
    for (const group of ast.groups) {
      if (!group || text(group.label, "prose") === null || !Array.isArray(group.fields))
        reject("字节分组无效");
      for (const entry of group.fields) {
        field(entry);
        for (const [expression, numeric] of [
          [entry.offset, entry.offsetNumber],
          [entry.sizeExpr, entry.sizeNumber],
        ]) {
          if (
            typeof expression !== "string" ||
            blSafeExpr(expression, entry.line, "字段") !== expression ||
            blNumeric(expression) !== numeric
          )
            reject("字段表达式与数值不一致");
        }
      }
    }
  } else if (ast.mode === "bits") {
    if (!Array.isArray(ast.bits) || !["msb-to-lsb", "lsb-to-msb"].includes(ast.direction))
      reject("逻辑位段或方向无效");
    for (const entry of ast.bits) {
      field(entry);
      if (
        !["bits", "reserved"].includes(entry.kind) ||
        !Number.isInteger(entry.hi) ||
        !Number.isInteger(entry.lo) ||
        entry.size !== Math.abs(entry.hi - entry.lo) + 1
      )
        reject("逻辑位段宽度或种类无效");
    }
  } else {
    if (text(ast.abi, "prose") === null || !Array.isArray(ast.units) || !Array.isArray(ast.composes))
      reject("ABI、存储单元或组合记录缺失");
    for (const unit of ast.units) {
      if (
        !unit ||
        !Number.isInteger(unit.offset) ||
        unit.offset < 0 ||
        !Number.isInteger(unit.size) ||
        unit.size <= 0 ||
        typeof unit.carrier !== "string" ||
        !unit.carrier ||
        !Array.isArray(unit.parts)
      )
        reject("存储单元无效");
      for (const part of unit.parts) {
        field(part);
        if (
          !["part", "padding"].includes(part.kind) ||
          !Number.isInteger(part.bits) ||
          part.bits <= 0 ||
          (part.kind === "part" ? !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(part.name) : part.name !== "")
        )
          reject("part/padding 无效");
      }
    }
    for (const compose of ast.composes) {
      if (
        !compose ||
        typeof compose.name !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(compose.name) ||
        !Number.isInteger(compose.bits) ||
        compose.bits <= 0 ||
        !Array.isArray(compose.refs) ||
        !compose.refs.length ||
        compose.refs.some((ref) => typeof ref !== "string") ||
        typeof compose.detail !== "string"
      )
        reject("逻辑重组无效");
      inline(compose.item, reject);
    }
  }
  return validateBytelayout(ast, text);
}

function* bytelayoutBitOrder(bits, reverse = false) {
  for (let index = 0; index < bits.length; index++) yield bits[reverse ? bits.length - 1 - index : index];
}

function validateBytelayout(ast, text) {
  if (!ast.total) throw new Error("bytelayout 必须且只能声明一条 total");
  if (ast.mode === "bytes") {
    if (!ast.groups.some((group) => group.fields.length))
      throw new Error("bytelayout bytes 至少需要一个 field");
    const empty = ast.groups.find((group) => text(group.label, "prose") && !group.fields.length);
    if (empty) blFail(empty.line, `的 group 没有字段：${empty.label}`);
    let expected = null;
    let whollyNumeric = true;
    let first;
    for (const field of bytelayoutFields(ast)) {
      first ??= field;
      if (field.sizeNumber !== null && field.sizeNumber <= 0) blFail(field.line, "的字段长度必须大于零");
      if (field.offsetNumber === null || field.sizeNumber === null) {
        whollyNumeric = false;
        expected = null;
        continue;
      }
      if (expected !== null && field.offsetNumber !== expected) {
        blFail(
          field.line,
          field.offsetNumber < expected
            ? `与前一字段重叠：期望从 ${expected} 开始，实际为 ${field.offsetNumber}`
            : `与前一字段之间存在未声明空洞：期望从 ${expected} 开始，实际为 ${field.offsetNumber}`,
        );
      }
      expected = field.offsetNumber + field.sizeNumber;
    }
    const total = blNumeric(ast.totalExpr);
    if (whollyNumeric && total !== null) {
      if (first.offsetNumber !== 0) blFail(first.line, "的第一个数字字段必须从 0 开始");
      if (expected !== total)
        blFail(ast.totalLine, `与字段末端不一致：字段到 ${expected}B，total 为 ${total}B`);
    }
    return ast;
  }
  if (ast.mode === "bits") {
    if (!Number.isInteger(ast.word) || ast.word <= 0) throw new Error("bytelayout bits 必须声明正整数 word");
    if (!ast.bits.length) throw new Error("bytelayout bits 至少需要一个 bits 或 reserved");
    const ascending = ast.direction === "lsb-to-msb";
    let ordered = true;
    for (let index = 1; index < ast.bits.length; index++) {
      const previous = ast.bits[index - 1].lo,
        current = ast.bits[index].lo;
      if (ascending ? current <= previous : current >= previous) {
        ordered = false;
        break;
      }
    }
    // Legal declarations already carry their axis order. Keep the original
    // stable sort for other inputs, including ties, so diagnostic precedence
    // and source locations stay unchanged without a full valid-input copy.
    const expectedRanges = ordered
      ? bytelayoutBitOrder(ast.bits, !ascending)
      : [...ast.bits].sort((a, b) => a.lo - b.lo);
    let cursor = 0;
    for (const field of expectedRanges) {
      if (field.hi < field.lo) blFail(field.line, "的范围必须写成高位..低位");
      if (field.lo < 0 || field.hi >= ast.word) blFail(field.line, `超出 ${ast.word} bit word`);
      if (field.lo !== cursor)
        blFail(
          field.line,
          field.lo < cursor ? "与其他位段重叠" : `前面存在未声明空洞 bit ${cursor}..${field.lo - 1}`,
        );
      cursor = field.hi + 1;
    }
    if (cursor !== ast.word)
      blFail(ast.bits.at(-1).line, `未覆盖 bit ${cursor}..${ast.word - 1}；请显式声明 reserved`);
    let previous;
    for (const field of bytelayoutBitOrder(ast.bits, ascending)) {
      if (previous && previous.lo - 1 !== field.hi)
        blFail(field.line, `不符合 ${ast.direction} 的连续声明顺序`);
      previous = field;
    }
    const total = blNumeric(ast.totalExpr);
    if (total === null) blFail(ast.totalLine, "的 bits total 必须是确定 bit 数");
    if (total !== ast.word) blFail(ast.totalLine, `应等于 word ${ast.word} bit`);
    return ast;
  }
  if (!text(ast.abi, "prose")) throw new Error("bytelayout packed 必须声明 abi");
  if (!ast.units.length) throw new Error("bytelayout packed 至少需要一个 unit");
  const partMap = new Map();
  let expectedOffset = 0;
  for (const unit of ast.units) {
    if (unit.size <= 0) blFail(unit.line, "的 unit 大小必须大于零");
    if (unit.offset !== expectedOffset)
      blFail(
        unit.line,
        unit.offset < expectedOffset
          ? "与前一 unit 重叠"
          : `前面存在未声明字节空洞，期望 offset ${expectedOffset}`,
      );
    expectedOffset = unit.offset + unit.size;
    const used = unit.parts.reduce((sum, part) => sum + part.bits, 0);
    if (used !== unit.size * 8)
      blFail(unit.line, `内部 part/padding 合计 ${used} bit，不等于 ${unit.size * 8} bit`);
    for (const part of unit.parts) {
      if (part.bits <= 0) blFail(part.line, "的位宽必须大于零");
      if (part.kind !== "part") continue;
      if (partMap.has(part.name)) blFail(part.line, `重复声明 part：${part.name}`);
      partMap.set(part.name, part);
    }
  }
  const composeNames = new Set();
  for (const compose of ast.composes) {
    if (composeNames.has(compose.name)) blFail(compose.line, `重复声明 compose：${compose.name}`);
    composeNames.add(compose.name);
    const unique = new Set(compose.refs);
    if (unique.size !== compose.refs.length) blFail(compose.line, "重复引用同一个 part");
    let width = 0;
    for (const ref of compose.refs) {
      const part = partMap.get(ref);
      if (!part) blFail(compose.line, `引用了不存在的 part：${ref}`);
      width += part.bits;
    }
    if (width !== compose.bits)
      blFail(compose.line, `引用 part 合计 ${width} bit，不等于声明的 ${compose.bits} bit`);
  }
  const total = blNumeric(ast.totalExpr);
  if (total === null) blFail(ast.totalLine, "的 packed total 必须是确定字节数");
  if (total !== expectedOffset)
    blFail(ast.totalLine, `与 unit 末端不一致：unit 到 ${expectedOffset}B，total 为 ${total}B`);
  return ast;
}
