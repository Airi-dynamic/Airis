import { parseFragment } from "parse5";
import {
  isGeneratedSearchOwnerId,
  isSearchOwnerInsertion,
} from "../../../src/shared/search/search-owner-id.mjs";

const matches = (source) => source.matchAll(/\bid="([^"]+)"/gu);
const decode = (encoded) =>
  encoded.includes("&")
    ? parseFragment(`<i id="${encoded}"></i>`).childNodes[0].attrs.find((attr) => attr.name === "id").value
    : encoded;

/** This is deliberately the reader's raw-source rule, not DOM attribute
 * discovery. Comments and code spelling such as id="x" participate too. */
export function sourceOwnerIds(source) {
  return [...matches(source)].map((match) => decode(match[1]));
}

export function sourceIdSpellings(source) {
  return [...matches(source)].map((match) => match[1]);
}

/** Reserve DOM spellings that can collide with generated owners. This is a
 * conservative lexical discovery, not another HTML tree: ignored elements,
 * comments and code may reserve extra names, but cannot steal a generated ID.
 * A generated name cannot contain literal whitespace, quotes or angle brackets;
 * those delimiters also make bounded edit proofs possible. */
export function sourceGeneratedIdCandidates(source) {
  const found = [];
  for (const match of source.matchAll(
    /\bid[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"\s<>]*)"|'([^'\s<>]*)'|([^\s"'<>`=]+))/giu,
  )) {
    const spelling = match[1] ?? match[2] ?? match[3];
    const value = decode(spelling.replaceAll('"', "&quot;"));
    if (isGeneratedSearchOwnerId(value)) found.push(value);
  }
  return found;
}

export function sourceCollisionIds(source) {
  return new Set([...sourceIdSpellings(source), ...sourceGeneratedIdCandidates(source)]);
}

const lowerBound = (rows, offset) => {
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid][0] < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** Ephemeral source identity, shared by search allocation and shard ownership.
 * It carries no DOM or new reading tree and never enters a persisted artifact.
 * The methods cross a renderer-kit boundary explicitly through onArticle. */
export class SourceIdIndex {
  #source;
  #rows;
  constructor(source) {
    if (typeof source !== "string") throw Error("source ID index requires HTML");
    this.#source = source;
    this.#rows = [...matches(source)].map((match) => [match.index, match.index + match[0].length, match[1]]);
  }
  collisionIds() {
    return new Set([...this.#rows.map((row) => row[2]), ...sourceGeneratedIdCandidates(this.#source)]);
  }
  /** The existing search owner insertion pass assembles bytes and relocates
   * IDs together. Unsafe raw-quote boundaries retain assembly but not an index. */
  insert(edits) {
    const source = this.#source,
      rows = this.#rows,
      parts = [],
      relocated = [];
    let cursor = 0,
      shift = 0,
      rowIndex = 0,
      safe = true;
    // An unmatched final raw opener can acquire a closing quote from an edit.
    // All other nonempty raw matches are represented in the ordered rows.
    const quote = source.lastIndexOf('"');
    const tail =
      quote >= 3 && /\bid=$/u.test(source.slice(Math.max(0, quote - 4), quote)) ? quote - 3 : source.length;
    for (const edit of edits) {
      if (
        !Number.isSafeInteger(edit.at) ||
        edit.at < cursor ||
        edit.at > source.length ||
        typeof edit.text !== "string"
      )
        throw Error("invalid source ID insertion");
      parts.push(source.slice(cursor, edit.at), edit.text);
      cursor = edit.at;
      while (rowIndex < rows.length && rows[rowIndex][1] <= edit.at) {
        const [from, to, encoded] = rows[rowIndex++];
        relocated.push([from + shift, to + shift, encoded]);
      }
      if (
        source[edit.at] !== ">" ||
        !isSearchOwnerInsertion(edit.text) ||
        (rows[rowIndex]?.[0] < edit.at && rows[rowIndex][1] > edit.at) ||
        tail < edit.at
      )
        safe = false;
      for (const match of matches(edit.text))
        relocated.push([
          edit.at + shift + match.index,
          edit.at + shift + match.index + match[0].length,
          match[1],
        ]);
      shift += edit.text.length;
    }
    parts.push(source.slice(cursor));
    const html = parts.join("");
    while (rowIndex < rows.length) {
      const [from, to, encoded] = rows[rowIndex++];
      relocated.push([from + shift, to + shift, encoded]);
    }
    let index = null;
    if (safe) {
      // Construct without rescanning the assembled article. Private state is
      // assigned here so no caller can replace or omit an indexed occurrence.
      index = new SourceIdIndex("");
      index.#source = html;
      index.#rows = relocated;
    }
    return { html, index };
  }
  /** Exact article bytes bind the capability once, not once per shard.
   * Invalidated handoffs return null and use the standalone scanner. */
  forSource(source) {
    if (source !== this.#source) return null;
    const rows = this.#rows;
    const decoded = new Map();
    return (from, to, onWork) => {
      if (
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) ||
        from < 0 ||
        to < from ||
        to > source.length
      )
        throw Error("invalid source ID range");
      const first = lowerBound(rows, from),
        end = lowerBound(rows, to);
      // A slice can create a new regex word boundary or expose an inner raw
      // spelling hidden by a clipped match. Do not infer through those cuts.
      const clipped =
        (first > 0 && rows[first - 1][1] > from) ||
        (end > first && rows[end - 1][1] > to) ||
        (from > 0 && /\w/u.test(source[from - 1]) && source.startsWith('id="', from));
      if (clipped) {
        onWork?.({ sourceIdRangeFallbacks: 1, sourceIdScannedUnits: to - from });
        return sourceOwnerIds(source.slice(from, to));
      }
      onWork?.({ sourceIdIndexedRanges: 1, sourceIdIndexedOccurrences: end - first });
      const result = [];
      for (let i = first; i < end; i++) {
        const encoded = rows[i][2];
        if (!encoded.includes("&")) result.push(encoded);
        else {
          if (!decoded.has(encoded)) decoded.set(encoded, decode(encoded));
          result.push(decoded.get(encoded));
        }
      }
      return result;
    };
  }
}
