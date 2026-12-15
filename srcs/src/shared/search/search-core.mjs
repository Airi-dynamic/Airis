/** DOM-free matching contract used by the reader, worker and index builder. */
import { SearchLexicon } from "./search-lexicon.mjs";
const lexicons = new WeakMap();
/** @type {Readonly<{caseSensitive: boolean, wholeWord: boolean, approximate: boolean, includeFolded: boolean}>} */
export const SEARCH_DEFAULTS = Object.freeze({
  caseSensitive: false,
  wholeWord: false,
  approximate: false,
  includeFolded: false,
});
export const MAX_QUERY = 256;
export const normalizeSearchQuery = (value) => value.trim().replace(/\s+/gu, " ").toLowerCase();
export const normalizeText = (value) => value.replace(/\s+/gu, " ").trim();
export function hashText(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}
/** Build-time HTML projection only needs the normalized text. The reader's
 * DOM projection still requests exact per-code-unit offsets for highlights. */
export function normalizeSearchChunks(chunks, includeRawOffsets = true) {
  if (!includeRawOffsets) {
    // The build projection only needs text, not a per-code-unit DOM map. Join
    // first so whitespace at chunk boundaries has the same meaning as inside
    // a chunk, then let the native regexp collapse each run once.
    const parts = [];
    for (const chunk of chunks) {
      if (chunk.breakBefore) parts.push(" ");
      parts.push(chunk.text);
    }
    return { text: parts.join("").replace(/\s+/gu, " ").trim(), rawOffsets: new Uint32Array(0) };
  }
  let offset = 0,
    length = 0,
    trailingSpace = false;
  const parts = [];
  const rawOffsets = includeRawOffsets
    ? new Uint32Array(chunks.reduce((sum, c) => sum + c.text.length + 1, 0))
    : new Uint32Array(0);
  const space = (at) => {
    if (length && !trailingSpace) {
      parts.push(" ");
      if (includeRawOffsets) rawOffsets[length] = at;
      length++;
      trailingSpace = true;
    }
  };
  for (const chunk of chunks) {
    if (chunk.breakBefore) space(offset);
    for (const match of chunk.text.matchAll(/\s+|\S+/gu)) {
      if (/\s/u.test(match[0][0])) space(offset + match.index);
      else {
        parts.push(match[0]);
        trailingSpace = false;
        if (includeRawOffsets)
          for (let i = 0; i < match[0].length; i++) rawOffsets[length + i] = offset + match.index + i;
        length += match[0].length;
      }
    }
    offset += chunk.text.length;
  }
  if (trailingSpace) {
    parts.pop();
    length--;
  }
  return { text: parts.join(""), rawOffsets: rawOffsets.subarray(0, length) };
}
// Most text has length-preserving case folding. Allocate an offset map only
// for exceptional characters (e.g. U+0130); UTF-16 offsets remain DOM-compatible.
export function foldText(text, caseSensitive = false) {
  const canonical = text.normalize("NFC");
  const folded = caseSensitive ? canonical : canonical.toLowerCase();
  if (folded.length === text.length && canonical === text) return { text: folded, offsets: null };
  let at = 0;
  const offsets = [];
  const graphemes =
    typeof Intl.Segmenter === "function"
      ? [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map((s) => s.segment)
      : (text.match(/\P{M}\p{M}*|\p{M}+/gu) ?? []);
  for (const char of graphemes) {
    const low = caseSensitive ? char.normalize("NFC") : char.normalize("NFC").toLowerCase();
    for (let i = 0; i < low.length; i++) offsets.push([at, at + char.length]);
    at += char.length;
  }
  return { text: folded, offsets };
}
const word = /[\p{L}\p{N}_]/u;
export function findSearchRanges(text, query, options = SEARCH_DEFAULTS, prepared) {
  const needle = normalizeText(query).normalize("NFC");
  if (!needle || needle.length > MAX_QUERY) return [];
  const folded = options.caseSensitive ? foldText(text, true) : (prepared ?? foldText(text));
  const q = options.caseSensitive ? needle : needle.toLowerCase();
  /** @type {Array<[number, number]>} */
  const ranges = [];
  for (let from = 0, i; (i = folded.text.indexOf(q, from)) >= 0; from = i + q.length) {
    const start = folded.offsets?.[i]?.[0] ?? i;
    const end = folded.offsets?.[i + q.length - 1]?.[1] ?? i + q.length;
    const previous = start > 1 && /[\uDC00-\uDFFF]/u.test(text[start - 1]) ? start - 2 : start - 1;
    if (
      options.wholeWord &&
      ((start && word.test(String.fromCodePoint(text.codePointAt(previous)))) ||
        (end < text.length && word.test(String.fromCodePoint(text.codePointAt(end)))))
    )
      continue;
    ranges.push([start, end]);
  }
  return ranges;
}
export function grams(text, n = Math.min(3, text.length)) {
  const result = new Set();
  if (!n) return result;
  for (let i = 0; i <= text.length - n; i++) result.add(text.slice(i, i + n));
  return result;
}
export const gramBucket = (gram) => parseInt(hashText(gram), 36) % 128;
/** Delta-varint postings; decode only queried grams, not an entire bucket. */
export function postingPrefixLength(ids, boundary) {
  let low = 0,
    high = ids.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ids[middle] < boundary) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** One wire grammar for Node and browser. An end offset encodes an ordered
 * prefix without allocating another full posting list. */
export function encodePostingBytes(ids, end = ids.length) {
  if (!Number.isSafeInteger(end) || end < 0 || end > ids.length) throw Error("invalid posting prefix length");
  let size = 0,
    previous = 0;
  for (let i = 0; i < end; i++) {
    const id = ids[i],
      delta = id - previous;
    if (!Number.isSafeInteger(id) || id < previous || id > 0x7fffffff)
      throw Error("posting IDs must be ordered signed-32-bit nonnegative integers");
    size += delta < 128 ? 1 : delta < 16384 ? 2 : delta < 2097152 ? 3 : delta < 268435456 ? 4 : 5;
    previous = id;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  previous = 0;
  for (let i = 0; i < end; i++) {
    const id = ids[i];
    let delta = id - previous;
    previous = id;
    while (delta >= 128) {
      bytes[offset++] = (delta & 127) | 128;
      delta >>>= 7;
    }
    bytes[offset++] = delta;
  }
  return bytes;
}

export function packPostings(ids, end = ids.length) {
  const bytes = encodePostingBytes(ids, end);
  let raw = "";
  for (let i = 0; i < bytes.length; i += 32768) raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(raw);
}
export function unpackPostings(encoded, includeFolded = true, visibleRecords = Infinity) {
  if (Array.isArray(encoded)) return encoded; // early v4 compatibility
  if (encoded.includes("~")) encoded = encoded.split("~")[includeFolded ? 0 : 1];
  const bytes = atob(encoded),
    ids = [];
  let previous = 0,
    value = 0,
    shift = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes.charCodeAt(i);
    value |= (byte & 127) << shift;
    if (byte & 128) {
      shift += 7;
      if (shift > 28) throw new Error("索引倒排损坏");
    } else {
      previous += value;
      if (!includeFolded && previous >= visibleRecords) return ids;
      ids.push(previous);
      value = shift = 0;
    }
  }
  if (shift) throw new Error("索引倒排不完整");
  return ids;
}
export function queryGrams(text) {
  const all = [...grams(text.normalize("NFC").toLowerCase())];
  // Every sampled gram is necessary for an exact match. Sampling reduces cold
  // requests, never recall; candidates are always verified against source text.
  return all.length <= 8
    ? all
    : Array.from({ length: 8 }, (_, i) => all[Math.floor((i * (all.length - 1)) / 7)]);
}
export const SYNONYMS = [
  ["垃圾回收", "回收", "garbage collection", "gc"],
  ["元数据", "metadata"],
  ["分片", "shard", "sharding"],
  ["副本", "replica", "replication"],
  ["缓存", "cache", "caching"],
  ["并发", "concurrency", "concurrent"],
  ["死锁", "deadlock"],
  ["超时", "timeout"],
  ["存储", "storage"],
];
export const tokensOf = (text) =>
  text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .match(/[A-Za-z][A-Za-z0-9]*|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|\d+(?:\.\d+)*/gu) ??
  [];
export function identifierTerms(text) {
  const terms = new Set();
  for (const identifier of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    terms.add(identifier[0].toLowerCase());
    for (const part of identifier[0].matchAll(/[A-Z]+(?=[A-Z][a-z]|_|$)|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g))
      terms.add(part[0].toLowerCase());
  }
  return terms;
}
const domainTerms = SYNONYMS.flat()
  .filter((s) => /\p{Script=Han}/u.test(s))
  .sort((a, b) => b.length - a.length);
let wordSegmenter;
function queryTokens(text) {
  return tokensOf(text).flatMap((token) => {
    if (!/\p{Script=Han}/u.test(token)) return [token];
    const result = [];
    let rest = token;
    while (rest) {
      const known = domainTerms.find((term) => rest.startsWith(term));
      if (known) {
        result.push(known);
        rest = rest.slice(known.length);
        continue;
      }
      let end = 1;
      while (end < rest.length && !domainTerms.some((term) => rest.startsWith(term, end))) end++;
      const fragment = rest.slice(0, end);
      if (typeof Intl.Segmenter === "function") {
        wordSegmenter ??= new Intl.Segmenter("zh", { granularity: "word" });
        for (const word of wordSegmenter.segment(fragment)) if (word.isWordLike) result.push(word.segment);
      } else result.push(fragment);
      rest = rest.slice(end);
    }
    return result;
  });
}
function expansionTokens(query) {
  const normalized = normalizeSearchQuery(query);
  const wholeGroup = SYNONYMS.find((group) => group.includes(normalized));
  const tokens = wholeGroup ? [normalized] : queryTokens(query);
  // Never silently discard a trailing constraint to fit the expansion budget.
  // Long multi-concept queries retain literal matching only.
  if (tokens.length > 16) return [];
  return tokens;
}
/** Only Latin typo expansion consumes the corpus dictionary. CJK, numeric
 * and synonym-only queries already have their complete expansion locally. */
export function queryNeedsVocabulary(query) {
  return expansionTokens(query).some((token) => /^[a-z]{4,32}$/i.test(token));
}
export function expandQuery(query, vocabulary = []) {
  const tokens = expansionTokens(query);
  return tokens.map((token) => {
    const lower = token.toLowerCase();
    const aliases = SYNONYMS.find((group) => group.includes(lower)) ?? [];
    const choices = [
      { text: token, kind: "exact" },
      ...aliases.filter((s) => s !== lower).map((text) => ({ text, kind: "synonym" })),
    ];
    if (/^[a-z]{4,32}$/i.test(token)) {
      const limit = token.length >= 8 ? 2 : 1;
      let lexicon = vocabulary instanceof SearchLexicon ? vocabulary : lexicons.get(vocabulary);
      if (!lexicon) {
        lexicon = new SearchLexicon(vocabulary);
        lexicons.set(vocabulary, lexicon);
      }
      choices.push(...lexicon.near(lower, limit));
    }
    return choices;
  });
}
function identifierRanges(text, term, caseSensitive) {
  if (!/^[a-z][a-z0-9]*$/i.test(term)) return [];
  const ranges = [],
    needle = caseSensitive ? term : term.toLowerCase();
  for (const identifier of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    for (const part of identifier[0].matchAll(/[A-Z]+(?=[A-Z][a-z]|_|$)|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g)) {
      if ((caseSensitive ? part[0] : part[0].toLowerCase()) === needle)
        ranges.push([identifier.index + part.index, identifier.index + part.index + part[0].length]);
    }
  }
  return ranges;
}
export function matchText(text, query, options = SEARCH_DEFAULTS, expanded = [], prepared) {
  const exact = findSearchRanges(text, query, options, prepared);
  if (exact.length) return { ranges: exact, kind: "exact", score: 0 };
  if (!options.approximate || !expanded.length) return null;
  /** @type {Array<[number, number]>} */
  const ranges = [];
  let kind = "exact",
    score = 1;
  for (const choices of expanded) {
    let found = false;
    for (const choice of choices) {
      let matches = findSearchRanges(
        text,
        choice.text,
        { ...options, wholeWord: options.wholeWord || /^[a-z]/i.test(choice.text) },
        prepared,
      );
      if (!matches.length) matches = identifierRanges(text, choice.text, options.caseSensitive);
      if (!matches.length) continue;
      ranges.push(...matches);
      if (choice.kind === "typo" || (choice.kind === "synonym" && kind !== "typo")) kind = choice.kind;
      score += choice.kind === "typo" ? 3 : choice.kind === "synonym" ? 2 : 0;
      found = true;
      break;
    }
    if (!found) return null; // all significant concepts, not a broad OR search
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return {
    ranges: ranges.filter((r, i) => !i || r[0] !== ranges[i - 1][0] || r[1] !== ranges[i - 1][1]),
    kind: kind === "exact" ? "tokens" : kind,
    score,
  };
}
