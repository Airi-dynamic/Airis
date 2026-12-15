/** Placement is page state, not shared body content. Only compiler-inserted
 * search attributes are movable; authored IDs and all other bytes stay put.
 * Offsets are UTF-16 in the unplaced body, for Node and browser parity. */
import {
  isSearchOwnerInsertion,
  searchOwnerInsertionId,
  isSearchOwnerScope,
  scopedSearchOwnerParts,
  scopedSearchOwnerId,
} from "../search/search-owner-id.mjs";

// A single scope followed by offsets numbers its owners from zero in order.
// The same span can also describe search ownership when the producer proves it.
export function sequentialPlacementScope(placement, maximum = Infinity) {
  if (typeof placement === "string") placement = JSON.parse(placement);
  if (!Array.isArray(placement) || typeof placement[0] !== "string") return null;
  const scope = placement[0];
  if (placement.length < 2 || !isSearchOwnerScope(scope)) throw Error("invalid shard placement");
  let previous = 0;
  for (let i = 1; i < placement.length; i++) {
    const offset = placement[i];
    if (!Number.isSafeInteger(offset) || offset < previous || offset > maximum)
      throw Error("invalid shard placement entry");
    previous = offset;
  }
  return [scope, 0, placement.length - 2];
}

/** Compact scope/local coordinates retain the exact compiler insertion bytes.
 * Expand only a requested shard, rather than storing repeated attribute text
 * in every offscreen placeholder's HTML and DOM. */
export function decodeShardPlacement(placement, maximum = Infinity) {
  if (placement == null) return [];
  if (typeof placement === "string") placement = JSON.parse(placement);
  const sequential = sequentialPlacementScope(placement, maximum);
  if (sequential)
    return placement
      .slice(1)
      .map((offset, local) => [
        offset,
        ' data-search-owner id="' + scopedSearchOwnerId(sequential[0], local) + '"',
      ]);
  const compact = !Array.isArray(placement) && placement?.v === 3;
  const scopes = compact ? placement.s : null,
    source = compact ? placement.r : placement;
  if (!Array.isArray(source) || (compact && (!Array.isArray(scopes) || !scopes.every(isSearchOwnerScope))))
    throw Error("invalid shard placement");
  const rows = [];
  let cursor = 0;
  for (const row of source) {
    if (!Array.isArray(row) || !Number.isSafeInteger(row[0]) || row[0] < cursor || row[0] > maximum)
      throw Error("invalid shard placement entry");
    let text = row[1];
    if (compact && typeof text === "number") {
      const flags = row[3] ?? 3;
      if (
        ![3, 4].includes(row.length) ||
        !Number.isSafeInteger(text) ||
        !scopes[text] ||
        ![1, 2, 3].includes(flags)
      )
        throw Error("invalid shard placement entry");
      const id = scopedSearchOwnerId(scopes[text], row[2]);
      text = (flags & 1 ? " data-search-owner" : "") + (flags & 2 ? ' id="' + id + '"' : "");
    } else if (!compact && typeof text === "number") {
      const flags = row[2] ?? 3;
      if (
        ![2, 3].includes(row.length) ||
        !Number.isSafeInteger(text) ||
        text < 0 ||
        ![1, 2, 3].includes(flags)
      )
        throw Error("invalid shard placement entry");
      text = (flags & 1 ? " data-search-owner" : "") + (flags & 2 ? ' id="airi-search-' + text + '"' : "");
    } else if (row.length !== 2 || typeof text !== "string" || !text || !isSearchOwnerInsertion(text))
      throw Error("invalid shard placement entry");
    rows.push([row[0], text]);
    cursor = row[0];
  }
  return rows;
}

export function compactShardPlacement(placement) {
  const source = decodeShardPlacement(placement),
    scopes = [],
    indices = new Map();
  const rows = source.map(([offset, text]) => {
    const id = scopedSearchOwnerParts(searchOwnerInsertionId(text));
    if (!id) return [offset, text];
    if (!indices.has(id.scope)) {
      indices.set(id.scope, scopes.length);
      scopes.push(id.scope);
    }
    const flags = text.startsWith(" data-search-owner") ? 3 : 2;
    const row = [offset, indices.get(id.scope), id.local];
    if (flags !== 3) row.push(flags);
    return row;
  });
  if (scopes.length === 1 && rows.every((row, local) => row.length === 3 && row[1] === 0 && row[2] === local))
    return [scopes[0], ...rows.map(([offset]) => offset)];
  const value = { v: 3, s: scopes, r: rows };
  return scopes.length && JSON.stringify(value).length < JSON.stringify(placement).length ? value : placement;
}
// Decode only the reserved compiler search-placement representation. Keep
// the exact unknown input; it must continue through the ordinary producer.
function searchPlacementRows(placement, maximum = Infinity) {
  return decodeShardPlacement(placement, maximum).map(([offset, value]) => [
    offset,
    (value.startsWith(" data-search-owner") ? 1 : 0) | (searchOwnerInsertionId(value) ? 2 : 0),
  ]);
}

/** A tentative identity only. Its canonical hint may be published only after
 * the actual descriptor producer certifies the same payload/offset shape.
 * Author HTML and IDs are never edited or pattern-normalized here. */
export function minimapSearchPlacementInput(placement) {
  if (placement == null) return null;
  try {
    return { compilerSearchPlacement: 2, rows: searchPlacementRows(placement) };
  } catch {
    return placement;
  }
}

