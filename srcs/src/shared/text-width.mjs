/** 等宽字符列宽。构建期与浏览器共用，无 DOM 或 Node 依赖。
 * 按字形簇计算组合字符和 emoji；像素与字体换算由调用方负责。
 */

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/* 可见 ASCII 既没有字形簇也没有宽字符，逐字符即答案。DSL 里绝大多数
   标识符与路径都走这条路径，省掉分段器开销。 */
const ASCII_ONLY = /^[\x20-\x7e]*$/u;

/* 归零的码点：组合记号（Mn/Mc/Me）与格式控制符（Cf，含 ZWJ 与 VS16）。
   它们附着在基字符上，本身不占列。 */
const ZERO_WIDTH = /^[\p{Mark}\p{Format}]$/u;

/* 成对区域指示符构成国旗，整体一个方形字形。 */
const REGIONAL = /\p{Regional_Indicator}/u;

/* U+20E3 是围绕键帽的组合记号："1️⃣" 的基字符是普通数字 "1"，
   靠 Extended_Pictographic 认不出来，必须单独判。 */
const KEYCAP = /⃣/u;

/* 呈现形态选择符：U+FE0F 强制 emoji 形态（双宽），U+FE0E 强制文本形态（窄）。 */
const EMOJI_SELECTOR = /️/u;
const TEXT_SELECTOR = /︎/u;

/* 默认即 emoji 形态的码点才是双宽。
   注意不能用 Extended_Pictographic：它把 ™ © ® ✔ 也算进去，
   而这些默认是文本形态，在等宽字体里只占一列。旧的 terminal-cells
   与本模块初版都在此处把它们误判为双宽。 */
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;

/** East-Asian Wide 与 Fullwidth 区间（wcwidth 惯例）。 */
function isWideCodePoint(code) {
  return (
    code >= 0x1100 &&
    (code <= 0x115f || // 谚文字母
      code === 0x2329 ||
      code === 0x232a || // 尖括号
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) || // CJK 部首 → 彝文
      (code >= 0xac00 && code <= 0xd7a3) || // 谚文音节
      (code >= 0xf900 && code <= 0xfaff) || // CJK 兼容表意
      (code >= 0xfe10 && code <= 0xfe19) || // 竖排标点
      (code >= 0xfe30 && code <= 0xfe6f) || // CJK 兼容形式
      (code >= 0xff00 && code <= 0xff60) || // 全角形式
      (code >= 0xffe0 && code <= 0xffe6) || // 全角符号
      (code >= 0x20000 && code <= 0x3fffd)) // CJK 扩展 B 及以后
  );
}

/** 按字形簇依次读取，不为长字段保留另一份完整分段数组。 */
export function* iterateGraphemes(value) {
  const text = String(value ?? "");
  if (ASCII_ONLY.test(text)) {
    yield* text;
    return;
  }
  for (const { segment } of segmenter.segment(text)) yield segment;
}

/** 按字形簇切分。字形簇才是"一个字"，码点不是。 */
export function graphemes(value) {
  return Array.from(iterateGraphemes(value));
}

/**
 * 一个字形簇占几列：0（纯附着记号）、1（窄）或 2（宽 / emoji）。
 *
 * 取簇内第一个非记号码点作为基字符：`é`（e + U+0301）与 `ｅ`（全角）
 * 的宽度由基字符决定，后随的记号不再计费。
 */
export function graphemeWidth(segment) {
  const text = String(segment ?? "");
  if (!text) return 0;
  if (text.length === 1) {
    const solo = text.codePointAt(0);
    if (solo >= 0x20 && solo < 0x7f) return 1;
  }
  /* 国旗与键帽整簇一个方形字形，且基字符本身认不出来，先判。 */
  if (REGIONAL.test(text) || KEYCAP.test(text)) return 2;
  /* 呈现形态选择符是显式意图，优先于码点默认形态。 */
  if (TEXT_SELECTOR.test(text)) return 1;
  if (EMOJI_SELECTOR.test(text)) return 2;
  let base;
  for (const char of text)
    if (!ZERO_WIDTH.test(char)) {
      base = char;
      break;
    }
  if (base === undefined) return 0;
  if (EMOJI_PRESENTATION.test(base)) return 2;
  return isWideCodePoint(base.codePointAt(0)) ? 2 : 1;
}

