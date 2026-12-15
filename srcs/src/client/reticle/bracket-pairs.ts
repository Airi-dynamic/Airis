import { readonlyLanguageConfiguration } from "../code/monaco/monaco-language-configuration.mjs";

interface End {
  column: number;
  char: string;
  // An edge is a continuation of the excerpt, never a synthetic glyph.
  range?: Range;
  edge?: "start" | "end";
  line: string;
  row: number;
  order: number;
}
export interface Pair {
  name: string;
  parent?: Pair;
  open: End;
  close: End;
  depth: number;
  inlineLevel: number;
}

export const sameLine = ({ open, close }: Pair) => !open.edge && !close.edge && open.row === close.row;

/** Keep the compiler's lexical boundaries. Quotes, regexes and even the
 * author's inline explanations may themselves contain balanced brackets. */
export function matchedPairs(pre: HTMLElement) {
  const { brackets } = readonlyLanguageConfiguration(pre.dataset.language);
  const closes = new Map(brackets.map(([a, b]) => [a, b] as const));
  const closing = new Set(closes.values());
  const stack: End[] = [];
  const pairs: Pair[] = [];
  const codeRows: Range[] = [];
  const lines = [...pre.querySelectorAll<HTMLElement>(":scope > code > .line")];
  const lineNumbers = lines.map((line, i) => line.dataset.codeLine ?? String(i + 1));
  const ends: End[] = [];
  const fragment: End[] = [];
  const leading: End[] = [];
  let fragmentStart = 0;
  const edge = (side: "start" | "end", row: number): End => ({
    edge: side,
    row,
    line: lineNumbers[row],
    column: 0,
    char: "",
    order: -1,
  });
  const addPair = (open: End, close: End) => {
    let inlineLevel = 0;
    for (let i = stack.length - 1; i >= 0 && stack[i].row === open.row; i--) inlineLevel++;
    pairs.push({ open, close, depth: 0, name: "", inlineLevel });
  };
  // The first unmatched closer exits the innermost missing scope. Give
  // these scopes columns in reverse order at the head of this fragment.
  const finish = (last: number) => {
    while (stack.length) {
      const close = edge("end", last);
      fragment.push(close);
      addPair(stack.pop()!, close);
    }
    ends.push(...leading.reverse(), ...fragment);
    leading.length = fragment.length = 0;
    fragmentStart = last + 1;
  };
  lines.forEach((line, row) => {
    if (row && Number(lineNumbers[row]) !== Number(lineNumbers[row - 1]) + 1) finish(row - 1);
    let column = 0;
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue ?? "";
      const start = column;
      column += text.length;
      const type = node.parentElement
        ?.closest("[data-airi-token-type]")
        ?.getAttribute("data-airi-token-type");
      // Padding, annotations and trailing separators do not move the last
      // expression into its parent. The entire margin of a line ending in
      // "),", for example, still points to the call closed by that row.
      const first = text.search(/\S/);
      if (!type || type === "1" || first === -1) continue;
      const last = type === "0" ? text.replace(/[,;\s]+$/u, "").length : text.trimEnd().length;
      if (!last) continue;
      if (!codeRows[row]) {
        codeRows[row] = document.createRange();
        codeRows[row].setStart(node, first);
      }
      codeRows[row].setEnd(node, last);
      if (type !== "0") continue;
      for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (!closes.has(char) && !closing.has(char)) continue;
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const end = {
          char,
          range,
          row,
          column: start + i,
          line: lineNumbers[row],
          order: -1,
        };
        if (closes.has(char)) {
          stack.push(end);
        } else if (!stack.length) {
          const open = edge("start", fragmentStart);
          leading.push(open);
          addPair(open, end);
        } else {
          // A mismatched token inside a scope is not an excerpt boundary.
          if (closes.get(stack.at(-1)!.char) !== char) continue;
          addPair(stack.pop()!, end);
        }
        fragment.push(end);
      }
    }
  });
  finish(lines.length - 1);
  ends.forEach((end, i) => (end.order = i));
  const byClose = new Map<End, Pair>();
  for (const pair of pairs) byClose.set(pair.close, pair);
  for (const pair of pairs) {
    const { open } = pair;
    // Use only names actually adjacent to the opener. A block after a
    // parameter list inherits the name at the matching left parenthesis.
    if (open.edge) continue;
    const before = lines[open.row].textContent.slice(0, open.column);
    const previous = byClose.get(ends[open.order - 1]);
    pair.name = before.match(/([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:[=:]\s*)?$/u)?.[1] ?? "";
    if (open.char !== "{") continue;
    // Go control clauses have no outer parentheses. The name immediately
    // before the brace can be the last operand, e.g. "if err != nil {".
    const clause = pre.dataset.language === "go" && before.match(/^\s*(?:\}\s*else\s+)?(if|for|switch)\b/u);
    if (clause) pair.name = clause[1];
    else if (previous?.close.char === ")" && /\)\s*$/.test(before)) {
      pair.name = previous.name;
    }
  }
  return { pairs, codeRows, lines, lineNumbers, ends, hasBrackets: brackets.length > 0 };
}

export function pathTo(pair: Pair) {
  const path: Pair[] = [];
  for (let step: Pair | undefined = pair; step; step = step.parent) path.unshift(step);
  return path;
}

/** Consume delimiters in source order. Every push establishes a parent,
 * including the intermediate pushes between two rendered frames. */
export function scopeReader(pairs: Pair[]) {
  const tokens: number[] = [];
  pairs.forEach(({ open, close }, i) => {
    tokens[open.order] = tokens[close.order] = i;
  });
  const stack: Pair[] = [];
  let order = -1;
  let next = 95;
  const hold = (pair: Pair, opening: boolean) => {
    if ((opening ? pair.open : pair.close).edge) return 0;
    if (pair.open.edge || pair.close.edge) return 180;
    if (pair.open.row === pair.close.row) return opening ? 42 : 56;
    return opening ? 130 : 330;
  };
  const total = pairs.reduce((ms, pair) => ms + hold(pair, true) + hold(pair, false), next);
  const duration = Math.min(total, 4100);
  const advance = (elapsed: number) => {
    const time = elapsed >= duration ? total : (elapsed * total) / duration;
    while (order + 1 < tokens.length && time >= next) {
      const pair = pairs[tokens[++order]];
      const opening = pair.open.order === order;
      if (opening) {
        pair.depth = stack.length;
        pair.parent = stack.at(-1);
        stack.push(pair);
      } else stack.pop();
      next += hold(pair, opening);
    }
    return { order, index: tokens[order] ?? -1 };
  };
  return { advance, duration, tokens };
}
