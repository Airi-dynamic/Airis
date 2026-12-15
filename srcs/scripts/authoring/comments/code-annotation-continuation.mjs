import { parse } from "@babel/parser";

/** Recognize complete JavaScript and TypeScript operations before sharing a
 * statement's explanation. A sliced or unparseable excerpt keeps row checks. */
export function javascriptContinuationGroups(sourceLines, language) {
  let program;
  try {
    ({ program } = parse(sourceLines.join("\n"), {
      sourceType: "unambiguous",
      plugins: language === "typescript" ? ["typescript", "jsx"] : ["jsx"],
      allowReturnOutsideFunction: true,
      allowUndeclaredExports: true,
      attachComment: false,
    }));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return [];
  }

  // Each argument can be an operand of the same operation. Callbacks, object
  // construction, assignments, and nested calls retain their own explanations.
  function operand(node) {
    if (!node) return false;
    switch (node.type) {
      case "Identifier":
      case "ThisExpression":
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
      case "NullLiteral":
      case "BigIntLiteral":
      case "RegExpLiteral":
        return true;
      case "MemberExpression":
      case "OptionalMemberExpression":
        return operand(node.object) && operand(node.property);
      default:
        return false;
    }
  }
  function singleOperation(expression) {
    if (expression?.type === "AwaitExpression") expression = expression.argument;
    return (
      ["CallExpression", "OptionalCallExpression", "NewExpression"].includes(expression?.type) &&
      operand(expression.callee) &&
      expression.arguments.every(operand)
    );
  }

  const groups = [];
  function visit(node) {
    const { type, loc } = node;
    if (!loc) return;
    const first = loc.start.line - 1,
      last = loc.end.line - 1;
    if (last <= first) return;
    let declaration = node;
    if (type === "ExportNamedDeclaration" && node.declaration) declaration = node.declaration;
    const expression =
      declaration.type === "VariableDeclaration" &&
      declaration.declarations.length === 1 &&
      declaration.declarations[0].id.type === "Identifier"
        ? declaration.declarations[0].init
        : type === "ReturnStatement"
          ? node.argument
          : type === "ExpressionStatement"
            ? node.expression
            : null;
    if (
      (type === "ImportDeclaration" ||
        (type === "ExportNamedDeclaration" && node.source) ||
        singleOperation(expression)) &&
      !sourceLines[first].slice(0, loc.start.column).trim() &&
      /^\s*(?:\/\/.*)?$/u.test(sourceLines[last].slice(loc.end.column))
    ) {
      // A module name is shared syntax, but each imported or re-exported
      // binding can have its own role. Keep its physical rows independent.
      const bindingLines = new Set();
      for (const { loc: binding } of node.specifiers ?? []) {
        for (let line = binding.start.line - 1; line < binding.end.line; line++) bindingLines.add(line);
      }
      const lines = [];
      for (let line = first; line <= last; line++) if (!bindingLines.has(line)) lines.push(line);
      groups.push({
        lines,
        annotationLines: [first, last],
      });
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.loc) visit(child);
      } else if (value?.loc) visit(value);
    }
  }
  visit(program);
  return groups;
}

/** Conservative C++ physical-row groups for one declaration/expression only.
 * Input rows have already passed the shared native comment lexer. No source
 * bytes or comments are rewritten here, and other languages are not admitted.
 */
