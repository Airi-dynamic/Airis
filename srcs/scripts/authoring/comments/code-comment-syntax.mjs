/**
 * 代码语言的行注释语法唯一真源。
 *
 * 这里回答三个彼此独立、过去被四份互不相干的列表混为一谈的问题：
 *
 * - `line`：这门语言的**原生**行注释怎么念？词法器据此把行切成代码与注释，
 *   供逐行说明门禁与摘抄比对使用。没有行内注释语法的语言（JSON、记录块）为 null。
 * - `align`：行尾 marker 前的空白能不能被启发式对齐？`native` 用原生 marker，
 *   `convention` 用本仓库给无注释语法记录的约定式 `#`（两侧留白才算标记），
 *   `none` 表示行尾 marker 在该语言里是数据（`.properties` 的值、`.dockerignore`
 *   的 pattern、HTTP 报文），既不对齐，也不能用 info token 打开。
 * - `doc`：所有 `doc-comments` 围栏统一使用展示层 `//`；它不改变原生语法。
 *
 * 新增语言就是在这里加一条记录：词法器、对齐、doc marker、覆盖率比对会一起生效，
 * 不再需要分别修改 render/code/comment-format.mjs、scripts/authoring/comments/code-annotations.mjs 与
 * scripts/eval-coverage.mjs 里的语言清单。`source`、`section`、`context` 等 DSL
 * 围栏不在表内，因此天然不参与。
 *
 * 键是 canonicalLanguage 的规范名，别名写在 aliases 里：审计与门禁拿到的是
 * 规范名（`dockerfile` 围栏进来是 `docker`），渲染期拿到的是作者原样拼写，
 * 两条路都必须查到同一条记录。code-comment-syntax.test.mjs 用
 * languageAliasSpellings() 把两张表钉在一起，别名只改一边就会失败。
 */

/** 词法家族：决定用哪个扫描器逐字符判断 marker 是否真的开启注释。 */
const C_FAMILY = Object.freeze({
  lexer: "c",
  markers: Object.freeze(["//"]),
  block: Object.freeze(["/*", "*/"]),
  rawStrings: true,
  backticks: true,
  quotes: true,
  escapes: true,
});
const JS_FAMILY = Object.freeze({ ...C_FAMILY, rawStrings: false, regexp: "javascript" });
const HASH_FAMILY = Object.freeze({
  lexer: "hash",
  markers: Object.freeze(["#"]),
  wordStart: true,
  quotes: true,
  escapes: true,
});
const SHELL_FAMILY = Object.freeze({
  lexer: "shell",
  markers: Object.freeze(["#"]),
  wordStart: true,
  quotes: true,
  escapes: true,
  expansions: true,
});
/* `--` 属于 SQL/Lua/Haskell；三者都有字符串字面量（SQL 的 'x'、"x"，Lua 的
   'x'、"x"，Haskell 的 "x"），字面量里的 marker 是内容不是注释。 */
const DASH_FAMILY = Object.freeze({
  lexer: "hash",
  markers: Object.freeze(["--"]),
  wordStart: true,
  quotes: true,
  escapes: true,
});
/* `;` 属于 DNS zone 文件；TXT/SPF 记录的引号文本里可以有分号。 */
const SEMICOLON_FAMILY = Object.freeze({
  lexer: "hash",
  markers: Object.freeze([";"]),
  wordStart: true,
  quotes: true,
  escapes: true,
});

/** 记录块没有行内注释语法：约定式 `#` 两侧都要留白，`#9138`、`#fff` 保持数据。 */
const record = (quoted) => ({
  lexer: "hash",
  markers: ["#"],
  wordStart: true,
  trailingSpace: true,
  ...(quoted ? { quotes: true, escapes: true } : {}),
});

const entry = (aliases, line, align, doc = null, extra = {}) => ({
  aliases,
  line,
  align,
  doc: "slash",
  legacyDoc: doc,
  convention: align === "convention" ? record(Boolean(extra.recordQuoted)) : null,
  ...extra,
});

