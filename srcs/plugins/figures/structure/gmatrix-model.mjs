/** gmatrix syntax and domain invariants; no presentation dependencies. */
import { addDslAnnotation, createDslAnnotations } from "../../dsl/syntax/dsl-annotation-model.mjs";
import { protectDslInlineCode } from "../../dsl/syntax/dsl-code-spans.mjs";
import { createDslSourceMap } from "../../dsl/syntax/dsl-model-source.mjs";
import { validateAnnotations, validateProse } from "../../domain/domain-model-validation.mjs";

const GM_ID_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;

const GM_OPERATOR_RE = /^(?:·|×|=|\+|−|-|→)$/u;

const GM_SHAPE_TERM_RE = /^(?:\d+|[A-Za-z_][A-Za-z0-9_]*|\([A-Za-z0-9_+\-*/]+\))$/u;

function gmatrixIndent(raw, line) {
  const leading = /^[\t ]*/u.exec(raw)?.[0] ?? "";
  if (leading.includes("\t")) throw new Error(`mathmatrix 第 ${line} 行不能使用 Tab 缩进`);
  return leading.length;
}

function parseGmatrixShape(value, line) {
  const match = /^(.+?)\s*[×xX]\s*(.+)$/u.exec(value.trim());
  if (!match) throw new Error(`mathmatrix 第 ${line} 行的 shape 必须写成 rows×cols`);
  const rows = match[1].replaceAll(" ", "");
  const cols = match[2].replaceAll(" ", "");
  if (!GM_SHAPE_TERM_RE.test(rows) || !GM_SHAPE_TERM_RE.test(cols)) {
    throw new Error(`mathmatrix 第 ${line} 行的 shape 只允许整数、标识符或括号算式，收到：${value}`);
  }
  return {
    text: `${rows}×${cols}`,
    numericRows: /^\d+$/u.test(rows) ? Number(rows) : null,
    numericCols: /^\d+$/u.test(cols) ? Number(cols) : null,
  };
}

export function parseGmatrix(body, meta = "") {
  const title = meta.trim();
  if (!title) throw new Error("mathmatrix 标题必填，必须写在 fence 的 info string 中");
  const source = createDslSourceMap(body);
  const ast = { title, flow: [], proses: [], span: source.span };
  const ids = new Set();
  let matrix = null;
  let row = null;
  let proseStarted = false;

  for (const [index, raw] of body.split("\n").entries()) {
    const lineNo = index + 1;
    if (!raw.trim()) continue;
    const indent = gmatrixIndent(raw, lineNo);
    const line = raw.slice(indent).trimEnd();

    if (indent === 0 && line.startsWith(">")) {
      if (ast.flow.at(-1)?.kind === "op") throw new Error(`mathmatrix 第 ${lineNo} 行前的 op 缺少右侧矩阵`);
      proseStarted = true;
      matrix = null;
      row = null;
      if (line === ">") ast.proses.push("");
      else if (line.startsWith("> ")) ast.proses.push(line.slice(2));
      else throw new Error(`mathmatrix 第 ${lineNo} 行的尾注必须以 \`> \` 开始`);

      continue;
    }
    if (proseStarted) throw new Error(`mathmatrix 第 ${lineNo} 行不能在尾注之后继续声明矩阵关系`);

    if (indent === 0) {
      let match;
      if ((match = /^mat\s+(\S+)\s+(\S+(?:\s*[×xX]\s*\S+)?):\s*(.+)$/u.exec(line))) {
        if (ast.flow.length && ast.flow.at(-1)?.kind !== "op") {
          throw new Error(`mathmatrix 第 ${lineNo} 行的两个 mat 之间必须声明 op`);
        }
        const id = match[1];
        if (!GM_ID_RE.test(id)) throw new Error(`mathmatrix 第 ${lineNo} 行的矩阵 ID 非法：${id}`);
        if (ids.has(id)) throw new Error(`mathmatrix 第 ${lineNo} 行重复声明了矩阵 ID：${id}`);
        ids.add(id);
        const label = match[3].trim();

        if (!label) throw new Error(`mathmatrix 第 ${lineNo} 行的矩阵显示名不能为空`);
        matrix = {
          kind: "mat",
          id,
          label,
          shape: parseGmatrixShape(match[2], lineNo),
          rows: [],
          annotations: createDslAnnotations(),
          rowStarted: false,
          line: lineNo,
          span: source.lineSpan(index),
        };
        ast.flow.push(matrix);
        row = null;
        continue;
      }
      if ((match = /^op\s+(.+)$/u.exec(line))) {
        const glyph = match[1].trim();
        if (!GM_OPERATOR_RE.test(glyph)) {
          throw new Error(`mathmatrix 第 ${lineNo} 行不支持运算符：${glyph}`);
        }
        if (!ast.flow.length || ast.flow.at(-1)?.kind !== "mat") {
          throw new Error(`mathmatrix 第 ${lineNo} 行的 op 必须位于两个矩阵之间`);
        }
        ast.flow.push({ kind: "op", glyph, line: lineNo, span: source.lineSpan(index) });
        matrix = null;
        row = null;
        continue;
      }
      throw new Error(`mathmatrix 第 ${lineNo} 行无法识别：${line}`);
    }

    if (!matrix) throw new Error(`mathmatrix 第 ${lineNo} 行的缩进内容必须属于前一个 mat`);
    if (indent === 2 && /^@(source|note):/u.test(line)) {
      if (matrix.rowStarted) throw new Error(`mathmatrix 第 ${lineNo} 行的矩阵属性必须位于首个 row 之前`);
      const match = /^@(source|note):\s*(.*)$/du.exec(line);
      addDslAnnotation(matrix.annotations, match[1], match[2], lineNo, "mathmatrix");

      continue;
    }
    if (indent === 2) {
      const match = /^(!\s+)?row\s+(.+)$/u.exec(line);
      if (!match) throw new Error(`mathmatrix 第 ${lineNo} 行只允许 row 或矩阵属性`);
      const protectedCode = protectDslInlineCode(match[2]);
      if (protectedCode.text.includes("//")) {
        throw new Error(`mathmatrix 第 ${lineNo} 行不再接受 // 行注；常显行含义请使用 =>，详情请使用 @note`);
      }
      const parts = protectedCode.text.split(/\s+=>\s+/u);
      if (protectedCode.text.includes("=>") && parts.length === 1) {
        throw new Error(`mathmatrix 第 ${lineNo} 行的 => 两侧必须留有空格`);
      }
      if (parts.length > 2) throw new Error(`mathmatrix 第 ${lineNo} 行只能包含一个 => 行含义`);
      const cells = parts[0].split("|").map((cell) => protectedCode.restore(cell.trim()));
      if (cells.some((cell) => !cell)) throw new Error(`mathmatrix 第 ${lineNo} 行含有空矩阵元素`);
      row = {
        cells,
        meaning: protectedCode.restore((parts[1] ?? "").trim()),
        hot: Boolean(match[1]),
        annotations: createDslAnnotations(),
        line: lineNo,
        span: source.lineSpan(index),
      };

      matrix.rows.push(row);
      matrix.rowStarted = true;
      continue;
    }
    if (indent === 4 && row && /^@(source|note):/u.test(line)) {
      const match = /^@(source|note):\s*(.*)$/du.exec(line);
      addDslAnnotation(row.annotations, match[1], match[2], lineNo, "mathmatrix");

      continue;
    }
    throw new Error(`mathmatrix 第 ${lineNo} 行缩进非法；row 使用两个空格，row 属性使用四个空格`);
  }

  if (!ast.flow.length) throw new Error("mathmatrix 至少需要一个 mat");
  if (ast.flow.at(-1)?.kind === "op") throw new Error("mathmatrix 不能以 op 结束");
  for (const item of ast.flow) {
    if (item.kind !== "mat") continue;
    if (!item.rows.length) throw new Error(`mathmatrix 的矩阵 ${item.id} 至少需要一个 row`);
    const columns = item.rows[0].cells.length;
    const ragged = item.rows.find((candidate) => candidate.cells.length !== columns);
    if (ragged) throw new Error(`mathmatrix 第 ${ragged.line} 行与矩阵 ${item.id} 的 ${columns} 列不一致`);
    if (item.shape.numericRows !== null && item.shape.numericRows !== item.rows.length) {
      throw new Error(
        `mathmatrix 的矩阵 ${item.id} 声明 ${item.shape.numericRows} 行，实际为 ${item.rows.length} 行`,
      );
    }
    if (item.shape.numericCols !== null && item.shape.numericCols !== columns) {
      throw new Error(`mathmatrix 的矩阵 ${item.id} 声明 ${item.shape.numericCols} 列，实际为 ${columns} 列`);
    }
    delete item.rowStarted;
  }
  return validateGmatrixModel(ast);
}

