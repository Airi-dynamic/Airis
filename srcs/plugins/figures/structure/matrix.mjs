import { protectDslInlineCode } from "../../dsl/syntax/dsl-code-spans.mjs";
import { dslSourceLines } from "../../dsl/syntax/dsl-source-lines.mjs";

function splitMatrixColumns(value, line, fail, context) {
  // Use the same exact-length CommonMark spans as all other DSL surfaces.
  // A literal backtick or pipe inside a double-backtick span is not syntax.
  const protectedCode = protectDslInlineCode(value);
  const parts = protectedCode.text.split("|");
  for (const part of parts) {
    if (/^`{2,}$/u.test(part.trim())) fail(line, `的${context}含有空行内代码`);
    if (/(?<!\\)`/u.test(part)) fail(line, `的${context}含有未闭合的行内代码；请补全反引号`);
  }
  return parts.map((part) => protectedCode.restore(part.trim()));
}

/** Finalized rows are shared by the public syntax model and the compiler's
 * domain producer. Only the current row and column completeness are retained;
 * consumers publish their root after the final end record, never mid-parse. */
export function* parseMatrixRecords(body, meta, { signal } = {}) {
  const title = String(meta ?? "").trim();
  if (!title) throw new Error("table fence 必须在 info string 中声明标题");
  if (title.includes("\n")) throw new Error("table 标题必须位于单行 info string");

  let corner = "";
  let cols = [];
  let cornerSpan = null,
    currentSpan = null,
    start = null,
    lineNumber = 0,
    rowCount = 0;
  let current = null;
  let proseStarted = false;

  const fail = (line, message) => {
    const error = new Error(`table 第 ${line} 行${message}`);
    error.dslLine = line;
    throw error;
  };
  const finishRow = (line) => {
    if (!current) return;
    const missing = current.populated.indexOf(false);
    if (missing >= 0) fail(line, `的 row「${current.head}」缺少第 ${missing + 1} 个数据格；空值请显式写—`);
    const { populated: _, ...row } = current;
    current = null;
    rowCount++;
    return { kind: "row", row };
  };

  for (const source of dslSourceLines(body)) {
    signal?.throwIfAborted();
    const { raw, span } = source;
    lineNumber = source.line;
    start ??= span.start;
    currentSpan = span;
    if (raw.includes("\t")) fail(lineNumber, "不允许 Tab；row 续行固定缩进两个空格");
    if (!raw.trim()) continue;
    const line = raw.trim();

    let match;

    if (raw.startsWith(">")) {
      const row = finishRow(lineNumber);
      if (row) yield row;
      if (!/^>\s(?:.*)$/u.test(raw) && raw !== ">") fail(lineNumber, "的尾注必须写为 `> 文本`");
      proseStarted = true;
      if (raw !== ">") yield { kind: "prose", text: raw.slice(2), span };

      continue;
    }
    if (proseStarted) fail(lineNumber, "位于尾注之后；尾注必须放在所有数据行之后");

    if ((match = /^corner\s+(.+)$/u.exec(raw))) {
      const row = finishRow(lineNumber);
      if (row) yield row;
      if (corner) fail(lineNumber, "重复声明 corner");
      if (cols.length || rowCount) fail(lineNumber, "的 corner 必须位于 cols 与 row 之前");
      corner = match[1].trim();
      cornerSpan = span;
      const cornerParts = splitMatrixColumns(corner, lineNumber, fail, "corner");

      if (!corner || cornerParts.length !== 1)
        fail(lineNumber, "的 corner 必须是单个非空行头标题；结构分隔符 `|` 只能出现在行内代码中");
      continue;
    }
    if ((match = /^cols\s+(.+)$/u.exec(raw))) {
      const row = finishRow(lineNumber);
      if (row) yield row;
      if (!corner) fail(lineNumber, "在 cols 前缺少非空 corner");
      if (cols.length) fail(lineNumber, "重复声明 cols");
      cols = splitMatrixColumns(match[1], lineNumber, fail, "cols");
      if (cols.some((part) => !part)) fail(lineNumber, "的 cols 包含空列头");
      yield { kind: "header", title, corner, cols, locations: { corner: cornerSpan, cols: span } };
      continue;
    }
    if ((match = /^row\s+(.+)$/u.exec(raw))) {
      const row = finishRow(lineNumber);
      if (row) yield row;
      if (!cols.length) fail(lineNumber, "的 row 必须位于 corner / cols 之后");
      const parts = splitMatrixColumns(match[1], lineNumber, fail, "row");
      const head = parts.shift();
      if (!head) fail(lineNumber, "的 row 行头不能为空");
      current = {
        head,
        populated: cols.map(() => false),
        bands: [],
        bandSpans: [],
        line: lineNumber,
        span,
      };
      if (parts.length && parts.length !== cols.length) {
        fail(lineNumber, `的 row 应提供 ${cols.length} 个数据格，实际 ${parts.length} 个`);
      }
      if (parts.some(Boolean)) {
        current.bands.push(parts);
        current.bandSpans.push(span);
      }
      parts.forEach((part, index) => {
        if (part) current.populated[index] = true;
      });
      continue;
    }
    if (/^ {2}\S/u.test(raw)) {
      if (!current) fail(lineNumber, "的缩进内容前没有 row");
      if (/^ {3,}/u.test(raw)) fail(lineNumber, "的 row 续行必须恰好缩进两个空格");
      const parts = splitMatrixColumns(raw.slice(2), lineNumber, fail, "row 续行");
      if (parts.length !== cols.length) {
        fail(lineNumber, `的 row 续行应提供 ${cols.length} 个数据格，实际 ${parts.length} 个`);
      }
      if (parts.every((part) => !part)) fail(lineNumber, "的 row 续行不能全为空格");
      current.bands.push(parts);
      current.bandSpans.push(span);
      current.span = { start: current.span.start, end: span.end };
      parts.forEach((part, index) => {
        if (part) current.populated[index] = true;
      });
      continue;
    }
    if (/^\s/u.test(raw)) fail(lineNumber, "存在非法缩进；只允许 row 续行使用两个空格");
    fail(lineNumber, `无法识别：${line}`);
  }

  const row = finishRow(lineNumber + 1);
  if (row) yield row;
  if (!corner) throw new Error("table 需要非空 corner 声明行头标题");
  if (!cols.length) throw new Error("table 需要 cols 声明数据列头");
  if (rowCount < 2) throw new Error("table 至少需要两个 row；单对象说明应使用正文或重新选择对比维度");
  yield { kind: "end", title, count: rowCount, span: { start, end: currentSpan.end } };
}

