import { RegExpParser } from "@eslint-community/regexpp";

const parser = new RegExpParser({ ecmaVersion: 2024 }),
  cache = new Map();
let cachedBytes = 0;
// Eligibility follows the existing source delivery budget. Other valid regex
// expressions retain the complete native path; no query is truncated.
const WINDOW_UNITS = 32768;
// Consumption and surrounding assertions have separate bounds. Conservative
// context maxima can retain extra characters, but must never omit a native
// lookaround operand or reinterpret a transport cut as a regex boundary.
function width(node) {
  switch (node.type) {
    case "Pattern":
    case "Group":
    case "CapturingGroup": {
      const choices = node.alternatives.map(width);
      return {
        min: Math.min(...choices.map((item) => item.min)),
        max: Math.max(...choices.map((item) => item.max)),
        before: Math.max(...choices.map((item) => item.before)),
        after: Math.max(...choices.map((item) => item.after)),
      };
    }
    case "Alternative": {
      let min = 0,
        max = 0,
        before = 0,
        after = 0;
      for (const element of node.elements) {
        const child = width(element);
        min += child.min;
        max += child.max;
        before = Math.max(before, child.before);
        after = Math.max(after, child.after);
      }
      return { min, max, before, after };
    }
    case "Character":
      return { min: node.value > 0xffff ? 2 : 1, max: node.value > 0xffff ? 2 : 1, before: 0, after: 0 };
    case "CharacterSet":
    case "CharacterClass":
      return { min: 1, max: 2, before: 0, after: 0 };
    case "Quantifier": {
      const child = width(node.element);
      return {
        min: child.min * node.min,
        max: child.max === 0 ? 0 : child.max * node.max,
        before: child.before,
        after: child.after,
      };
    }
    case "Assertion": {
      if (!node.alternatives) return { min: 0, max: 0, before: 0, after: 0 };
      const choices = node.alternatives.map(width),
        maximum = Math.max(...choices.map((item) => item.max)),
        before = Math.max(...choices.map((item) => item.before)),
        after = Math.max(...choices.map((item) => item.after));
      return {
        min: 0,
        max: 0,
        before: before + (node.kind === "lookbehind" ? maximum : 0),
        after: after + (node.kind === "lookahead" ? maximum : 0),
      };
    }
    default:
      return { min: 0, max: Infinity, before: Infinity, after: Infinity };
  }
}

function atomicRepeat(pattern) {
  if (pattern.alternatives.length !== 1) return;
  const elements = pattern.alternatives[0].elements;
  if (elements.length !== 1) return;
  const repeat = elements[0];
  if (
    repeat.type === "Quantifier" &&
    repeat.min > 0 &&
    Number.isSafeInteger(repeat.min) &&
    ["Character", "CharacterSet", "CharacterClass"].includes(repeat.element.type)
  ) {
    // A standalone lazy atom has no following condition that could make it
    // expand. Native global matching consumes exactly min atoms each time;
    // Monaco's whole-word check is applied afterwards by the same Searcher.
    if (!repeat.greedy) {
      const max = width(repeat.element).max * repeat.min;
      if (Number.isSafeInteger(max) && max <= WINDOW_UNITS) return { kind: "window", max };
    } else if (repeat.max === Infinity) return { kind: "run", atom: repeat.element.raw, min: repeat.min };
  }
}

/** Span and single-atom repetition proofs select bounded native scans.
 * Actual character matching uses Monaco's SearchParams and Searcher. */
export function sourceRegexPlan(text) {
  const known = cache.get(text);
  if (known) {
    cache.delete(text);
    cache.set(text, known);
    return known;
  }
  let plan;
  if (text.length > WINDOW_UNITS) plan = { kind: "full" };
  else {
    try {
      new RegExp(text, "gu");
    } catch {
      return { kind: "window", max: 0, invalid: true };
    }
    try {
      const pattern = parser.parsePattern(text, 0, text.length, { unicode: true }),
        span = width(pattern),
        right = span.max + span.after;
      plan =
        !text ||
        (span.min > 0 &&
          Number.isSafeInteger(right) &&
          Number.isSafeInteger(span.before) &&
          right + span.before <= WINDOW_UNITS)
          ? { kind: "window", max: right, ...(span.before ? { before: span.before } : {}) }
          : (atomicRepeat(pattern) ?? { kind: "full" });
    } catch {
      // A native-valid syntax newer than this parser is a compatibility case.
      plan = { kind: "full" };
    }
  }
  const bytes = text.length * 2 + 64;
  if (bytes <= WINDOW_UNITS) {
    cache.set(text, plan);
    cachedBytes += bytes;
    while (cache.size > 8 || cachedBytes > WINDOW_UNITS) {
      const key = cache.keys().next().value;
      cachedBytes -= key.length * 2 + 64;
      cache.delete(key);
    }
  }
  return plan;
}