export function validateGmatrixModel(model) {
  return validateGmatrixStructure(model);
}

/** Numeric dimensions and equation order are shared by syntax and normalized IR. */
export function validateGmatrixStructure(
  model,
  {
    text = (value) => (typeof value === "string" ? value : null),
    annotation = validateAnnotations,
    prose = (value) => value.proses,
  } = {},
) {
  const fail = (message) => {
    throw new Error(`mathmatrix 模型：${message}`);
  };
  if (!model || typeof model.title !== "string" || !model.title.trim()) fail("标题不能为空");
  if (!Array.isArray(model.flow) || !model.flow.length || model.flow.length % 2 !== 1)
    fail("必须由矩阵与运算符交替组成");
  validateProse(prose(model), fail);
  const ids = new Set();
  model.flow.forEach((item, index) => {
    if (index % 2) {
      if (item?.kind !== "op" || !GM_OPERATOR_RE.test(item.glyph)) fail("无效运算符");
      return;
    }
    if (item?.kind !== "mat" || typeof item.id !== "string" || !GM_ID_RE.test(item.id) || ids.has(item.id))
      fail("矩阵 ID 无效或重复");
    ids.add(item.id);
    if (!text(item.label, "code")?.trim()) fail("矩阵名称不能为空");
    if (!item.shape || !text(item.shape.text, "code")) fail("缺少维数");
    const shape = parseGmatrixShape(
      text(item.shape.text, "code"),
      item.line ?? item.origin?.range?.start.line ?? 1,
    );
    if (shape.numericRows !== item.shape.numericRows || shape.numericCols !== item.shape.numericCols)
      fail("维数文本与数值不一致");
    if (!Array.isArray(item.rows) || !item.rows.length) fail("矩阵不能为空");
    const columns = item.rows[0]?.cells?.length;
    for (const row of item.rows) {
      if (
        !Array.isArray(row.cells) ||
        !row.cells.length ||
        row.cells.length !== columns ||
        row.cells.some((cell) => !text(cell, "code"))
      )
        fail("矩阵元素缺失或列数不一致");
      if (text(row.meaning, "prose") === null || typeof row.hot !== "boolean") fail("行含义或重点标记缺失");
      annotation(row.annotations, fail);
    }
    if (
      (shape.numericRows !== null && shape.numericRows !== item.rows.length) ||
      (shape.numericCols !== null && shape.numericCols !== columns)
    )
      fail("声明维数与实际矩阵不一致");
    annotation(item.annotations, fail);
  });
  return model;
}
