import { createSourceDigest, sourceDigest } from "../../../scripts/authoring/source/source-digest.mjs";

/**
 * Count top-level CommonMark fenced blocks whose info string starts with
 * `context`. The project DSL requires these blocks at document level, so the
 * CommonMark 0-3 space fence rule is the complete accepted surface here.
 */
function contextFenceCounter() {
  let open = null;
  let count = 0;
  return {
    line(line) {
      if (open) {
        const close = /^( {0,3})(`{3,}|~{3,})[ \t]*$/u.exec(line);
        if (close && close[2][0] === open.marker && close[2].length >= open.length) open = null;
        return;
      }

      const match = /^( {0,3})(`{3,}|~{3,})(.*)$/u.exec(line);
      if (!match) return;
      const marker = match[2][0];
      const info = match[3];
      // A backtick fence cannot have a backtick in its info string.
      if (marker === "`" && info.includes("`")) return;
      open = { marker, length: match[2].length };
      if (/^\s*context(?:\s|$)/u.test(info)) count += 1;
    },
    count() {
      return count;
    },
  };
}

export function countContextFences(source) {
  const counter = contextFenceCounter();
  for (const line of String(source).split(/\r\n|\n|\r/u)) counter.line(line);
  return counter.count();
}

export function sourceManifestEntry(source) {
  const text = String(source),
    contextFences = countContextFences(text);
  return {
    sha256: sourceDigest(text),
    bytes: Buffer.byteLength(text),
    contextFences,
    sourceContexts: contextFences,
  };
}

/** SourcePlan can project original spans and resolved binding spans without
 * allocating an expanded document. Digest, byte count and fence state consume
 * the same ordered stream, preserving the published manifest representation. */
export function sourceManifestEntryFromChunks(chunks) {
  const digest = createSourceDigest(),
    counter = contextFenceCounter();
  let bytes = 0,
    high = "",
    pendingLine = "";
  for (const value of chunks) {
    const text = String(value);
    digest.update(text);
    let encoded = high + text;
    const last = encoded.charCodeAt(encoded.length - 1);
    high = last >= 0xd800 && last <= 0xdbff ? encoded.slice(-1) : "";
    if (high) encoded = encoded.slice(0, -1);
    bytes += Buffer.byteLength(encoded);
    let cursor = 0;
    for (const match of text.matchAll(/\r\n|\n|\r/gu)) {
      counter.line(pendingLine + text.slice(cursor, match.index));
      pendingLine = "";
      cursor = match.index + match[0].length;
    }
    pendingLine += text.slice(cursor);
  }
  bytes += Buffer.byteLength(high);
  counter.line(pendingLine);
  const contextFences = counter.count();
  return {
    sha256: digest.digest(),
    bytes,
    contextFences,
    sourceContexts: contextFences,
  };
}

export function createSourceManifest(entries) {
  const files = Object.fromEntries(
    [...entries]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([relativePath, source]) => [relativePath, sourceManifestEntry(source)]),
  );
  return { version: 1, files };
}

export function sourceManifestStats(manifest) {
  const entries = Object.values(manifest.files ?? {});
  return {
    files: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    contextFences: entries.reduce((sum, entry) => sum + entry.contextFences, 0),
  };
}
