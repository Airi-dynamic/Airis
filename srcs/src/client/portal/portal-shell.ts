/** Resource and syntax limits for the browser-resident documentation shell. */
import { PUBLIC_CONFIG } from "../../shared/public-config";
export const SHELL_LIMITS = Object.freeze(PUBLIC_CONFIG.terminal.limits);

export class ShellSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShellSyntaxError";
  }
}

export type TokenizeOptions = { partial?: boolean };

/**
 * A small, deterministic shell lexer. It deliberately rejects operators that the
 * documentation shell cannot execute instead of displaying them as if they worked.
 */
export function tokenizeCommand(source: string, options: TokenizeOptions = {}): string[] {
  if (source.length > SHELL_LIMITS.commandLength)
    throw new ShellSyntaxError(`command exceeds ${SHELL_LIMITS.commandLength} characters`);
  if (source.includes("\0")) throw new ShellSyntaxError("NUL bytes are not permitted");

  const tokens: string[] = [];
  let value = "";
  let tokenStarted = false;
  let quote: "" | "'" | '"' = "";
  let escaping = false;
  const push = () => {
    if (!tokenStarted) return;
    tokens.push(value);
    value = "";
    tokenStarted = false;
    if (tokens.length > SHELL_LIMITS.tokenCount)
      throw new ShellSyntaxError(`too many arguments (maximum ${SHELL_LIMITS.tokenCount})`);
  };

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (escaping) {
      value += char;
      tokenStarted = true;
      escaping = false;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = "";
      else {
        value += char;
        tokenStarted = true;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = "";
      else if (char === "\\" && ['"', "\\"].includes(source[index + 1] ?? "")) escaping = true;
      else if (char === "\\") {
        value += char;
        tokenStarted = true;
      } else {
        value += char;
        tokenStarted = true;
      }
      continue;
    }
    if (char === "\\") {
      escaping = true;
      tokenStarted = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      tokenStarted = true;
      continue;
    }
    if (/\s/u.test(char)) {
      push();
      continue;
    }
    if (";|<>&".includes(char)) {
      if (options.partial) {
        value += char;
        tokenStarted = true;
        continue;
      }
      throw new ShellSyntaxError(`operator '${char}' is not supported by this read-only shell`);
    }
    value += char;
    tokenStarted = true;
  }

  if (!options.partial) {
    if (quote) throw new ShellSyntaxError(`unterminated ${quote === "'" ? "single" : "double"} quote`);
    if (escaping) throw new ShellSyntaxError("trailing escape character");
  } else if (escaping) value += "\\";
  push();
  return tokens;
}

export function boundedHistory(history: string[], command: string): string[] {
  if (history[history.length - 1] === command) return history;
  return [...history, command].slice(-SHELL_LIMITS.historyEntries);
}