/** Certify only insertions at a real HTML start-tag attribute boundary.
 * The producer already owns these unplaced bytes. Comments, declarations,
 * quoted attributes and raw-text elements cannot authorize an insertion.
 * Other valid positions stay exact; this is a reuse proof, not a new gate. */
export function minimapSearchPlacementIsAttribute(content, placement) {
  let rows;
  try {
    rows = searchPlacementRows(placement, content.length);
  } catch {
    return false;
  }
  if (!rows.length) return true;
  const raw = new Set([
    "script",
    "style",
    "textarea",
    "title",
    "xmp",
    "iframe",
    "noembed",
    "noframes",
    "noscript",
    "plaintext",
    "template",
  ]);
  let offset = 0,
    next = 0;
  const accept = (from, to = from) => {
    if (next < rows.length && rows[next][0] < from) return false;
    while (next < rows.length && rows[next][0] <= to) next++;
    return true;
  };
  while (offset < content.length && next < rows.length) {
    const start = content.indexOf("<", offset);
    if (start < 0) return false;
    if (content.startsWith("<!--", start)) {
      const end = content.indexOf("-->", start + 4);
      if (end < 0) return false;
      offset = end + 3;
      continue;
    }
    // Declarations, foreign-content CDATA and malformed markup keep exact
    // identity. Do not discover fake start tags in an unknown token's text.
    if (content[start + 1] === "!" || content[start + 1] === "?") return false;
    if (content[start + 1] === "/") {
      const close = /^<\/[A-Za-z][A-Za-z0-9:-]*[\t\n\f\r ]*>/u.exec(content.slice(start));
      if (!close) return false;
      offset = start + close[0].length;
      continue;
    }
    const tag = /^<([A-Za-z][A-Za-z0-9:-]*)(?=[\t\n\f\r />])/u.exec(content.slice(start));
    if (!tag) {
      if (/[A-Za-z]/u.test(content[start + 1] ?? "")) return false;
      offset = start + 1;
      continue;
    }
    const nameEnd = start + tag[0].length;
    if (!accept(nameEnd)) return false;
    let end = nameEnd;
    for (;;) {
      const gap = end;
      while (/[\t\n\f\r ]/u.test(content[end] ?? "") && end < content.length) end++;
      if (!accept(gap, end)) return false;
      if (content[end] === ">") break;
      if (content[end] === "/" && content[end + 1] === ">") {
        end++;
        break;
      }
      const attributeName = /^[^\t\n\f\r "'<>/=]+/u.exec(content.slice(end));
      if (!attributeName) return false;
      end += attributeName[0].length;
      const attributeEnd = end;
      while (/[\t\n\f\r ]/u.test(content[end] ?? "") && end < content.length) end++;
      if (content[end] !== "=") {
        if (!accept(attributeEnd, end)) return false;
        continue;
      }
      end++;
      while (/[\t\n\f\r ]/u.test(content[end] ?? "") && end < content.length) end++;
      const quote = content[end];
      if (quote === '"' || quote === "'") {
        const finish = content.indexOf(quote, end + 1);
        if (finish < 0) return false;
        end = finish + 1;
      } else {
        const value = /^[^\t\n\f\r "'=<>`]+/u.exec(content.slice(end));
        if (!value) return false;
        end += value[0].length;
      }
      if (!/[\t\n\f\r />]/u.test(content[end] ?? "")) return false;
      if (!accept(end)) return false;
    }
    if (next < rows.length && rows[next][0] <= end) return false;
    offset = end + 1;
    // Raw-text/escaped-script tokenization is deliberately not approximated.
    // Earlier certified offsets remain valid; later offsets use exact hints.
    if (raw.has(tag[1].toLowerCase())) return next === rows.length;
  }
  return next === rows.length;
}

export function placeShardContent(content, placement) {
  let cursor = 0;
  const parts = [];
  for (const [offset, text] of decodeShardPlacement(placement, content.length)) {
    parts.push(content.slice(cursor, offset), text);
    cursor = offset;
  }
  parts.push(content.slice(cursor));
  return parts.join("");
}

/** Accept only authenticated search-pass insertions whose exact bytes match.
 * Insertion records use coordinates in the already-placed whole article. */
export function detachShardPlacement(content, from, insertions) {
  const placement = [],
    parts = [];
  let cursor = 0,
    removed = 0;
  let lo = 0,
    hi = insertions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (insertions[mid][0] < from) lo = mid + 1;
    else hi = mid;
  }
  for (let index = lo; index < insertions.length; index++) {
    const [at, text] = insertions[index];
    if (at >= from + content.length) break;
    const local = at - from;
    if (
      local < cursor ||
      !text ||
      !isSearchOwnerInsertion(text) ||
      content.slice(local, local + text.length) !== text
    )
      throw Error("shard search placement differs from authenticated article");
    parts.push(content.slice(cursor, local));
    const generatedId = searchOwnerInsertionId(text);
    if (generatedId?.startsWith("airi-o-")) {
      placement.push([local - removed, text]);
      cursor = local + text.length;
      removed += text.length;
      continue;
    }
    const id = / id="airi-search-([0-9]+)"$/u.exec(text);
    const flags = (text.startsWith(" data-search-owner") ? 1 : 0) | (id ? 2 : 0);
    const number = id ? Number(id[1]) : 0;
    if (!Number.isSafeInteger(number)) throw Error("shard owner exceeds integer range");
    placement.push(flags === 3 ? [local - removed, number] : [local - removed, number, flags]);
    cursor = local + text.length;
    removed += text.length;
  }
  parts.push(content.slice(cursor));
  return { content: parts.join(""), placement };
}
