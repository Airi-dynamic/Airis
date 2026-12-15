/** Documentation lookup labels, independent of source definition/reference indexes. */
export const SYMBOL_FIELDS = new Set(["symbol", "primary_symbol", "secondary_symbol"]);

function token(value, location) {
  let result = String(value).trim();
  if (result.startsWith("`") && result.endsWith("`")) result = result.slice(1, -1).trim();
  if (!result || /[\r\n]/u.test(result)) throw Error(`${location}: 符号不能为空或跨行`);
  return result;
}

function singleSymbol(value, location) {
  // Commas inside templates/signatures are part of one C++ symbol. Top-level
  // list punctuation is not. Keep old `symbol` values untouched for compatibility.
  let depth = 0;
  for (const char of value.replace(/operator\s*[,|]/gu, "operator")) {
    if ("<([{".includes(char)) depth++;
    else if (">)]}".includes(char)) depth = Math.max(0, depth - 1);
    else if (!depth && /[,;，；、·|]/u.test(char))
      throw Error(`${location}: 每个符号字段只接受一个符号，不接受并列清单`);
  }
}

/** Read only declared fields; callers retain ownership of their complete DSL grammar. */
export function parseNavigationSymbols(body, { kind = "section", location = kind } = {}) {
  let primarySymbol = "";
  let hasPrimary = false;
  let primarySymbolSuppressed = false;
  const legacy = [],
    secondary = [];
  for (const line of String(body).split(/\r?\n/u)) {
    if (/^context:\s*$/u.test(line)) break;
    const match = /^(symbol|primary_symbol|secondary_symbol):\s*(.*?)\s*$/u.exec(line);
    if (!match) continue;
    const value = token(match[2], location);
    if (match[1] !== "symbol") singleSymbol(value, location);
    if (match[1] === "primary_symbol") {
      if (hasPrimary) throw Error(`${location}: primary_symbol 只能出现一次`);
      if (/^\[.*\]$/u.test(value)) throw Error(`${location}: primary_symbol 只接受一个符号，不接受数组`);
      if (value === "none") {
        if (kind !== "section")
          throw Error(`${location}: 显式无主仅用于 Section；代码 Context 应选择实际符号或省略字段`);
        primarySymbolSuppressed = true;
      } else primarySymbol = value;
      hasPrimary = true;
    } else if (match[1] === "symbol") {
      // Old Sections applied path-style cleanup even to labels such as +08:00.
      // Keep the old lookup spelling and the original, untruncated declaration.
      if (kind === "section") {
        const old = value
          .replace(/^@/u, "")
          .replace(/:L?\d+(?:-L?\d+)?$/u, "")
          .trim();
        if (old && old !== value) legacy.push(old);
      }
      legacy.push(value);
    } else secondary.push(value);
  }
  // Legacy Context used a Map and therefore kept the last value. Preserve that
  // interpretation, but retain every earlier label as a searchable secondary.
  if (!hasPrimary && kind === "context") primarySymbol = legacy.at(-1) ?? "";
  const secondarySymbols = [...new Set([...legacy, ...secondary])].filter((s) => s !== primarySymbol);
  return {
    primarySymbol,
    ...(primarySymbolSuppressed ? { primarySymbolSuppressed: true } : {}),
    secondarySymbols,
    symbols: [...(primarySymbol ? [primarySymbol] : []), ...secondarySymbols],
    symbolWarnings: legacy.length
      ? [
          `${location}: 旧 symbol 字段请迁移为 primary_symbol / secondary_symbol${kind === "context" && legacy.length > 1 ? "；已保留末项主符号及此前全部次要符号" : ""}`,
        ]
      : [],
  };
}

/** Only directly owned contexts participate; descendants never leak into a parent. */
export function resolveSectionSymbols(section, contexts = []) {
  const primaries = [...new Set(contexts.map((c) => c.primarySymbol).filter(Boolean))];
  const primarySymbol = section.primarySymbolSuppressed
    ? ""
    : section.primarySymbol || (primaries.length === 1 ? primaries[0] : "");
  const secondarySymbols = [
    ...new Set(
      [
        ...(section.secondarySymbols ?? section.symbols ?? []),
        ...contexts.flatMap((c) => [c.primarySymbol, ...(c.secondarySymbols ?? [])]),
      ].filter(Boolean),
    ),
  ].filter((s) => s !== primarySymbol);
  return {
    primarySymbol,
    secondarySymbols,
    symbols: [...(primarySymbol ? [primarySymbol] : []), ...secondarySymbols],
  };
}
