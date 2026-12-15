import { gunzipSync } from "fflate";
import packedModel from "./contextual-word-model";
import {
  wordClassLabels,
  wordInspectionPlaceholder,
  type WordClass,
  type WordClassSegment,
} from "./word-classes";

type PackedModel = [
  labels: string[],
  transitions: number[],
  weights: Record<string, number[]>,
  lexicon: Record<string, string[]>,
];
type WordShape = "han" | "digit" | "other" | "caps" | "title" | "lower" | "mixed";

// Keep source offsets, including supplementary Han and English contractions.
// Training uses the same atoms. None of these patterns assigns a POS label.
const atoms =
  /[\u3007\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{323af}]|[a-z]+?(?=n['’]t(?![a-z]))|n['’]t(?![a-z])|['’](?:ll|re|ve|[dms])(?![a-z])|[0-9０-９]+(?:[.,．，][0-9０-９]+)*|[a-z0-9]+(?:[._-][a-z0-9]+)*|[^\s]/giu;
const han = /^[\u3007\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{323af}]$/u;
const latin = /[a-z]/i;
const number = /^[0-9０-９]+(?:[.,．，][0-9０-９]+)*$/u;
const lexical = /[\p{L}\p{N}]/u;

function unpack() {
  const bytes = Uint8Array.from(atob(packedModel), (char) => char.charCodeAt(0));
  const [labels, transitions, weights, lexicon] = JSON.parse(
    new TextDecoder().decode(gunzipSync(bytes)),
  ) as PackedModel;
  return {
    labels,
    transitions,
    weights,
    lexicon,
    continuation: labels.indexOf("I"),
    untagged: labels.indexOf("B:_"),
  };
}
let model: ReturnType<typeof unpack> | undefined;

function shape(unit: string): WordShape {
  if (number.test(unit)) return "digit";
  if (han.test(unit)) return "han";
  if (!latin.test(unit)) return "other";
  if (unit === unit.toUpperCase()) return "caps";
  if (/^[A-Z]/.test(unit)) return "title";
  return unit === unit.toLowerCase() ? "lower" : "mixed";
}

function lower(unit: string) {
  return unit.toLowerCase().replaceAll("’", "'");
}

function lexicalHints(units: string[], shapes: WordShape[], lexicon: PackedModel[3]) {
  const hints = units.map(() => new Set<string>());
  for (let start = 0; start < units.length; start++) {
    if (shapes[start] !== "han") continue;
    let word = units[start];
    for (let end = start + 1; end < Math.min(units.length, start + 6); end++) {
      if (shapes[end] !== "han") break;
      word += units[end];
      const kinds = lexicon[word];
      if (!kinds) continue;
      for (let index = start; index <= end; index++) {
        const role = index === start ? "b" : index === end ? "e" : "i";
        hints[index].add("lex=" + role + (end - start + 1));
        hints[index].add("span=" + role + ":" + word);
        for (const kind of kinds) hints[index].add("tag=" + role + ":" + kind);
      }
    }
  }
  return hints;
}

/** Decode word boundaries and POS jointly over the passage. */
export function contextualWords(text: string): WordClassSegment[] {
  const input = [...text.matchAll(atoms)];
  if (!input.length) return [];
  const { labels, transitions, weights, lexicon, continuation, untagged } = (model ??= unpack());
  const states = labels.length;
  const units = input.map(([unit]) => unit);
  const shapes = units.map(shape);
  const symbols = [
    "^",
    "^",
    "^",
    ...units.map((unit, i) =>
      shapes[i] === "digit" ? "#" : latin.test(unit) || unit === wordInspectionPlaceholder ? "@" : unit,
    ),
    "$",
    "$",
    "$",
  ];
  const hints = lexicalHints(units, shapes, lexicon);
  const paths = new Uint8Array(units.length * states);
  const emission = new Float64Array(states);
  let scores = new Float64Array(states);
  let next = new Float64Array(states);
  let lastUnitEnd = 0;

  for (let i = 0; i < units.length; i++) {
    const { 0: unit, index } = input[i];
    const [u, a, b, c, d, e, v] = symbols.slice(i, i + 7);
    const features = [
      "bias",
      "a=" + a,
      "b=" + b,
      "c=" + c,
      "d=" + d,
      "e=" + e,
      "ab=" + a + b,
      "bc=" + b + c,
      "cd=" + c + d,
      "de=" + d + e,
      "bd=" + b + d,
      "abc=" + a + b + c,
      "bcd=" + b + c + d,
      "cde=" + c + d + e,
      "uc=" + u + c,
      "cv=" + c + v,
      "shape=" + shapes[i],
      ...hints[i],
    ];
    for (let j = Math.max(0, i - 2); j < Math.min(units.length, i + 3); j++)
      if (latin.test(units[j])) features.push("word" + (j - i) + "=" + lower(units[j]));
    if (latin.test(unit) && unit.length >= 3) {
      const word = lower(unit);
      for (const length of [2, 3, 4])
        features.push("prefix=" + word.slice(0, length), "suffix=" + word.slice(-length));
    }
    emission.fill(0);
    for (const feature of features) {
      const row = weights[feature];
      if (row) for (let n = 0; n < row.length; n += 2) emission[row[n]] += row[n + 1];
    }
    const isWord = lexical.test(unit);
    const atBoundary = i === 0 || index !== lastUnitEnd || !lexical.test(units[i - 1]);
    for (let state = 0; state < states; state++) {
      if ((!isWord && state !== untagged) || (atBoundary && state === continuation)) {
        next[state] = -Infinity;
        continue;
      }
      let best = 0;
      let score = i === 0 ? 0 : -Infinity;
      if (i > 0)
        for (let previous = 0; previous < states; previous++) {
          const candidate = scores[previous] + transitions[previous * states + state];
          if (candidate > score) {
            best = previous;
            score = candidate;
          }
        }
      paths[i * states + state] = best;
      next[state] = score + emission[state];
    }
    [scores, next] = [next, scores];
    lastUnitEnd = index + unit.length;
  }

  const sequence = new Uint8Array(units.length);
  let state = scores.indexOf(Math.max(...scores));
  for (let i = units.length - 1; i >= 0; i--) {
    sequence[i] = state;
    state = paths[i * states + state];
  }
  const result: WordClassSegment[] = [];
  for (let i = 0; i < units.length; i++) {
    const { 0: unit, index } = input[i];
    const previous = result.at(-1);
    if (sequence[i] === continuation && previous) {
      previous.segment += unit;
      continue;
    }
    const kind = labels[sequence[i]].slice(2) as WordClass;
    result.push({
      segment: unit,
      index,
      isWordLike: lexical.test(unit),
      kind: Object.hasOwn(wordClassLabels, kind) ? kind : undefined,
    });
  }
  return result;
}
