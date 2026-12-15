/** Shared cursor-aware command assistance. Suggestions are inert until explicitly accepted. */
export interface Candidate {
  value: string;
  description: string;
  kind?: string;
  start?: number;
  end?: number;
}
export interface Token {
  start: number;
  end: number;
  value: string;
  quote: string;
}
export function commandTokens(text: string): Token[] {
  const result: Token[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i++;
      continue;
    }
    const start = i;
    let quote = "",
      value = "",
      opened = "";
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        value += text[++i];
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        if (!quote) {
          quote = ch;
          if (i === start) opened = ch;
          i++;
          continue;
        }
        if (quote === ch) {
          quote = "";
          i++;
          continue;
        }
      }
      if (!quote && /\s/.test(ch)) break;
      value += ch;
      i++;
    }
    result.push({ start, end: i, value, quote: opened });
  }
  return result;
}
export function completionToken(text: string, cursor = text.length) {
  const tokens = commandTokens(text);
  const found = tokens.find((t) => t.start <= cursor && cursor <= t.end);
  const end = found?.end ?? cursor;
  let start = found?.start ?? cursor,
    quote = found?.quote ?? "";
  const raw = text.slice(start, cursor),
    equal = raw.startsWith("--") ? raw.indexOf("=") : -1;
  if (equal >= 0) {
    start += equal + 1;
    quote = /^["']/.test(text[start] || "") ? text[start] : "";
  }
  if (text[start] === ":" && start === 0) start++;
  return {
    start,
    end,
    quote,
    current: commandTokens(text.slice(start, cursor))[0]?.value ?? "",
    index: tokens.filter((t) => t.end < start).length,
    tokens,
  };
}
function distance(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)),
  );
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + Number(a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}
export function matchRank(query: string, value: string) {
  const q = query.toLowerCase(),
    v = value.toLowerCase();
  if (q === v) return 0;
  if (!q || v.startsWith(q)) return 1;
  const at = v.indexOf(q);
  if (at > 0 && /[\s_@/.-]/.test(v[at - 1])) return 2;
  if (at >= 0) return 3;
  let k = 0;
  for (const ch of v) if (ch === q[k]) k++;
  if (k === q.length) return 4;
  const d = distance(q, v);
  return q.length >= 2 && d <= Math.max(1, Math.floor(q.length * 0.25)) ? 5 + d / 10 : Infinity;
}
export function rankCandidates(items: Candidate[], query: string) {
  return [...new Map(items.map((c) => [c.value, c])).values()]
    .filter((c) => Number.isFinite(matchRank(query, c.value)))
    .sort(
      (a, b) =>
        matchRank(query, a.value) - matchRank(query, b.value) ||
        a.value.length - b.value.length ||
        a.value.localeCompare(b.value),
    );
}
export function replaceCompletion(text: string, cursor: number, candidate: Candidate) {
  const token = completionToken(text, cursor);
  const start = candidate.start ?? token.start,
    end = candidate.end ?? token.end;
  const quote = token.quote || (/\s/.test(candidate.value) ? '"' : "");
  const replacement = quote
    ? quote + candidate.value.replaceAll("\\", "\\\\").replaceAll(quote, "\\" + quote) + quote
    : candidate.value;
  return { value: text.slice(0, start) + replacement + text.slice(end), cursor: start + replacement.length };
}
export class CommandAssist {
  items: Candidate[] = [];
  index = 0;
  open = false;
  update(text: string, cursor: number, items: Candidate[]) {
    const range = completionToken(text, cursor);
    this.items = rankCandidates(items, range.current).map((item) => ({
      ...item,
      start: item.start ?? range.start,
      end: item.end ?? range.end,
    }));
    this.index = Math.min(this.index, Math.max(0, this.items.length - 1));
    return this.items;
  }
  move(direction: number) {
    if (this.items.length) this.index = (this.index + direction + this.items.length) % this.items.length;
    this.open = !!this.items.length;
  }
  close() {
    this.open = false;
    this.index = 0;
  }
  accept(text: string, cursor: number, candidate = this.items[this.index]) {
    return candidate ? replaceCompletion(text, cursor, candidate) : { value: text, cursor };
  }
  predict(text: string, cursor: number, history: readonly string[] = []) {
    if (cursor !== text.length || !text) return "";
    const historical = [...history].reverse().find((h) => h !== text && h.startsWith(text));
    if (historical) return historical.slice(text.length);
    const c = this.items[this.index];
    if (!c) return "";
    const r = this.accept(text, cursor, c);
    return r.value.startsWith(text) ? r.value.slice(text.length) : "";
  }
}
export interface ArgumentSpec {
  name: string;
  description: string;
  optional?: boolean;
  default?: string | number;
  min?: number;
  max?: number;
  values?: readonly { value: string; description: string }[];
}
export interface CommandSpec {
  name: string;
  aliases?: readonly string[];
  description: string;
  args?: readonly ArgumentSpec[];
  examples?: readonly string[];
}
export const commandUsage = (c: CommandSpec) =>
  [c.name, ...(c.args || []).map((a) => (a.optional ? `[${a.name}]` : `<${a.name}>`))].join(" ");
export function commandHelp(c: CommandSpec) {
  return [
    commandUsage(c),
    c.description,
    ...(c.aliases?.length ? [`ALIASES: ${c.aliases.join(", ")}`] : []),
    ...(c.args || []).map(
      (a) =>
        `${a.name}: ${a.description}${a.default !== undefined ? ` / DEFAULT ${a.default}` : ""}${a.min !== undefined ? ` / RANGE ${a.min}–${a.max}` : ""}${a.values ? "\n" + a.values.map((v) => `  ${v.value} — ${v.description}`).join("\n") : ""}`,
    ),
    ...(c.examples || []).map((e) => `  ${e}`),
  ].join("\n");
}
export function validateArguments(c: CommandSpec, args: string[]) {
  const specs = c.args || [];
  if (args.length > specs.length) throw new Error(commandHelp(c));
  specs.forEach((a, i) => {
    const v = args[i];
    if (v === undefined) {
      if (!a.optional) throw new Error(commandHelp(c));
      return;
    }
    if (
      a.min !== undefined &&
      (!Number.isFinite(Number(v)) || Number(v) < a.min || Number(v) > (a.max ?? Infinity))
    )
      throw new Error(commandHelp(c));
    if (a.values && !a.values.some((item) => item.value === v)) throw new Error(commandHelp(c));
  });
}