export function cppContinuationGroups(rows) {
  // Some source-owned .list files are included directly inside an array
  // initializer. They contain only comma-separated integer literals, not
  // independent operations. Require that every code row has that exact data
  // grammar; any name, directive or operator leaves normal checking intact.
  const dataRows = rows.flatMap((row, line) => (row.kind === "code" && !row.blank ? [{ row, line }] : []));
  const integerList =
    /^\s*[+-]?(?:0[xX][\da-fA-F]+|\d+)[uUlL]*(?:\s*,\s*[+-]?(?:0[xX][\da-fA-F]+|\d+)[uUlL]*)*\s*,?\s*$/u;
  if (dataRows.length > 1 && dataRows.every(({ row }) => integerList.test(row.codeKey ?? row.raw)))
    return [{ lines: dataRows.map(({ line }) => line), invalid: false }];
  if (dataRows.length && integerList.test(dataRows[0].row.codeKey ?? dataRows[0].row.raw)) return [];
  const groups = [];
  let current = null,
    parens = 0,
    brackets = 0,
    bracesInExpression = 0;
  let rawEnd = null,
    quote = null,
    escaped = false,
    macro = false;
  const begin = (line) => {
    if (!current) current = { lines: new Set(), prefix: "", invalid: false, initializer: false };
    current.lines.add(line);
  };
  const finish = () => {
    if (current) groups.push({ lines: [...current.lines], invalid: current.invalid });
    current = null;
  };
  for (const [line, row] of rows.entries()) {
    const text = row.codeKey ?? row.raw;
    if (!rawEnd && !quote && (macro || /^\s*#/u.test(text))) {
      if (current) current.invalid = true;
      finish();
      parens = brackets = bracesInExpression = 0;
      macro = /\\\s*$/u.test(text);
      continue;
    }
    for (let at = 0; at < text.length; at++) {
      const char = text[at];
      if (rawEnd) {
        begin(line);
        const end = text.indexOf(rawEnd, at);
        if (end < 0) break;
        at = end + rawEnd.length - 1;
        rawEnd = null;
        continue;
      }
      if (quote) {
        begin(line);
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === quote) quote = null;
        continue;
      }
      const raw = /^(?:u8|u|U|L)?R"([^\s()\\]*)\(/u.exec(text.slice(at));
      if (raw) {
        begin(line);
        current.prefix += " literal ";
        rawEnd = `)${raw[1]}"`;
        at += raw[0].length - 1;
        continue;
      }
      if (char === '"' || char === "'") {
        begin(line);
        current.prefix += " literal ";
        quote = char;
        continue;
      }
      if (/\s/u.test(char)) {
        if (current) current.prefix += " ";
        continue;
      }
      // A closing block belongs to the surrounding scope, not the next item.
      if (char === "}" && !bracesInExpression && !parens && !brackets) {
        if (current) current.invalid = true;
        finish();
        continue;
      }
      if (char === "{" && !current && !parens && !brackets && !bracesInExpression) continue;
      begin(line);
      current.prefix += char;
      if (char === "=" && !parens && !brackets && !/[=!<>]/u.test(text[at - 1] ?? "") && text[at + 1] !== "=")
        current.initializer = true;
      if (char === "(") parens++;
      else if (char === "[") brackets++;
      else if (char === ")") {
        if (--parens < 0) {
          current.invalid = true;
          parens = 0;
        }
        // An unbraced controlled statement is a separate responsibility. Do
        // not let an if/for/while explanation admit the subsequent body.
        if (
          !parens &&
          !brackets &&
          !bracesInExpression &&
          /^\s*(?:else\s+)?(?:if(?:\s+constexpr)?|for|while|switch|catch)\s*\(/u.test(current.prefix)
        )
          finish();
      } else if (char === "]") {
        if (--brackets < 0) {
          current.invalid = true;
          brackets = 0;
        }
      } else if (char === "{") {
        if (parens || brackets || bracesInExpression) {
          // A lambda/braced initializer inside a call may contain independent
          // statements. Decline the whole expression rather than hiding them.
          if (parens || brackets || /\]\s*(?:\([^)]*\))?\s*\{$/u.test(current.prefix)) current.invalid = true;
          bracesInExpression++;
        } else if (current.initializer) {
          // A plain aggregate initializer is one value. Its comma-separated
          // numbers/strings are not statements. Lambdas and statement
          // expressions below remain ineligible.
          bracesInExpression = 1;
        } else finish(); // signature/control/type header only; never its body
      } else if (char === "}" && bracesInExpression) bracesInExpression--;
      else if (char === ";" && !parens && !brackets && !bracesInExpression) finish();
      else if (char === ";" && bracesInExpression) current.invalid = true;
      else if (
        char === ":" &&
        text[at - 1] !== ":" &&
        text[at + 1] !== ":" &&
        !parens &&
        !brackets &&
        !bracesInExpression &&
        /^\s*(?:case\s|default\s*:|public\s*:|private\s*:|protected\s*:)/u.test(current.prefix)
      )
        finish();
    }
    // Ordinary C++ quoted literals cannot span a physical newline without an
    // escape. Malformed/truncated input is not a basis for broader admission.
    if (quote && !escaped) {
      if (current) current.invalid = true;
      quote = null;
    }
    escaped = false;
  }
  // An incomplete signature/call at an excerpt boundary proves no group.
  const uses = new Map();
  for (const group of groups) for (const line of group.lines) uses.set(line, (uses.get(line) ?? 0) + 1);
  return groups.filter(
    (group) => !group.invalid && group.lines.length > 1 && group.lines.every((line) => uses.get(line) === 1),
  );
}

/** Python implicit/explicit continuations stop at a balanced logical newline.
 * A suite header stops at its colon, before any controlled statement. */
