/** Shared display/source syntax. Author thresholds and diagnostics are owned by code-annotations. */
import { commentSyntax, lineCommentSyntax } from "./code-comment-syntax.mjs";
import { javascriptTemplateEnd, regexpLiteralEnd } from "../../../languages/comment-lexer.mjs";
const CLOSER = /^(?:[\s[{}\]()>;,:.\\]+|<\/[A-Za-z_:][^>]*>|end|fi|done|esac)$/iu;
const isCLineComment = (language) => lineCommentSyntax(language)?.lexer === "c";
const isShell = (language) =>
  lineCommentSyntax(language)?.lexer === "shell" || commentSyntax(language)?.canonical === "docker";

export function parseFenceMeta(meta) {
  const tokens = String(meta ?? "")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  let skip = null,
    bareSkip = false;
  for (const token of tokens) {
    if (token === "skip-comment-check") bareSkip = true;
    else if (token.startsWith("skip-comment-check=")) skip = token.slice(token.indexOf("=") + 1);
  }
  return {
    tokens,
    docComments: tokens.includes("doc-comments"),
    skip,
    bareSkip,
  };
}

function outsideQuoted(line, needle, regexp = null, wordStart = false) {
  let quote = null,
    escaped = false;
  for (let i = 0; i <= line.length - needle.length; i++) {
    const char = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (line.startsWith(needle, i) && (!wordStart || i === 0 || /[ \t]/u.test(line[i - 1]))) return i;
    if (regexp) {
      const end = regexpLiteralEnd(line, i, regexp);
      if (end !== i) i = end - 1;
    }
  }
  return -1;
}
function legacyDocAnnotation(line, kind, state) {
  if (kind === "xml") {
    let cursor = 0;
    while (cursor < line.length) {
      if (state.htmlComment) {
        const end = line.indexOf("-->", cursor);
        if (end < 0) return null;
        state.htmlComment = false;
        cursor = end + 3;
        continue;
      }
      if (state.cdata) {
        const end = line.indexOf("]]>", cursor);
        if (end < 0) return null;
        state.cdata = false;
        cursor = end + 3;
        continue;
      }
      const cdata = line.indexOf("<![CDATA[", cursor);
      const found = outsideQuoted(line.slice(cursor), "<!--", state.astroMarkup ? "javascript" : null);
      const marker = found < 0 ? -1 : cursor + found;
      if (cdata >= 0 && (marker < 0 || cdata < marker)) {
        state.cdata = true;
        cursor = cdata + 9;
        continue;
      }
      if (marker < 0) return null;
      if (!line.startsWith("<!--@", marker)) {
        const end = line.indexOf("-->", marker + 4);
        if (end < 0) {
          state.htmlComment = true;
          return null;
        }
        cursor = end + 3;
        continue;
      }
      const end = line.indexOf("-->", marker + 5);
      if (end < 0) return { error: "文档说明缺少 -->", start: marker, end: line.length };
      const body = line.slice(marker + 5, end).trim();
      const range = /^lines=(\d+)\s+([\s\S]+)$/u.exec(body);
      return {
        start: marker,
        end: end + 3,
        text: range?.[2] ?? body,
        range: range ? Number(range[1]) : 0,
      };
    }
    return null;
  }
  const needle = kind === "slash" ? "//@" : "#@";
  const start = outsideQuoted(line, needle);
  if (start < 0) return null;
  const body = line.slice(start + needle.length).trim();
  const range = /^lines=(\d+)\s+([\s\S]+)$/u.exec(body);
  return {
    start,
    end: line.length,
    text: range?.[2] ?? body,
    range: range ? Number(range[1]) : 0,
  };
}
// Raw Go/C++ literals and comment delimiters do not process backslash escapes.
// Python/Java text blocks and JS template strings do; use the same boundary
// rule for display-comment extraction and source preservation.
function literalEnd(text, delimiter, start, escaped = false) {
  let end = text.indexOf(delimiter, start);
  while (escaped && end >= 0) {
    let slashes = 0;
    for (let before = end - 1; before >= 0 && text.charCodeAt(before) === 92; before--) slashes++;
    if (slashes % 2 === 0) break;
    end = text.indexOf(delimiter, end + 1);
  }
  return end;
}
/** Explicit display comments only. Never strip URLs or bytes inside multiline data. */
function docAnnotation(line, language, state) {
  const syntax = lineCommentSyntax(language);
  if (state.heredoc) {
    if (line.trim() === state.heredoc) state.heredoc = null;
    return null;
  }
  if (state.yamlIndent !== undefined) {
    if (!line.trim() || /^\s*/u.exec(line)[0].length > state.yamlIndent) return null;
    delete state.yamlIndent;
  }
  for (let i = 0; i < line.length; i++) {
    if (state.javascriptTemplate?.length) {
      const end = javascriptTemplateEnd(line, i, state.javascriptTemplate);
      if (state.javascriptTemplate.length) return null;
      i = end - 1;
      continue;
    }
    if (state.literal) {
      const end = literalEnd(line, state.literal, i, state.literalEscapes);
      if (end < 0) return null;
      i = end + state.literal.length - 1;
      state.literal = null;
      state.literalEscapes = false;
      continue;
    }
    if (state.quote) {
      if (line[i] === "\\" && (state.quote !== "'" || syntax?.regexp === "javascript")) i++;
      else if (line[i] === state.quote) state.quote = null;
      continue;
    }
    if (["xml", "html", "vue"].includes(language) && line.startsWith("<![CDATA[", i)) {
      state.literal = "]]>";
      i += 8;
      continue;
    }
    if (line.startsWith("<!--@", i)) return legacyDocAnnotation(line, "xml", { cdata: false });
    if (line.startsWith("<!--", i)) {
      state.literal = "-->";
      i += 3;
      continue;
    }
    if (isCLineComment(language) && line.startsWith("/*", i)) {
      state.literal = "*/";
      i++;
      continue;
    }
    const raw = language === "cpp" ? /^R"([^\s()\\]*)\(/u.exec(line.slice(i)) : null;
    if (raw) {
      state.literal = `)${raw[1]}"`;
      i += raw[0].length - 1;
      continue;
    }
    if ((language === "python" || language === "awk") && line[i] === "#" && !line.startsWith("#@", i))
      return null;
    const triple =
      language === "python"
        ? /^(?:"""|''')/u.exec(line.slice(i))
        : language === "java"
          ? /^"""/u.exec(line.slice(i))
          : null;
    if (triple) {
      state.literal = triple[0];
      state.literalEscapes = true;
      i += 2;
      continue;
    }
    if ((syntax?.backticks || language === "vue") && line[i] === "`") {
      if (syntax?.regexp === "javascript") {
        state.javascriptTemplate = [{ kind: "text" }];
        continue;
      }
      state.literal = "`";
      state.literalEscapes = language !== "go";
      continue;
    }
    if (line[i] === '"' || line[i] === "'") {
      // In record/tree displays an unmatched quote is punctuation, not a language literal.
      if (!syntax && line.indexOf(line[i], i + 1) < 0) continue;
      state.quote = line[i];
      continue;
    }
    const legacy = line.startsWith("//@", i) || line.startsWith("#@", i);
    const modern =
      line.startsWith("//", i) &&
      (i === 0 || /\s/u.test(line[i - 1])) &&
      (i + 2 === line.length || /\s/u.test(line[i + 2]));
    if (legacy || modern) {
      const body = line.slice(i + (line.startsWith("//@", i) ? 3 : 2)).trim();
      const range = /^(?:@?lines=)(\d+)\s+([\s\S]+)$/u.exec(body);
      return {
        start: i,
        end: line.length,
        text: range?.[2] ?? body,
        range: range ? Number(range[1]) : 0,
      };
    }
    if (syntax?.regexp) {
      const end = regexpLiteralEnd(line, i, syntax.regexp);
      if (end !== i) i = end - 1;
    }
  }
  // Ordinary quoted strings cannot cross rows; shell quotes can.
  if (!isShell(language)) state.quote = null;
  if (language === "yaml" && /:\s*[|>][-+\d]*\s*$/u.test(line))
    state.yamlIndent = /^\s*/u.exec(line)[0].length;
  if (isShell(language)) {
    const heredoc = /<<-?\s*['"]?([\w]+)['"]?/u.exec(line);
    if (heredoc) state.heredoc = heredoc[1];
  }
  return null;
}
export const isStructuralCode = (text) => CLOSER.test(text);

/** Astro excerpts can contain the opening frontmatter marker, its closing
 * marker, both, or only markup. An unmarked fragment uses markup annotations. */
function astroScriptEnd(lines) {
  const markers = lines.flatMap((line, index) => (line.trim() === "---" ? [index] : []));
  if (!markers.length) return 0;
  if (lines.slice(0, markers[0]).some((line) => line.trim())) return markers[0];
  return markers[1] ?? lines.length;
}

function nativeComment(language, line) {
  const syntax = lineCommentSyntax(language);
  const markers = syntax?.markers ?? [];
  let found = null;
  for (const marker of markers) {
    const start = outsideQuoted(line, marker, syntax.regexp, language === "nginx");
    if (start >= 0 && (!found || start < found.start)) found = { start, marker };
  }
  if (!found) return null;
  const text = line.slice(found.start + found.marker.length);
  return { code: line.slice(0, found.start), text, trailing: text };
}

function shellNativeComment(line, state) {
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (state.quote !== "'" && char === "\\") {
      escaped = true;
      continue;
    }
    if (state.quote) {
      if (char === state.quote) state.quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      state.quote = char;
      continue;
    }
    if (char === "#")
      return {
        code: line.slice(0, index),
        text: line.slice(index + 1),
        trailing: line.slice(index + 1),
      };
  }
  return null;
}

// Preserve code on either side of /* ... */. A physical row beginning inside
// a block comment can still contain a statement after the closing delimiter.
function sourceRow(raw, state, language) {
  const syntax = lineCommentSyntax(language);
  const markers = syntax?.markers ?? [];
  let code = "",
    outsideLiteral = "",
    index = 0;
  const comments = [],
    parts = [];
  // An empty physical line can still belong to a multiline native comment.
  if (state.blockComment && raw.length === 0) {
    comments.push("");
    parts.push({ text: "", offset: 0 });
  }
  let trailing = "";
  const hasTemplate = () => Boolean(state.javascriptTemplate?.length);
  const initialLiteral =
    state.rawDelimiter !== null || state.backtick || state.textQuote !== null || hasTemplate();
  while (index < raw.length) {
    if (hasTemplate()) {
      const end = javascriptTemplateEnd(raw, index, state.javascriptTemplate);
      code += raw.slice(index, end);
      index = end;
      continue;
    }
    if (state.blockComment) {
      const end = raw.indexOf("*/", index);
      comments.push(raw.slice(index, end < 0 ? undefined : end));
      parts.push({ text: comments.at(-1), offset: code.length });
      if (end >= 0 && !raw.slice(end + 2).trim()) trailing = comments.at(-1);
      if (end < 0) break;
      state.blockComment = false;
      index = end + 2;
      continue;
    }
    const close =
      state.rawDelimiter !== null ? `)${state.rawDelimiter}"` : state.backtick ? "`" : state.textQuote;
    if (close !== null) {
      const end = literalEnd(
        raw,
        close,
        index,
        Boolean(state.textQuote) || (state.backtick && language !== "go"),
      );
      code += raw.slice(index, end < 0 ? undefined : end + close.length);
      if (end < 0) break;
      state.rawDelimiter = null;
      state.backtick = false;
      state.textQuote = null;
      index = end + close.length;
      continue;
    }
    const marker = markers.find((value) => raw.startsWith(value, index));
    if (marker) {
      comments.push(raw.slice(index + marker.length));
      parts.push({ text: comments.at(-1), offset: code.length });
      trailing = comments.at(-1);
      break;
    }
    if (language !== "python" && raw.startsWith("/*", index)) {
      state.blockComment = true;
      // Keep a separator: a/* explanation */b must not become the token ab.
      code += " ";
      outsideLiteral += " ";
      index += 2;
      continue;
    }
    if (syntax?.regexp) {
      const end = regexpLiteralEnd(raw, index, syntax.regexp);
      if (end !== index) {
        code += raw.slice(index, end);
        outsideLiteral += " regexp ";
        index = end;
        continue;
      }
    }
    const triple =
      language === "python"
        ? /^(?:"""|''')/u.exec(raw.slice(index))
        : language === "java"
          ? /^"""/u.exec(raw.slice(index))
          : null;
    if (triple) {
      state.textQuote = triple[0];
      code += triple[0];
      index += 3;
      continue;
    }
    const literal = language === "cpp" ? /^R"([^\s()\\]*)\(/u.exec(raw.slice(index)) : null;
    if (literal) {
      code += literal[0];
      index += literal[0].length;
      state.rawDelimiter = literal[1];
      continue;
    }
    if (syntax?.backticks && raw[index] === "`") {
      code += "`";
      index++;
      if (syntax.regexp === "javascript") state.javascriptTemplate = [{ kind: "text" }];
      else state.backtick = true;
      continue;
    }
    if (raw[index] === '"' || raw[index] === "'") {
      const quote = raw[index];
      outsideLiteral += raw[index];
      code += raw[index++];
      while (index < raw.length) {
        const char = raw[index++];
        code += char;
        outsideLiteral += char;
        if (char === "\\" && index < raw.length) code += raw[index++];
        else if (char === quote) break;
      }
      continue;
    }
    outsideLiteral += raw[index];
    code += raw[index++];
  }
  return {
    code,
    comments,
    hasComment: comments.length > 0 || state.blockComment,
    parts: parts.map((part) => ({
      text: part.text,
      placement: !code.trim() ? "leading" : code.slice(part.offset).trim() ? "inline" : "trailing",
      prefix: code.slice(0, part.offset).trimEnd(),
    })),
    trailing,
    literalFromPrevious: initialLiteral,
    protectedLiteral:
      initialLiteral ||
      state.rawDelimiter !== null ||
      state.backtick ||
      state.textQuote !== null ||
      hasTemplate(),
    literalEnds:
      initialLiteral &&
      state.rawDelimiter === null &&
      !state.backtick &&
      state.textQuote === null &&
      !hasTemplate(),
    literalTailOnly: !outsideLiteral.trim() || CLOSER.test(outsideLiteral.trim()),
    literalContinuation: initialLiteral && (!outsideLiteral.trim() || CLOSER.test(outsideLiteral.trim())),
  };
}

export function lexicalRows(text, language) {
  language = commentSyntax(language)?.canonical ?? language;
  if (language === "astro") {
    const lines = String(text).split("\n"),
      end = astroScriptEnd(lines);
    return [
      ...(end ? lexicalRows(lines.slice(0, end).join("\n"), "typescript") : []),
      ...(end < lines.length
        ? lexicalRows(lines.slice(end).join("\n"), "html").map((row) => {
            const comment = /^\s*(?:\{\/\*([\s\S]*?)\*\/\}|<!--([\s\S]*?)-->)\s*$/u.exec(row.raw);
            if (comment) {
              return {
                ...row,
                kind: "comment",
                codeKey: "",
                comment: { text: comment[1] ?? comment[2], trailing: "" },
              };
            }
            return /^\s*<\/?>\s*$/u.test(row.raw) ? { ...row, structural: true } : row;
          })
        : []),
    ];
  }
  const slashBlocks = ["sql", "clickhouse", "css", "scss", "less"].includes(language);
  let blockComment = false;
  const shellState = { quote: null };
  const slashState = {
    blockComment: false,
    rawDelimiter: null,
    backtick: false,
    textQuote: null,
  };
  const structured = isCLineComment(language) || language === "python";
  return String(text)
    .split("\n")
    .map((raw, index) => {
      const trimmed = raw.trim();
      // Node's first-line interpreter directive is a native comment. Its
      // entire text is significant, including any literal slash characters.
      const hashbang =
        index === 0 && (language === "javascript" || language === "typescript") && raw.startsWith("#!");
      const slash = hashbang
        ? { code: "", hasComment: true, comments: [raw], trailing: "" }
        : structured
          ? sourceRow(raw, slashState, language)
          : null;
      const slashProtected = slash?.protectedLiteral ?? false;
      // Shell/YAML paths such as /var/lib/apt/lists/* are data, not the
      // start of a C comment that can hide the rest of the source file.
      const beginsBlockComment = !structured && slashBlocks && outsideQuoted(raw, "/*") >= 0;
      const pureBlockComment = blockComment || (slashBlocks && /^\s*\/\*/u.test(raw));
      if (beginsBlockComment && !/\/\*[\s\S]*\*\//u.test(raw)) blockComment = true;
      if (blockComment && /\*\//u.test(raw)) blockComment = false;
      const comment = structured
        ? slash?.hasComment
          ? {
              code: slash.code,
              text: slash.comments.join(" "),
              trailing: slash.trailing,
              parts: slash.parts,
            }
          : null
        : isShell(language)
          ? shellNativeComment(raw, shellState)
          : nativeComment(language, raw);
      return {
        raw,
        // Delimiter-only declaration groups do not declare an item themselves.
        // Their members remain independently checked, as do case/else branches.
        structural:
          (isShell(language) && /^(?:then|do)\s*$/u.test((comment?.code ?? raw).trim())) ||
          (language === "cpp" &&
            /^(?:public|protected|private)\s*:\s*$/u.test((comment?.code ?? raw).trim())) ||
          (language === "go" && /^(?:import|const|var)\s*\(\s*$/u.test((comment?.code ?? raw).trim())) ||
          (language === "cpp" && /^#\s*endif\s*$/u.test((comment?.code ?? raw).trim())),
        blank: !trimmed,
        protectedLiteral: slashProtected,
        literalFromPrevious: slash?.literalFromPrevious ?? false,
        literalEnds: slash?.literalEnds ?? false,
        literalTailOnly: slash?.literalTailOnly ?? false,
        literalContinuation: slash?.literalContinuation ?? false,
        kind:
          (structured ? Boolean(slash?.hasComment && !slash.code.trim()) : pureBlockComment) ||
          (comment && !comment.code.trim())
            ? "comment"
            : "code",
        codeKey: slash?.code ?? comment?.code ?? raw,
        comment,
      };
    });
}

/** Stable code identity, not a semantic approval of the surrounding prose. */
export function annotationSourceIdentity({ text, language, meta = "" }) {
  const source = analyzeCodeDisplay({ text, language, meta }).sourceText;
  return lexicalRows(source.replaceAll("\r\n", "\n"), language)
    .filter(
      (row) =>
        row.protectedLiteral || (!row.blank && row.kind !== "comment" && row.codeKey.trim().length > 0),
    )
    .map((row) => (row.protectedLiteral && !row.literalEnds ? row.codeKey : row.codeKey.trimEnd()));
}

/** Explicit display-only C++ block annotation before a macro continuation.
 * Ordinary native block comments are never inferred to be documentation.
 * The shared lexer proves that the marker is outside literals/comments and
 * that only the final backslash follows it. Removing it keeps the original
 * continuation whitespace (after the marker), physical row and source tokens.
 */
export function stripCppMacroDocumentation(text, language = "cpp") {
  if (commentSyntax(language)?.canonical !== "cpp" || !String(text).includes("/*@"))
    return { text: String(text), annotations: [] };
  const lines = String(text).split("\n"),
    rows = lexicalRows(String(text), "cpp"),
    annotations = [];
  for (const [line, row] of rows.entries()) {
    if (row.kind !== "code" || row.protectedLiteral) continue;
    for (const part of row.comment?.parts ?? []) {
      if (part.placement !== "inline" || !/^@\s+\S/u.test(part.text) || !part.prefix) continue;
      const segment = `/*${part.text}*/`,
        start = lines[line].lastIndexOf(segment),
        end = start + segment.length;
      if (
        start < 0 ||
        lines[line].slice(end).trim() !== "\\" ||
        row.codeKey.slice(part.prefix.length).trim() !== "\\"
      )
        continue;
      annotations.push({
        line,
        start,
        end,
        text: part.text.replace(/^@\s+/u, ""),
        range: 0,
      });
      lines[line] = lines[line].slice(0, start).trimEnd() + lines[line].slice(end);
      break;
    }
  }
  return { text: lines.join("\n"), annotations };
}

/** Locate a complete frozen native-comment group at an authored excerpt's end.
 * Exact source text may have an explicit explanatory suffix on line comments.
 * This is evidence of copying, not evidence that the explanation is correct. */
export function nativeCommentSuffix(text, sourceRows, comment) {
  const rows = text.replaceAll("\r\n", "\n").split("\n");
  let end = rows.length;
  while (end && !rows[end - 1].trim()) end--;
  const count = comment.last - comment.first + 1,
    start = end - count;
  if (start < 0) return null;
  for (let i = 0; i < count; i++) {
    const expected = sourceRows[comment.first - 1 + i].trim(),
      actual = rows[start + i].trim();
    if (
      actual !== expected &&
      !(
        expected.startsWith("//") &&
        (actual.startsWith(expected + "；") || actual.startsWith(expected + " // "))
      )
    )
      return null;
  }
  return { start, end, text: rows.slice(start, end).join("\n") };
}

/** Go documentation belongs to the immediately following declaration.
 * Read the whole frozen file: slicing first would hide ownership at boundaries.
 * This is a lexical attachment check, not a claim about comment semantics. */
export function nativeDeclarationComments({ text, language }) {
  language = commentSyntax(language)?.canonical ?? language;
  if (language !== "go") return [];
  const rows = lexicalRows(text.replaceAll("\r\n", "\n"), language),
    result = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (row.literalFromPrevious || row.kind === "comment" || !/^(?:func|type|var|const)\s/u.test(row.codeKey))
      continue;
    let first = index;
    while (first > 0 && rows[first - 1].kind === "comment") first--;
    if (first === index) continue;
    result.push({
      first: first + 1,
      last: index,
      declarationLine: index + 1,
      declaration: row.codeKey.trim(),
      text: rows
        .slice(first, index)
        .map((line) => line.raw)
        .join("\n"),
    });
  }
  return result;
}

/** Compare native comments only after the complete logical code identity agrees.
 * Display explanations may be added; original comments must retain order and
 * their code-relative attachment, including leading versus trailing placement. */
export function sourceCommentIntegrity({ original, text, language, meta = "" }) {
  language = commentSyntax(language)?.canonical ?? language;
  const identity = (value, metadata = "") =>
    annotationSourceIdentity({ text: value, language, meta: metadata });
  if (JSON.stringify(identity(original)) !== JSON.stringify(identity(text, meta)))
    return { comparable: false, preserved: false, missing: [] };
  const records = (value, metadata = "") => {
    const raw = lexicalRows(value.replaceAll("\r\n", "\n"), language);
    const source = lexicalRows(
      analyzeCodeDisplay({
        text: value,
        language,
        meta: metadata,
      }).sourceText.replaceAll("\r\n", "\n"),
      language,
    );
    // A blank line detaches Go documentation and cgo preambles. Preserve this
    // boundary even when added display explanations change physical line numbers.
    const separated = new Array(raw.length),
      nextCode = new Array(raw.length);
    let followingCode = "";
    let blankBeforeCode = false,
      hasFollowingCode = false;
    for (let index = raw.length - 1; index >= 0; index--) {
      const row = raw[index];
      nextCode[index] = followingCode;
      if (row.kind !== "comment" && !row.blank) followingCode = row.codeKey.trim();
      if (row.blank && row.kind !== "comment" && hasFollowingCode) blankBeforeCode = true;
      else if (!row.blank && row.kind !== "comment") {
        blankBeforeCode = false;
        hasFollowingCode = true;
      }
      separated[index] = blankBeforeCode;
    }
    let anchor = 0;
    const result = [];
    for (const [index, row] of raw.entries()) {
      if (row.comment) {
        const parts = row.comment.parts ?? [
          {
            text: row.comment.text,
            placement: row.kind === "comment" ? "leading" : row.comment.trailing ? "trailing" : "inline",
            prefix: "",
          },
        ];
        // Interpreter and encoding headers have file-position semantics, not
        // ordinary prose attachment. Added display notes must not rewrite or
        // move them (Python encodings are active only on the first two lines).
        const headerLine =
          (index === 0 && row.raw.startsWith("#!")) ||
          (language === "python" &&
            index < 2 &&
            /^[ \t\f]*#.*?coding[:=][ \t]*([-_.a-zA-Z0-9]+)/u.test(row.raw))
            ? index + 1
            : null;
        for (const part of parts)
          if (part.text.trim() || part.placement === "leading")
            result.push({
              anchor,
              line: index + 1,
              detached: part.placement === "leading" && separated[index],
              text: part.text.trim(),
              headerLine,
              requiresExact:
                headerLine !== null ||
                (language === "go" &&
                  (/^(?:go:|\+build\b|line\s|Code generated.*DO NOT EDIT)/u.test(part.text.trim()) ||
                    (part.placement === "leading" &&
                      !separated[index] &&
                      /^import\s*["`]C["`]/u.test(nextCode[index])))),
              placement: part.placement,
              prefix: part.placement === "inline" ? part.prefix : "",
            });
      }
      const logical = source[index];
      if (logical && !logical.blank && (logical.protectedLiteral || logical.kind !== "comment")) anchor++;
    }
    return result;
  };
  const expected = records(original),
    actual = records(text, meta),
    missing = [];
  let cursor = 0;
  for (const comment of expected) {
    let found = -1;
    for (let at = cursor; at < actual.length; at++) {
      const candidate = actual[at];
      if (
        candidate.anchor === comment.anchor &&
        candidate.placement === comment.placement &&
        candidate.detached === comment.detached &&
        candidate.prefix === comment.prefix &&
        candidate.headerLine === comment.headerLine &&
        (candidate.text === comment.text ||
          (!comment.requiresExact &&
            comment.text !== "" &&
            candidate.text.startsWith(comment.text) &&
            (/^(?:\s+|[；;（(])\S/u.test(candidate.text.slice(comment.text.length)) ||
              /[。.!?！？；;：:]$/u.test(comment.text))))
      ) {
        found = at;
        break;
      }
    }
    if (found < 0) missing.push(comment);
    else cursor = found + 1;
  }
  for (const candidate of actual) {
    if (
      candidate.requiresExact &&
      !expected.some(
        (comment) =>
          comment.requiresExact &&
          candidate.anchor === comment.anchor &&
          candidate.text === comment.text &&
          candidate.placement === comment.placement &&
          candidate.detached === comment.detached &&
          candidate.headerLine === comment.headerLine,
      )
    )
      missing.push({ ...candidate, introduced: true });
  }
  return {
    comparable: true,
    preserved: missing.length === 0,
    expected: expected.length,
    missing,
  };
}

/** Normalize explicit display markers in place; never infer comment ownership. */
export function normalizeTrailingComments({ text, language, meta = "" }) {
  const analysis = analyzeCodeDisplay({ text, language, meta });
  if (!analysis.meta.docComments) return { text, meta, changed: false, unresolved: [] };
  const lines = String(text).split("\n");
  for (const annotation of analysis.annotations) {
    const line = lines[annotation.line];
    const marker = line.slice(annotation.start, annotation.end);
    // Native comments and already-normalized display comments are untouched.
    if (!/^(?:\/\/@|#@|<!--@)/u.test(marker)) continue;
    // Range markers carry ownership information; keep their original syntax.
    if (annotation.range || annotation.error) continue;
    // Astro markup uses this delimiter so slashes in markup stay source data.
    if (analysis.language === "astro" && marker.startsWith("<!--@")) continue;
    const eol = line.endsWith("\r") ? "\r" : "";
    lines[annotation.line] =
      line.slice(0, annotation.start) +
      "// " +
      annotation.text +
      line.slice(annotation.end).replace(/\r$/u, "") +
      eol;
  }
  const nextText = lines.join("\n");
  const next = analyzeCodeDisplay({ text: nextText, language, meta });
  // Unlike code-only identity, this includes native comments, blank lines and
  // their positions. A marker migration cannot silently reattach a Go doc comment.
  if (next.sourceText !== analysis.sourceText)
    return {
      text,
      meta,
      changed: false,
      unresolved: ["原生源码或注释位置发生变化，保留原文"],
    };
  return { text: nextText, meta, changed: nextText !== text, unresolved: [] };
}

export function validExplanationRange(lines, start, count, language) {
  if (!Number.isSafeInteger(count) || count < 1 || start + count > lines.length) return false;
  if (count === 1) return true;
  const body = lines.slice(start, start + count);
  const first = body[0],
    last = body.at(-1);
  if (["xml", "html"].includes(language)) {
    if (first.includes("<![CDATA["))
      return last.includes("]]>") && !body.slice(0, -1).some((line) => line.includes("]]>"));
    return (
      /^\s*<[A-Za-z_]/u.test(first) &&
      !first.includes(">") &&
      last.includes(">") &&
      !body.slice(0, -1).some((line) => line.includes(">"))
    );
  }
  if (language === "java" || language === "python")
    return (
      first.includes('"""') && last.includes('"""') && !body.slice(1, -1).some((line) => line.includes('"""'))
    );
  if (language === "go")
    return (
      (first.match(/`/gu)?.length ?? 0) % 2 === 1 &&
      last.includes("`") &&
      !body.slice(1, -1).some((line) => line.includes("`"))
    );
  if (language === "cpp" || language === "c") {
    const raw = /R"([^\s()\\]*)\(/u.exec(first);
    if (raw)
      return last.includes(`)${raw[1]}"`) && !body.slice(0, -1).some((line) => line.includes(`)${raw[1]}"`));
  }
  if (language === "yaml")
    return (
      /[|>][+-]?\s*(?:#.*)?$/u.test(first) &&
      body.slice(1).every((line) => !line.trim() || /^\s+/u.test(line))
    );
  if (isShell(language)) {
    const heredoc = /<<-?\s*['"]?([A-Za-z_][\w]*)['"]?/u.exec(first);
    if (heredoc)
      return last.trim() === heredoc[1] && !body.slice(1, -1).some((line) => line.trim() === heredoc[1]);
    // A physical shell continuation is one command, not a sequence of commands.
    if (body.slice(0, -1).every((line) => /\\\s*$/u.test(line))) return true;
    let quote = null;
    for (const [row, line] of body.entries()) {
      for (let index = 0; index < line.length; index++) {
        if (line[index] === "\\" && quote !== "'") {
          index++;
          continue;
        }
        if (quote && line[index] === quote) quote = null;
        else if (!quote && (line[index] === '"' || line[index] === "'")) quote = line[index];
      }
      if (row < count - 1 && !quote) return false;
    }
    return quote === null;
  }
  return false;
}

/** Parse only facts consumed by display, source mapping and quality admission.
 * The same facts feed all consumers; this projection grants no quality pass. */
export function annotationBlockFacts({ text, language, meta = "" }) {
  language = commentSyntax(language)?.canonical ?? language;
  const parsed = parseFenceMeta(meta),
    displayLines = String(text).split("\n"),
    sourceLines = displayLines.slice();
  const annotations = [],
    syntaxErrors = [],
    ranges = [];
  const kind = parsed.docComments ? (commentSyntax(language)?.doc ?? null) : null;
  if (parsed.docComments && !kind) syntaxErrors.push({ message: `${language} 不支持 doc-comments 专用标记` });
  const state = { cdata: false };
  const astroEnd = language === "astro" ? astroScriptEnd(displayLines) : null;
  const markupState = { cdata: false, astroMarkup: true };
  if (kind)
    for (let index = 0; index < displayLines.length; index++) {
      const line = displayLines[index];
      const annotation =
        astroEnd !== null && index >= astroEnd
          ? legacyDocAnnotation(line, "xml", markupState)
          : docAnnotation(line, astroEnd === null ? language : "typescript", state);
      if (!annotation) continue;
      // Bare leading // in Astro frontmatter is native source commentary.
      if (
        astroEnd !== null &&
        index < astroEnd &&
        !line.slice(0, annotation.start).trim() &&
        /^\/\/(?!@)/u.test(line.slice(annotation.start))
      )
        continue;
      if (annotation.range && !validExplanationRange(displayLines, index + 1, annotation.range, language))
        syntaxErrors.push({
          index,
          message: "范围说明必须覆盖同一个连续多行字面量或标签，不能覆盖多个独立语句",
        });
      if (annotation.error) syntaxErrors.push({ index, message: annotation.error });
      const prefix = displayLines[index].slice(0, annotation.start).trimEnd();
      sourceLines[index] = prefix + displayLines[index].slice(annotation.end);
      annotations.push({
        line: index,
        start: annotation.start,
        end: annotation.end,
        text: annotation.text,
        range: annotation.range,
      });
    }
  const macroDocumentation = stripCppMacroDocumentation(sourceLines.join("\n"), language);
  if (macroDocumentation.annotations.length) {
    sourceLines.splice(0, sourceLines.length, ...macroDocumentation.text.split("\n"));
    annotations.push(...macroDocumentation.annotations);
  }
  const rows = lexicalRows(sourceLines.join("\n"), language);
  const explicitRanges = new Map(annotations.filter((item) => item.range).map((item) => [item.line, item]));
  for (const [index, row] of rows.entries()) {
    let range = explicitRanges.get(index);
    if (!range && row.kind === "comment" && !row.protectedLiteral) {
      const match = /^\s*@?lines=(\d+)\s+([\s\S]+)$/u.exec(row.comment?.text ?? "");
      if (match) range = { range: Number(match[1]), text: match[2] };
    }
    if (!range || range.range < 2 || !String(range.text).trim()) continue;
    if (!validExplanationRange(displayLines, index + 1, range.range, language)) {
      if (!explicitRanges.has(index))
        syntaxErrors.push({
          index,
          message: "范围说明必须覆盖同一个连续多行字面量或标签，不能覆盖多个独立语句",
        });
      continue;
    }
    if (row.raw.trim() && row.kind !== "comment") continue;
    if (!kind) sourceLines[index] = "";
    ranges.push({ index, count: range.range, text: range.text });
  }
  return {
    language,
    parsed,
    displayLines,
    sourceLines,
    annotations,
    rows,
    ranges,
    syntaxErrors,
  };
}
export function analyzeCodeDisplay(options) {
  const facts = annotationBlockFacts(options);
  return {
    language: facts.language,
    meta: facts.parsed,
    displayText: String(options.text),
    sourceText: facts.sourceLines.join("\n"),
    annotations: facts.annotations,
    mapping: facts.annotations.map(({ line, start, end }) => [line, start, end]),
  };
}