const ENTRIES = new Map([
  // ---- C 族：`//` 行注释 + `/* */` 块注释 + R"()" 与反引号原始字符串 ----
  [
    "cpp",
    entry(["c++", "cc", "cxx", "h", "hh", "hpp", "hxx"], C_FAMILY, "native", null, { accessLabels: true }),
  ],
  ["c", entry([], C_FAMILY, "native")],
  ["go", entry(["golang"], C_FAMILY, "native")],
  ["protobuf", entry(["proto"], C_FAMILY, "native")],
  ["java", entry([], C_FAMILY, "native")],
  ["javascript", entry(["js", "jsx", "mjs", "cjs"], JS_FAMILY, "native")],
  ["typescript", entry(["ts", "tsx", "cts", "mts"], JS_FAMILY, "native")],
  ["rust", entry(["rs"], C_FAMILY, "native")],
  ["csharp", entry(["cs", "c#"], C_FAMILY, "native")],
  ["kotlin", entry(["kt", "kts"], C_FAMILY, "native")],
  ["scala", entry([], C_FAMILY, "native")],
  ["swift", entry([], C_FAMILY, "native")],
  ["dart", entry([], C_FAMILY, "native")],
  // ---- `#` 真行注释：脚本、配置、查询、构建 ----
  ["python", entry(["py", "pyi"], { ...HASH_FAMILY, lexer: "python" }, "native")],
  ["awk", entry([], { ...HASH_FAMILY, wordStart: false, regexp: "awk" }, "native")],
  ["ruby", entry(["rb"], HASH_FAMILY, "native")],
  ["perl", entry(["pl", "pm"], HASH_FAMILY, "native")],
  ["r", entry([], HASH_FAMILY, "native")],
  ["julia", entry(["jl"], HASH_FAMILY, "native")],
  ["elixir", entry(["ex", "exs"], HASH_FAMILY, "native")],
  ["nim", entry([], HASH_FAMILY, "native")],
  ["nginx", entry([], HASH_FAMILY, "native")],
  ["yaml", entry(["yml"], HASH_FAMILY, "native")],
  ["toml", entry([], HASH_FAMILY, "native")],
  ["promql", entry(["prometheus"], HASH_FAMILY, "native")],
  ["prometheus-exposition", entry(["prometheus-exposition-format"], HASH_FAMILY, "native", "hash")],
  ["openmetrics", entry(["openmetrics-text"], HASH_FAMILY, "native", "hash")],
  ["cmake", entry([], { ...HASH_FAMILY, lexer: "cmake" }, "native")],
  ["make", entry(["makefile", "mk", "gnumake"], HASH_FAMILY, "native", "hash")],
  // ---- shell：`#` 只有在引号外的词首才算注释，`${var#pattern}` 是参数展开 ----
  ["shellsession", entry(["console"], SHELL_FAMILY, "native", "hash")],
  ["bash", entry(["sh", "shell", "shellscript", "zsh", "ksh", "fish", "tcsh"], SHELL_FAMILY, "native")],
  // ---- `--` 行注释 ----
  ["sql", entry([], DASH_FAMILY, "native")],
  ["lua", entry([], DASH_FAMILY, "native")],
  ["haskell", entry(["hs"], DASH_FAMILY, "native")],
  [
    "clickhouse",
    entry(["clickhouse-sql", "chsql"], { ...HASH_FAMILY, markers: ["//", "--", "#"] }, "native"),
  ],
  // ---- `;` 行注释 ----
  ["dns-zone", entry(["zone", "bind-zone"], SEMICOLON_FAMILY, "native", "hash")],
  // ---- 无行内注释语法的记录块：约定式行尾 `#` ----
  ["text", entry(["plaintext", "txt", "config"], null, "convention", "hash")],
  ["log", entry([], null, "convention", "hash")],
  ["csv", entry([], null, "convention", "hash")],
  ["tsv", entry([], null, "convention", "hash")],
  ["diff", entry([], null, "convention", "hash")],
  ["json", entry([], null, "convention", "slash", { recordQuoted: true })],
  ["jsonl", entry([], null, "convention", "slash", { recordQuoted: true })],
  ["jsonc", entry([], null, "convention", "slash", { recordQuoted: true })],
  ["json5", entry([], null, "convention", "slash", { recordQuoted: true })],
  ["xml", entry([], null, "convention", "xml", { recordQuoted: true })],
  ["html", entry([], null, "convention", "xml", { recordQuoted: true })],
  ["astro", entry([], null, "none", "xml")],
  ["css", entry([], { ...C_FAMILY, markers: [], rawStrings: false, backticks: false }, "none")],
  // A Vue SFC mixes markup and scripts: do not pretend that // is a native
  // comment throughout the file. Explicit display annotations are removable;
  // unmarked source bytes (including native comments) remain source identity.
  ["vue", entry([], null, "none", "xml")],
  // ---- 行尾 marker 属于数据：不对齐，info token 也不能打开 ----
  ["ini", entry(["properties"], null, "none", "hash")],
  ["conf", entry([], null, "none", "hash")],
  ["docker", entry(["dockerfile"], { ...HASH_FAMILY, markers: ["#"], wordStart: true }, "none", "hash")],
  ["dockerignore", entry([], null, "none", "hash")],
  ["http", entry([], null, "none", "hash")],
]);

const BY_SPELLING = new Map();
for (const [canonical, value] of ENTRIES) {
  const resolved = Object.freeze({ canonical, ...value });
  for (const spelling of [canonical, ...value.aliases]) {
    const existing = BY_SPELLING.get(spelling);
    if (existing)
      throw new Error(`code-comment-syntax: ${spelling} 同时属于 ${existing.canonical} 与 ${canonical}`);
    BY_SPELLING.set(spelling, resolved);
  }
}

/** fence info 语言名 → 规范记录；未登记的语言返回 null（DSL 围栏、未知语言）。 */
export function commentSyntax(value) {
  if (value === null || value === undefined) return null;
  const name = String(value).trim().toLowerCase().replace(/^\./u, "");
  return BY_SPELLING.get(name) ?? null;
}

/** 原生行注释画像；无行内注释语法的语言返回 null。 */
export function lineCommentSyntax(value) {
  return commentSyntax(value)?.line ?? null;
}

/** 对齐画像；`none` 与未登记语言都返回 null。 */
export function alignmentSyntax(value) {
  const syntax = commentSyntax(value);
  if (!syntax) return null;
  if (syntax.align === "native") return syntax.line;
  if (syntax.align === "convention") return syntax.convention;
  return null;
}

/** 摘抄比对时承认的注释画像：原生行注释，或记录块的约定式 `#`。 */
export function excerptCommentSyntax(value) {
  const syntax = commentSyntax(value);
  if (!syntax) return null;
  return syntax.line ?? (syntax.align === "convention" ? syntax.convention : null);
}