export function parseMatrix(body, meta) {
  const rows = [],
    proses = [],
    locations = { corner: null, cols: null, prose: [] };
  let header, span;
  for (const record of parseMatrixRecords(body, meta)) {
    if (record.kind === "header") {
      header = record;
      Object.assign(locations, record.locations);
    } else if (record.kind === "row") {
      const row = record.row;
      rows.push({
        ...row,
        cells: header.cols.map((_, column) => row.bands.map((band) => band[column]).filter(Boolean)),
      });
    } else if (record.kind === "prose") {
      proses.push(record.text);
      locations.prose.push(record.span);
    } else span = record.span;
  }
  return validateMatrixModel({
    title: header.title,
    corner: header.corner,
    cols: header.cols,
    rows,
    proses,
    span,
    locations,
  });
}

/** Check semantic alignment independently of layout or HTML generation. */
export function validateMatrixModel(model) {
  const fail = (message, line = 1) => {
    const error = new Error(`table 第 ${line} 行：${message}`);
    error.dslLine = line;
    throw error;
  };
  if (!model || typeof model.title !== "string" || !model.title.trim()) fail("缺少标题");
  if (typeof model.corner !== "string" || !model.corner.trim()) fail("缺少 corner");
  if (
    !Array.isArray(model.cols) ||
    model.cols.length < 1 ||
    model.cols.some((column) => typeof column !== "string" || !column.trim())
  )
    fail("cols 必须包含至少两个非空列头");
  if (!Array.isArray(model.rows) || model.rows.length < 2) fail("至少需要两个 row");
  for (const row of model.rows) {
    if (typeof row.head !== "string" || !row.head.trim()) fail("row 行头不能为空", row.line);
    if (!Array.isArray(row.bands) || !row.bands.length) fail("row 缺少数据带", row.line);
    for (const band of row.bands) {
      if (
        !Array.isArray(band) ||
        band.length !== model.cols.length ||
        band.some((value) => typeof value !== "string")
      )
        fail("数据带列数或内容无效", row.line);
      if (band.every((value) => !value)) fail("数据带不能全部为空", row.line);
    }
    if (!Array.isArray(row.cells) || row.cells.length !== model.cols.length)
      fail("数据格数量与列数不一致", row.line);
    for (let column = 0; column < model.cols.length; column++) {
      const values = row.bands.map((band) => band[column]).filter(Boolean);
      if (!values.length) fail(`缺少第 ${column + 1} 个数据格；空值请显式写—`, row.line);
      if (JSON.stringify(values) !== JSON.stringify(row.cells[column]))
        fail("数据格与原始数据带不一致", row.line);
    }
  }
  if (!Array.isArray(model.proses) || model.proses.some((value) => typeof value !== "string"))
    fail("尾注必须保留文本");
  return model;
}
