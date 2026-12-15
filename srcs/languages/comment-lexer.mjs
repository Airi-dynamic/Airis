/** Pure comment boundaries shared by display formatting and frozen-source comparison.
 * Callers own lexical state; this module performs no configuration or source reads. */
function rawStringStart(line, index) {
  if (line[index] !== "R" || line[index + 1] !== '"') return null;
  const open = line.indexOf("(", index + 2);
  if (open === -1 || open - (index + 2) > 16) return null;
  const delimiter = line.slice(index + 2, open);
  if (/[\s()\\]/u.test(delimiter)) return null;
  return { delimiter, nextIndex: open + 1 };
}

/** Find the end of a regexp token where the local syntax permits an operand.
 * An excerpt can start mid-expression. In an ambiguous position only a
 * member access after the closing slash proves the regexp spelling. */
export function regexpLiteralEnd(line, start, language) {
  if (line[start] !== "/" || line[start - 1] === "\\" || /[/*]/u.test(line[start + 1] ?? "")) return start;
  const before = line.slice(0, start).trimEnd();
  if (language !== "awk" && line[start - 1] === "<") return start; // JSX closing tag
  const expectsOperand =
    /(?:[=(,:;[!&|?~%^<>*]|(?<!\+)\+|(?<!-)-)$/u.test(before) ||
    /(?:^|[^\w$.])(?:return|throw|case|yield|await|typeof|void|delete|in|of|instanceof)$/u.test(before);
  let inClass = false;
  for (let index = start + 1; index < line.length; index++) {
    const char = line[index];
    if (char === "\\") index++;
    else if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) {
      if (line[index + 1] === "/") return start;
      const flags = language === "awk" ? "" : /^[dgimsuvy]*/u.exec(line.slice(index + 1))[0];
      const end = index + 1 + flags.length;
      const after = line.slice(end);
      if (/^[\w$]/u.test(after)) return start;
      return !before || expectsOperand || /^\.[A-Za-z_$]/u.test(after) ? end : start;
    }
  }
  return start;
}

/** Read the protected portion of a JS template, including nested
 * interpolations. Call again with the same stack on the next physical row. */
export function javascriptTemplateEnd(line, index, stack) {
  while (index < line.length && stack.length) {
    const current = stack.at(-1);
    const char = line[index++];
    if (current.kind === "text") {
      if (char === "\\") index++;
      else if (char === "`") stack.pop();
      else if (char === "$" && line[index] === "{") {
        index++;
        stack.push({ kind: "expression", braces: 1 });
      }
    } else if (current.kind === "comment") {
      if (char === "*" && line[index] === "/") {
        index++;
        stack.pop();
      }
    } else if (char === "`") {
      stack.push({ kind: "text" });
    } else if (char === '"' || char === "'") {
      while (index < line.length) {
        const next = line[index++];
        if (next === "\\") index++;
        else if (next === char) break;
      }
    } else if (char === "/" && line[index] === "/") {
      return line.length;
    } else if (char === "/" && line[index] === "*") {
      index++;
      stack.push({ kind: "comment" });
    } else if (char === "/") {
      const end = regexpLiteralEnd(line, index - 1, "javascript");
      if (end > index) index = end;
    } else if (char === "{") {
      current.braces++;
    } else if (char === "}" && --current.braces === 0) {
      stack.pop();
    }
  }
  return Math.min(index, line.length);
}

const C_SCANNER = Object.freeze({
  lexer: "c",
  markers: ["//"],
  block: ["/*", "*/"],
  rawStrings: true,
  backticks: true,
});

/** Return the first lexical `//` line comment, or -1. C 族语义，供摘抄比对复用。 */
export function findLineComment(line, state = { blockComment: false, rawDelimiter: null, backtick: false }) {
  return findSlashComment(line, state, C_SCANNER);
}