/**
 * 字符串占几列。不做控制符清理：调用方若可能拿到 ANSI 序列或控制符，
 * 先自己清理（见 `terminal-cells.mjs` 的 `clean`）。
 */
export function textWidth(value) {
  const text = String(value ?? "");
  if (ASCII_ONLY.test(text)) return text.length;
  let width = 0;
  for (const { segment } of segmenter.segment(text)) width += graphemeWidth(segment);
  return width;
}

/**
 * 含制表符的显示宽度：制表符补齐到下一个 `tabSize` 制表位，
 * 因此宽度依赖它出现时的当前列，不能简单相加。
 */
export function displayWidth(value, tabSize = 4) {
  const text = String(value ?? "");
  if (!text.includes("\t")) return textWidth(text);
  let width = 0;
  for (const segment of iterateGraphemes(text)) {
    if (segment === "\t") {
      width += tabSize - (width % tabSize);
      continue;
    }
    width += graphemeWidth(segment);
  }
  return width;
}

/**
 * 按列宽硬折行。只在字形簇边界断开，不认词边界——这是终端表格的语义；
 * 需要按词断行的调用方应自己先分词。
 */
export function* iterateWrappedText(value, columns) {
  const limit = Math.max(1, Math.floor(columns));
  let line = "";
  let width = 0;
  for (const segment of iterateGraphemes(value)) {
    const cells = graphemeWidth(segment);
    if (line && width + cells > limit) {
      yield line;
      line = "";
      width = 0;
    }
    line += segment;
    width += cells;
  }
  yield line;
}

export function wrapToWidth(value, columns) {
  return Array.from(iterateWrappedText(value, columns));
}

/**
 * 从计算后的 CSS `content` 值里取出它生成的文字。
 *
 * 生成内容不进入 `textContent`，`measureText(textContent)` 因此看不见它，
 * 但它真实占据列宽 —— 树类块里的 `◇ ` `→ ` `⇒ ` `// ` 前缀全走这条路径。
 * 漏算的后果是分配器以为放得下、浏览器实际折行。
 *
 * 判据是「字面量字符串」而非已知前缀名单：将来新增前缀无需再改这里。
 * 返回 `null` 表示这段伪元素不贡献行内宽度 —— 可能是 `none`/`normal`、
 * 脱流定位、隐藏、或 `counter()`/`attr()`/`url()` 这类无法按文字测量的值；
 * 那种情况宁可不计，也不猜宽度。
 *
 * @param {string | undefined} content `getComputedStyle(el, "::before").content`
 * @param {{ position?: string, display?: string }} [style] 同一次计算样式的取值
 * @returns {string | null}
 */
export function generatedContentText(content, style = {}) {
  if (!content || content === "none" || content === "normal") return null;
  /* 只有参与行内流的伪元素才占列宽。脱流（绝对/固定定位）的装饰符号
     —— 如列表项前的圆点 —— 计进去就会高估，反而把列撑宽。 */
  if (style.display === "none") return null;
  if (style.position === "absolute" || style.position === "fixed") return null;
  const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(content);
  if (!quoted) return null;
  /* CSS 字符串转义：`\41` 或 `\41 ` 十六进制，以及 `\"` `\\` 这类单字符转义。 */
  const text = quoted[1].replace(/\\(?:([0-9a-fA-F]{1,6})[ ]?|(.))/g, (_, hex, char) =>
    hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : (char ?? ""),
  );
  return text || null;
}