export function pythonContinuationGroups(rows) {
  const groups = [];
  let current = null,
    depth = 0,
    quote = null,
    triple = false,
    escaped = false;
  let standaloneDoc = false,
    docText = "";
  const begin = (line) => {
    current ??= { lines: new Set(), invalid: false };
    current.lines.add(line);
  };
  const finish = () => {
    if (current)
      groups.push({
        ...current,
        lines: [...current.lines],
        ...(standaloneDoc ? { literalDocumentation: docText } : {}),
      });
    current = null;
    standaloneDoc = false;
    docText = "";
  };
  for (const [line, row] of rows.entries()) {
    const text = row.codeKey ?? row.raw;
    if (row.kind === "comment" || row.blank) continue;
    const opening = !current && /^\s*(?:[rRuU])?("""|''')/u.exec(text);
    if (opening) {
      standaloneDoc = true;
      docText = "";
    }
    let continued = false;
    for (let at = 0; at < text.length; at++) {
      const char = text[at];
      if (quote) {
        begin(line);
        if (escaped) {
          escaped = false;
          if (standaloneDoc) docText += char;
          continue;
        }
        if (char === "\\") {
          escaped = true;
          continue;
        }
        if (text.startsWith(quote, at)) {
          at += quote.length - 1;
          quote = null;
          if (standaloneDoc && text.slice(at + 1).trim()) standaloneDoc = false;
        } else if (standaloneDoc) docText += char;
        continue;
      }
      if (/\s/u.test(char)) continue;
      begin(line);
      const marker = /^("""|''')/u.exec(text.slice(at));
      if (marker) {
        quote = marker[1];
        triple = true;
        at += 2;
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        triple = false;
        continue;
      }
      if (/^(?:lambda)\b/u.test(text.slice(at))) current.invalid = true;
      if ("([{ ".includes(char)) depth++;
      else if (")]}".includes(char)) {
        if (--depth < 0) {
          current.invalid = true;
          depth = 0;
        }
      } else if ((char === ":" || char === ";") && depth === 0) finish();
      else if (char === "\\" && !text.slice(at + 1).trim()) continued = true;
    }
    if (standaloneDoc) docText += "\n";
    if (quote && !triple && !escaped) {
      if (current) current.invalid = true;
      quote = null;
    }
    escaped = false;
    if (!quote && depth === 0 && !continued) finish();
  }
  const uses = new Map();
  for (const group of groups) for (const line of group.lines) uses.set(line, (uses.get(line) ?? 0) + 1);
  return groups.filter(
    (group) =>
      !group.invalid &&
      (group.lines.length > 1 || group.literalDocumentation) &&
      group.lines.every((line) => uses.get(line) === 1),
  );
}

/** Shell multiline literals belong to one command, not one command per row.
 * Only comments lexed outside quotes/here-doc payloads may explain the group.
 * Compound commands, substitutions and multiple here-documents stay checked
 * conservatively rather than inheriting a neighboring explanation. */
export function shellContinuationGroups(rows) {
  const groups = [];
  let current = null,
    quote = null,
    escaped = false,
    heredoc = null;
  const begin = (line) => {
    current ??= { lines: new Set(), annotationLines: new Set(), invalid: false };
    current.lines.add(line);
  };
  const finish = () => {
    if (current)
      groups.push({ ...current, lines: [...current.lines], annotationLines: [...current.annotationLines] });
    current = null;
  };
  for (const [line, row] of rows.entries()) {
    const text = row.raw;
    if (heredoc) {
      begin(line);
      const candidate = heredoc.tabs ? text.replace(/^\t+/u, "") : text;
      if (candidate === heredoc.end) {
        heredoc = null;
        finish();
      } else if (!heredoc.quoted && /\$\(|`/u.test(text)) current.invalid = true;
      continue;
    }
    let continued = false,
      pending = null;
    for (let at = 0; at < text.length; at++) {
      const char = text[at];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\" && quote !== "'") {
        escaped = true;
        if (!text.slice(at + 1).trim()) continued = true;
        continue;
      }
      if (quote) {
        begin(line);
        if (char === quote) quote = null;
        else if (quote === '"' && (text.startsWith("$(", at) || char === "`")) current.invalid = true;
        continue;
      }
      if (/\s/u.test(char)) continue;
      if (char === "#" && (at === 0 || /\s/u.test(text[at - 1]))) {
        if (current) current.annotationLines.add(line);
        break;
      }
      begin(line);
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === ";" || char === "|" || char === "&" || char === "`" || text.startsWith("$(", at))
        current.invalid = true;
      if (text.startsWith("<<", at) && text[at + 2] !== "<") {
        const match = /^<<(-)?\s*(['"]?)([A-Za-z_][\w]*)\2/u.exec(text.slice(at));
        if (!match || pending) {
          current.invalid = true;
          continue;
        }
        pending = { tabs: Boolean(match[1]), quoted: Boolean(match[2]), end: match[3] };
        at += match[0].length - 1;
      }
    }
    escaped = false;
    if (pending) {
      heredoc = pending;
      continue;
    }
    if (!quote && !continued) finish();
  }
  return groups.filter((group) => !group.invalid && group.lines.length > 1);
}
