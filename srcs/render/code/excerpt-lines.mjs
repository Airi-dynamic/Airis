/** Source-preserving lexical comparison; callers provide their own policy. */
import { findComment } from "../../languages/comment-lexer.mjs";
import {
  excerptCommentSyntax,
  lineCommentSyntax,
} from "../../scripts/authoring/comments/code-comment-syntax.mjs";
import { stripCppMacroDocumentation } from "../../scripts/authoring/comments/code-annotation-model.mjs";

export function physicalLines(text) {
  if (!text) return [];
  const lines = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function cmakeComment(line, state) {
  let i = 0;
  while (i < line.length) {
    if (state.bracket) {
      const at = line.indexOf(state.bracket, i);
      if (at < 0) return -1;
      i = at + state.bracket.length;
      state.bracket = null;
      state.bracketComment = false;
    } else if (line[i] === "\\") i += 2;
    else if (line[i] === '"') {
      state.quoted = !state.quoted;
      i += 1;
    } else if (!state.quoted) {
      const bracket = /^(#?)\[(=*)\[/u.exec(line.slice(i));
      if (bracket) {
        state.bracket = `]${bracket[2]}]`;
        state.bracketComment = Boolean(bracket[1]);
        i += bracket[0].length;
      } else if (line[i] === "#") return i;
      else i += 1;
    } else i += 1;
  }
  return -1;
}

function normalizeComparable(text, comparison, { literal = false } = {}) {
  let value = text;
  if (!literal && comparison.ignoreIndentation) value = value.trimStart();
  if (!literal && comparison.ignoreTrailingWhitespace) value = value.trimEnd();
  return value;
}

/** Return the first Python # comment outside quoted strings. */
function pythonComment(line, state) {
  let index = 0;
  while (index < line.length) {
    if (state.pythonTriple) {
      const end = line.indexOf(state.pythonTriple, index);
      if (end === -1) return -1;
      index = end + state.pythonTriple.length;
      state.pythonTriple = null;
      continue;
    }
    const char = line[index];
    if (char === "#") return index;
    if (char !== '"' && char !== "'") {
      index += 1;
      continue;
    }
    const triple = char.repeat(3);
    if (line.startsWith(triple, index)) {
      const end = line.indexOf(triple, index + 3);
      if (end === -1) {
        state.pythonTriple = triple;
        return -1;
      }
      index = end + 3;
      continue;
    }
    index += 1;
    while (index < line.length) {
      if (line[index] === "\\") index += 2;
      else if (line[index] === char) {
        index += 1;
        break;
      } else index += 1;
    }
  }
  return -1;
}

/** Return the first shell # comment outside quotes and parameter operators. */
function shellComment(line, state) {
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (state.shellSingle) {
      if (char === "'") state.shellSingle = false;
      index += 1;
      continue;
    }
    if (state.shellDouble) {
      if (char === "\\") index += 2;
      else {
        if (char === '"') state.shellDouble = false;
        index += 1;
      }
      continue;
    }
    if (state.shellBacktick) {
      if (char === "\\") index += 2;
      else {
        if (char === "`") state.shellBacktick = false;
        index += 1;
      }
      continue;
    }
    if (char === "'") {
      state.shellSingle = true;
      index += 1;
      continue;
    }
    if (char === '"') {
      state.shellDouble = true;
      index += 1;
      continue;
    }
    if (char === "`") {
      state.shellBacktick = true;
      index += 1;
      continue;
    }
    if (char === "#" && (index === 0 || /[\s;|&()]/u.test(line[index - 1]))) return index;
    if (char === "\\") index += 2;
    else index += 1;
  }
  return -1;
}

/** 行首是否就是注释：整行划归注释行，与词法器找到的注释起点无关。
 *  记录块（trailingSpace）要求 marker 之后也是空白，`#9138` 仍是数据。 */
function startsComment(raw, profile) {
  if (!profile) return false;
  const leading = raw.trimStart();
  const tokens = [...(profile.markers ?? []), ...(profile.block ? [profile.block[0]] : [])];
  for (const token of tokens) {
    if (!leading.startsWith(token)) continue;
    const after = leading[token.length];
    if (profile.trailingSpace && after !== undefined && after !== " " && after !== "\t") continue;
    return true;
  }
  return false;
}

/** Split code from comments without changing text inside multiline literals. */
export function comparableLines(text, language, comparison) {
  // The same explicit display projection feeds identity, locator and strict
  // coverage. In particular, never remove an unmarked native /* ... */ here.
  text = stripCppMacroDocumentation(text, language).text;
  const state = {
    blockComment: false,
    rawDelimiter: null,
    backtick: false,
    pythonTriple: null,
    shellSingle: false,
    shellDouble: false,
    shellBacktick: false,
    quote: null,
  };
  const cmakeState = { bracket: null, bracketComment: false, quoted: false };
  const line = lineCommentSyntax(language);
  const excerpt = excerptCommentSyntax(language);
  const commentProfile = line ?? excerpt;
  return physicalLines(text).map((raw) => {
    const literalContinuation =
      state.backtick ||
      state.rawDelimiter !== null ||
      cmakeState.quoted ||
      (cmakeState.bracket && !cmakeState.bracketComment);
    const initialRawDelimiter = state.rawDelimiter;
    const initialBacktick = state.backtick;
    const initialTemplate = Boolean(state.javascriptTemplate?.length);
    state.templateEnd = null;
    const commentContinuation = state.blockComment || cmakeState.bracketComment;
    /* python / shell / cmake 有多行字面量（三引号、heredoc、方括号），比对需要
       比渲染器更细的状态，因此保留各自的词法器；其余语言交给注册表画像，
       与 render/code/comment-format.mjs 共用同一份实现。 */
    const commentAt =
      line?.lexer === "python"
        ? pythonComment(raw, state)
        : line?.lexer === "shell"
          ? shellComment(raw, state)
          : line?.lexer === "cmake"
            ? cmakeComment(raw, cmakeState)
            : excerpt
              ? findComment(raw, state, excerpt)
              : -1;
    const code = commentAt < 0 ? raw : raw.slice(0, commentAt);
    const comment = commentAt < 0 ? "" : raw.slice(commentAt);
    const hasCode = Boolean(commentAt >= 0 && code.trim());
    const opensMultilineLiteral =
      state.backtick ||
      state.rawDelimiter !== null ||
      cmakeState.quoted ||
      (cmakeState.bracket && !cmakeState.bracketComment);
    let literalEnd = null;
    if (initialTemplate) {
      literalEnd = state.templateEnd;
    } else if (initialBacktick) {
      const at = raw.indexOf("`");
      if (at >= 0) literalEnd = at + 1;
    } else if (initialRawDelimiter !== null) {
      const close = `)${initialRawDelimiter}"`;
      const at = raw.indexOf(close);
      if (at >= 0) literalEnd = at + close.length;
    }
    // Preserve every character that belongs to a multiline literal. On its
    // closing line, only the suffix after the delimiter receives ordinary
    // trailing-whitespace and appended-comment treatment.
    const protectedLiteral =
      (literalContinuation && literalEnd === null) ||
      (!literalContinuation && commentAt < 0 && opensMultilineLiteral);
    const kind = commentContinuation || startsComment(raw, commentProfile) ? "comment" : "code";
    const key = normalizeComparable(raw, comparison, {
      literal: protectedLiteral,
    });
    const codeText = hasCode ? code : kind === "code" ? raw : "";
    let codeKey = normalizeComparable(codeText, comparison, {
      literal: protectedLiteral,
    });
    if (literalEnd !== null && kind === "code") {
      let suffix = codeText.slice(literalEnd);
      if (comparison.ignoreTrailingWhitespace) suffix = suffix.trimEnd();
      codeKey = codeText.slice(0, literalEnd) + suffix;
    }
    return {
      raw,
      key,
      codeKey,
      commentKey: normalizeComparable(comment, comparison),
      hasComment: commentAt >= 0,
      protectedLiteral,
      blank: !raw.trim(),
      kind,
    };
  });
}