function findSlashComment(line, state, profile) {
  const markers = profile.markers;
  const [blockOpen, blockClose] = profile.block ?? [null, null];
  let index = 0;
  while (index < line.length) {
    if (state.javascriptTemplate?.length) {
      index = javascriptTemplateEnd(line, index, state.javascriptTemplate);
      if (state.javascriptTemplate.length) return -1;
      state.backtick = false;
      state.templateEnd = index;
      continue;
    }
    if (state.backtick) {
      const end = line.indexOf("`", index);
      if (end === -1) return -1;
      state.backtick = false;
      index = end + 1;
      continue;
    }

    if (state.rawDelimiter !== null) {
      const close = `)${state.rawDelimiter}"`;
      const end = line.indexOf(close, index);
      if (end === -1) return -1;
      state.rawDelimiter = null;
      index = end + close.length;
      continue;
    }

    if (state.blockComment) {
      const end = line.indexOf(blockClose ?? "*/", index);
      if (end === -1) return -1;
      state.blockComment = false;
      index = end + (blockClose ?? "*/").length;
      continue;
    }

    if (profile.rawStrings) {
      const raw = rawStringStart(line, index);
      if (raw !== null) {
        state.rawDelimiter = raw.delimiter;
        index = raw.nextIndex;
        continue;
      }
    }

    const marker = markers.find((value) => line.startsWith(value, index));
    if (marker !== undefined) return index;
    if (blockOpen !== null && line.startsWith(blockOpen, index)) {
      state.blockComment = true;
      index += blockOpen.length;
      continue;
    }
    const char = line[index];
    if (profile.regexp) {
      const end = regexpLiteralEnd(line, index, profile.regexp);
      if (end !== index) {
        index = end;
        continue;
      }
    }
    if (char === '"' || char === "'") {
      const quote = char;
      index += 1;
      while (index < line.length) {
        if (line[index] === "\\") {
          index += 2;
        } else if (line[index] === quote) {
          index += 1;
          break;
        } else {
          index += 1;
        }
      }
      continue;
    }
    /* Go 的反引号原始字符串（还可跨行）：`//` 在其中是普通文本，不得当作注释；
       未闭合时把状态留到下一行，与 rawDelimiter 的跨行处理一致。 */
    if (profile.backticks && char === "`") {
      if (profile.regexp === "javascript") {
        state.javascriptTemplate = [{ kind: "text" }];
        state.backtick = true;
        index++;
        continue;
      }
      const end = line.indexOf("`", index + 1);
      if (end === -1) {
        state.backtick = true;
        return -1;
      }
      index = end + 1;
      continue;
    }
    index += 1;
  }
  return -1;
}

/** 通用行注释起点，或 -1：marker 可以是 `#`、`--`、`;`、`//`。
 *
 * profile.wordStart 要求 marker 位于词首（行首或空白之后）：`a#b`、`url#frag`
 * 都是数据。引号内的 marker 按 quote 状态跳过；shell 另外跳过 `${...}` 参数展开，
 * 因为 `${var#pattern}` 里的 # 属于参数语法。没有注释语法的记录块（profile
 * .trailingSpace）再要求 marker 之后也是空白或行尾，`#9138`、`#fff` 保持原样。
 *
 * 引号只在行内配对：跨行的引号内容（YAML 多行标量）在这里按普通行处理，
 * 代价是这类行上的 marker 可能被当成注释，收益是不会因为一个未闭合引号让整段
 * 围栏的注释都检测不到。
 */
function findHashComment(line, state, profile) {
  const markers = profile.markers;
  /* 整行注释（只有空白在 marker 之前）不参与对齐：它是独立成行的注释，右侧的
     `# bad code` 之类文本仍在注释里，不能当成第二个注释起点。返回 -1 同时
     让调用方断开当前对齐组。 */
  const firstToken = line.trimStart();
  if (markers.some((marker) => firstToken.startsWith(marker))) return -1;
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (state.quote !== null) {
      if (profile.escapes && char === "\\") {
        index += 2;
        continue;
      }
      if (char === state.quote) state.quote = null;
      index += 1;
      continue;
    }
    if (profile.escapes && char === "\\") {
      index += 2;
      continue;
    }
    if (profile.expansions && char === "$" && line[index + 1] === "{") {
      let depth = 1;
      index += 2;
      while (index < line.length && depth > 0) {
        if (line[index] === "{") depth += 1;
        else if (line[index] === "}") depth -= 1;
        index += 1;
      }
      continue;
    }
    if (profile.quotes && (char === '"' || char === "'")) {
      state.quote = char;
      index += 1;
      continue;
    }
    if (profile.regexp) {
      const end = regexpLiteralEnd(line, index, profile.regexp);
      if (end !== index) {
        index = end;
        continue;
      }
    }
    const marker = markers.find((value) => line.startsWith(value, index));
    if (marker !== undefined && (!profile.wordStart || index === 0 || /[ \t]/u.test(line[index - 1]))) {
      const after = line[index + marker.length];
      if (!profile.trailingSpace || after === undefined || after === " " || after === "\t") return index;
    }
    index += 1;
  }
  return -1;
}

/** 按画像找注释起点。state 在两个词法家族里分别是 C 族与通用行的状态对象。 */
export function findComment(line, state, profile) {
  return profile.lexer === "c"
    ? findSlashComment(line, state, profile)
    : findHashComment(line, state, profile);
}
