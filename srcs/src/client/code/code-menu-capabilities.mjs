/** Command capability identity shared by cold menus and mounted readers.
 * Definition never implies declaration: gopls is a concrete counterexample. */
export const navigationCapabilities = Object.freeze({
  goto: "definition",
  definitions: "definition",
  declarations: "declaration",
  typeDefinitions: "typeDefinition",
  implementations: "implementation",
  references: "references",
});

export function supportsNavigationAction(capabilities, action) {
  return ["complete", "dynamic"].includes(capabilities?.[navigationCapabilities[action]]);
}

export const unavailableCodeAction = (reason, failed = false) => ({ reason, failed });

export function navigationActionUnavailable(resolved, action, word) {
  if (resolved.variants) return unavailableCodeAction("请先选择历史构建目标。");
  if (action === "source")
    return resolved.sourceOffset !== undefined || historicalSourceFallback(resolved, action)
      ? undefined
      : unavailableCodeAction(resolved.reason);
  if (resolved.uncoveredReason) return unavailableCodeAction(resolved.reason);
  if (!resolved.symbols.length) {
    const capabilities = resolved.capabilities ?? {};
    if (
      capabilities[navigationCapabilities[action]] === "not-applicable" ||
      (Object.keys(capabilities).length > 0 &&
        Object.values(capabilities).every((state) => state === "not-applicable"))
    )
      return unavailableCodeAction("此文件只提供源码阅读，编译时未索引符号关系。");
    if (word === "") return unavailableCodeAction("光标位于空白或标点上，没有可查询的符号。");
    return unavailableCodeAction(
      word
        ? `本次编译没有为「${word.slice(0, 64)}」在这里保存语义位置，无法从此处发起查询。`
        : resolved.reason,
    );
  }
  const relation = action === "goto" ? "definitions" : action;
  const states = resolved.symbols.map((symbol) => symbol.relationStatus?.[relation]);
  const failure = states.indexOf("failed");
  if (failure !== -1) {
    const code = resolved.symbols[failure].relationErrorCodes?.[relation];
    return unavailableCodeAction(
      `编译时的语言服务查询失败${Number.isInteger(code) ? `（错误码 ${code}）` : ""}。`,
      true,
    );
  }
  if (resolved.symbols.some((symbol) => symbol.available?.[relation])) return;
  if (states.includes("result"))
    return unavailableCodeAction("索引记录了查询结果，但缺少可打开的位置。", true);
  const reasons = resolved.symbols.map((symbol) => symbol.relationReasons?.[relation]);
  if (states.includes("out-of-scope"))
    return unavailableCodeAction(
      reasons.includes("external-source-outside-index")
        ? "目标位于本次编译未索引的外部依赖中。"
        : "查询目标位于当前文档的索引范围之外。",
    );
  if (
    reasons.includes("constant-has-no-implementation") ||
    (action === "implementations" && resolved.symbols.every((symbol) => symbol.kind === "const"))
  )
    return unavailableCodeAction("此符号是常量，没有函数实现。");
  if (states.includes("queried-empty")) {
    if (relation === "typeDefinitions" && reasons.includes("no-named-type-definition"))
      return unavailableCodeAction("语言服务无法从此 Go 符号的类型推导出一个可跳转的命名类型。");
    return unavailableCodeAction(
      {
        definitions: "语言服务识别了此符号，但没有返回带源码坐标的定义。",
        declarations: "此符号的查询结果未提供独立于定义的声明位置。",
        typeDefinitions: "语言服务识别了此符号，但未返回可定位到源码的类型声明。",
        implementations: "当前构建索引范围内没有为此符号记录实现位置。",
        references: "当前构建索引范围内没有记录指向此符号的引用位置。",
      }[relation],
    );
  }
  if (
    states.includes("unsupported") ||
    (resolved.capabilities && !supportsNavigationAction(resolved.capabilities, action))
  )
    return unavailableCodeAction(
      relation === "declarations" ? "语言服务不提供独立的声明查询。" : "语言服务未对这里提供这项查询。",
    );
  return unavailableCodeAction("历史索引未保存此位置的这项查询状态，无法确认可跳转的目标。");
}

/** Synchronous metadata for the selected compilation context. Until a build
 * target is selected, the compiler publishes only the shared capabilities;
 * never retain the previous target's actions while an async query is pending. */
export function contextNavigationCapabilities(dataset, fallback = {}, variant = dataset?.symbolVariant) {
  try {
    if (dataset?.symbolsContexts !== undefined && variant) {
      const contexts = JSON.parse(dataset.symbolsContexts);
      return Object.hasOwn(contexts, variant) ? (contexts[variant]?.actions ?? {}) : {};
    }
    return dataset?.symbolsCapabilities !== undefined ? JSON.parse(dataset.symbolsCapabilities) : fallback;
  } catch {
    return {};
  }
}

/** Monaco accepts a caret at a word's trailing edge (including a selected
 * token's end); immutable byte ranges are half-open. Query inside that exact
 * word without moving the caret or collapsing the reader's Copy selection. */
export function staticQueryPosition(model, position) {
  const word = model?.getWordAtPosition?.(position);
  if (!word || word.startColumn >= word.endColumn || position.column !== word.endColumn) return position;
  const text = word.word ?? "",
    last = text.charCodeAt(text.length - 1),
    prior = text.charCodeAt(text.length - 2),
    width = last >= 0xdc00 && last <= 0xdfff && prior >= 0xd800 && prior <= 0xdbff ? 2 : 1;
  return { ...position, column: position.column - width };
}

/** Stored native queries are token-start queries. Keep hover inside that exact
 * word so its original response wins over another enclosing returned range.
 * This is a query coordinate only: never move the caret or Copy selection. */
export function staticHoverPosition(model, position) {
  const word = model?.getWordAtPosition?.(position);
  return word &&
    word.startColumn > 0 &&
    word.startColumn < word.endColumn &&
    position.column >= word.startColumn &&
    position.column <= word.endColumn
    ? { ...position, column: word.startColumn }
    : staticQueryPosition(model, position);
}

/** A verified excerpt still identifies its frozen file when the clicked text
 * is an annotation, not a physical source position. File viewing may start at
 * byte zero; semantic navigation must never acquire an approximate mapping. */
export function historicalSourceFallback(resolved, action, variant = resolved?.variant) {
  if (
    action !== "source" ||
    !resolved?.index ||
    !resolved.file ||
    resolved.sourceOffset !== undefined ||
    resolved.variants ||
    !["comment-only", "no-proven-source-offset"].includes(resolved.uncoveredReason)
  )
    return null;
  return {
    request: {
      op: "resolve",
      index: resolved.index,
      file: resolved.file,
      offset: 0,
      ...(variant ? { variant } : {}),
    },
    notice: "当前位置未关联原文件行号，已打开此版本源码的文件开头。",
  };
}
