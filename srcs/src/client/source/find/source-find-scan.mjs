import { SearchParams, Searcher, isValidMatch } from "monaco-editor/editor/common/model/textModelSearch.js";
import { createLogicalRangeBuilder } from "../../logical/logical-range-build.ts";
import { SOURCE_MATCH_RUNS, sourceFindRows } from "./source-find-results.mjs";
import { createSourceWindowAccess } from "../source-window-access.mjs";
import { sourceSelectionScopes, sourceSelectionScopeRows } from "../source-line-ranges.mjs";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield.ts";
import { sourceRegexPlan } from "./source-regex-plan.mjs";

// The offset table belongs to one source window plus the query-sized overlap,
// never the file. It maps Monaco's normalized LF text back to frozen UTF-8.
function normalizedSource(raw, start) {
  const text = raw.replace(/\r\n?/gu, "\n"),
    bytes = new Float64Array(text.length + 1),
    units = new Uint32Array(text.length + 1);
  let at = 0,
    index = 0,
    offset = start;
  while (at < raw.length) {
    bytes[index] = offset;
    units[index] = at;
    const code = raw.codePointAt(at),
      width = code > 0xffff ? 2 : 1;
    if (code === 13 && raw.charCodeAt(at + 1) === 10) {
      at += 2;
      offset += 2;
      index++;
    } else {
      if (width === 2) {
        bytes[index + 1] = offset;
        units[index + 1] = at;
      }
      at += width;
      index += width;
      offset += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
  }
  bytes[index] = offset;
  units[index] = at;
  return { text, bytes, units };
}

function* windowMatches(text, matcher, from, lineByLine) {
  if (!lineByLine) {
    matcher.reset(from);
    for (let match; (match = matcher.next(text));) yield match;
    return;
  }
  // Monaco's regex source classifier deliberately runs some expressions
  // (including \\s) per line. Preserve that behavior, rather than making every
  // regex multiline merely because the delivery buffer contains newlines.
  let start = 0;
  for (;;) {
    const at = text.indexOf("\n", start),
      end = at < 0 ? text.length : at;
    if (end >= from) {
      matcher.reset(Math.max(0, from - start));
      const line = text.slice(start, end);
      for (let match; (match = matcher.next(line));) {
        match.index += start;
        yield match;
      }
    }
    if (at < 0) return;
    start = end + 1;
  }
}

const pointAt = (text, index) => String.fromCodePoint(text.codePointAt(index));
const pointBefore = (text, end) =>
  end ? text.slice(end - (/[\uDC00-\uDFFF]/u.test(text[end - 1]) && end > 1 ? 2 : 1), end) : "";
function validateScope(start, end, bytes) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > bytes)
    throw Error("源码查找范围无效");
}

/** Native maximal single-atom runs can cross any number of delivery windows.
 * Keep their byte endpoints, a capped atom count and boundary characters;
 * neither the matched text nor a model for its entire line is retained. */
async function scanAtomicRuns(source, scopes, file, plan, search, signal, emit, advance) {
  const matcher = new Searcher(null, new RegExp(`(?:${plan.atom})+`, search.regex.flags)),
    decoder = new TextDecoder("utf-8", { ignoreBOM: true }),
    lineByLine = !search.regex.multiline;
  for await (const [scopeStart, scopeEnd] of scopes) {
    signal.throwIfAborted();
    validateScope(scopeStart, scopeEnd, file.bytes);
    let offset = scopeStart,
      start = scopeStart,
      raw = "",
      previous = "",
      run;
    const finish = (after) => {
      if (!run) return;
      const value = run;
      run = undefined;
      if (value.count < plan.min) return;
      if (search.wordSeparators) {
        const sample = value.before + value.first + value.last + after;
        if (
          !isValidMatch(
            search.wordSeparators,
            sample,
            sample.length,
            value.before.length,
            value.first.length + value.last.length,
          )
        )
          return;
      }
      return emit(value.start, value.end);
    };
    while (offset < scopeEnd) {
      signal.throwIfAborted();
      const window = await source.read({ offset }),
        end = Math.min(window.end, scopeEnd);
      if (end <= offset) throw Error("源码查找分片没有前进");
      let text = window.text;
      if (offset !== window.start || end !== window.end)
        text = decoder.decode(source.utf8(window).subarray(offset - window.start, end - window.start));
      if (offset === 0 && text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1);
        start = 3;
      }
      raw += text;
      offset = end;
      const complete = offset === scopeEnd,
        take = raw.length - (!complete && raw.endsWith("\r") ? 1 : 0),
        normalized = normalizedSource(raw.slice(0, take), start),
        haystack = normalized.text,
        bytes = normalized.bytes;
      // A carried run is always open at the preceding buffer's right edge.
      // A nonmatching first character closes it before the new native runs.
      let first = true;
      for (const match of windowMatches(haystack, matcher, 0, lineByLine)) {
        if (first && run && match.index !== 0) {
          const flush = finish(pointAt(haystack, 0));
          if (flush) await flush;
        }
        first = false;
        const from = bytes[match.index],
          toIndex = match.index + match[0].length,
          to = bytes[toIndex];
        if (!run)
          run = {
            start: from,
            count: 0,
            before: pointBefore(haystack, match.index) || previous,
            first: pointAt(haystack, match.index),
          };
        run.end = to;
        run.last = pointBefore(haystack, toIndex);
        if (run.count < plan.min)
          for (const _point of match[0]) {
            run.count++;
            if (run.count === plan.min) break;
          }
        if (toIndex < haystack.length) {
          const flush = finish(pointAt(haystack, toIndex));
          if (flush) await flush;
        }
      }
      if (first && run && haystack.length) {
        const flush = finish(pointAt(haystack, 0));
        if (flush) await flush;
      }
      if (haystack.length) previous = pointBefore(haystack, haystack.length);
      raw = raw.slice(take);
      start = bytes[haystack.length];
      if (complete) {
        const flush = finish("");
        if (flush) await flush;
      }
      await advance(run?.start ?? start);
    }
    await advance(scopeEnd);
  }
}

/** Literals, bounded spans and proven atomic runs share native matching,
 * delivery, result storage and cancellation. */
export async function scanSourceFind(reader, request, signal, progress) {
  const checkpoint = createReaderTaskBudget(signal);
  const plan = request.isRegex ? sourceRegexPlan(request.text) : null;
  if (plan?.kind === "full") throw Error("此正则查找需要完整源码视图");
  const selected = await reader.selected(request.index, request.variant, request.file);
  if (selected.variants) throw Error("Choose a navigation variant before searching source");
  const file = await reader.file(selected.index, request.file),
    search = new SearchParams(
      request.text,
      Boolean(request.isRegex),
      request.matchCase,
      request.wholeWord ? request.wordSeparators : null,
    ).parseSearchRequest(),
    pages = createLogicalRangeBuilder(signal),
    source = createSourceWindowAccess(async (address) => {
      const { window, offset } = await reader.sourceWindow(file, address);
      return { ...window, offset, bytes: file.bytes };
    }, signal),
    decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let pending,
    count = 0,
    searched = 0,
    lastProgress = performance.now();
  const snapshot = async (complete) => {
    const root = await pages.snapshot(
      pending && { value: pending, extent: searched - (pending[4] === 0 ? 0 : pending[0]) },
    );
    const result = { root, count, searched, bytes: file.bytes, complete, encoding: SOURCE_MATCH_RUNS };
    if (!complete) progress(result);
    lastProgress = performance.now();
    return result;
  };
  if (!search) return snapshot(true);
  const reportPreparation = async () => {
      if (performance.now() - lastProgress >= 80) await snapshot(false);
    },
    scopes = request.scopeResult
      ? sourceSelectionScopeRows(
          source.read,
          file,
          (async function* () {
            for await (const row of sourceFindRows(request.scopeResult, signal)) yield row.value;
          })(),
          signal,
          source.point,
          source.utf8,
          reportPreparation,
        )
      : request.logicalScopes
        ? await sourceSelectionScopes(
            source.read,
            file,
            request.logicalScopes,
            signal,
            source.point,
            source.utf8,
            reportPreparation,
          )
        : (request.scopes ?? [[0, file.bytes]]);
  const emit = (from, to) => {
    const width = to - from,
      stride = pending ? from - (pending[0] + pending[2] * (pending[3] - 1)) : 0;
    let flush;
    if (pending && width === pending[1] && (pending[3] === 1 || stride === pending[2])) {
      if (pending[3] === 1) pending[2] = stride;
      pending[3]++;
    } else {
      if (pending)
        flush = pages.append({ value: pending, extent: from - (pending[4] === 0 ? 0 : pending[0]) });
      pending = [from, width, 0, 1, count];
    }
    count++;
    return flush;
  };
  if (plan?.kind === "run") {
    await scanAtomicRuns(source, scopes, file, plan, search, signal, emit, async (processed) => {
      searched = Math.max(searched, processed);
      if (performance.now() - lastProgress >= 80) await snapshot(false);
      const pause = checkpoint();
      if (pause) await pause;
    });
    searched = file.bytes;
    return snapshot(true);
  }
  const matcher = new Searcher(search.wordSeparators, search.regex);
  for await (const [scopeStart, scopeEnd] of scopes) {
    signal.throwIfAborted();
    validateScope(scopeStart, scopeEnd, file.bytes);
    let offset = scopeStart,
      raw = "",
      start = scopeStart,
      nextByte = scopeStart;
    while (offset < scopeEnd) {
      signal.throwIfAborted();
      const window = await source.read({ offset }),
        end = Math.min(window.end, scopeEnd);
      if (end <= offset) throw Error("源码查找分片没有前进");
      let text = window.text;
      if (offset !== window.start || end !== window.end)
        text = decoder.decode(source.utf8(window).subarray(offset - window.start, end - window.start));
      if (offset === 0 && text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1);
        start = 3;
        nextByte = 3;
      }
      raw += text;
      offset = end;
      const normalized = normalizedSource(raw, start),
        { bytes, units } = normalized,
        haystack = normalized.text,
        complete = offset === scopeEnd;
      let safe = complete
        ? haystack.length
        : Math.max(0, haystack.length - (plan?.max ?? request.text.length) - 2);
      // Never retain half a Unicode code point in the overlap.
      if (safe && /[\uDC00-\uDFFF]/u.test(haystack[safe])) safe--;
      // Resume at the first uncommitted source byte, rather than enumerating
      // overlapping-prefix matches again. Repeated literals (for example aa
      // in aaaa) otherwise change their non-overlapping alignment at a cut.
      let low = 0,
        high = bytes.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (bytes[middle] < nextByte) low = middle + 1;
        else high = middle;
      }
      for (const match of windowMatches(
        haystack,
        matcher,
        low,
        Boolean(request.isRegex) && !search.regex.multiline,
      )) {
        if (!complete && match.index >= safe) break;
        const from = bytes[match.index],
          to = bytes[match.index + match[0].length];
        if (from < nextByte) continue;
        const flush = emit(from, to);
        if (flush) await flush;
        nextByte = to;
      }
      nextByte = Math.max(nextByte, bytes[safe]);
      searched = Math.max(searched, nextByte);
      // A bounded lookbehind reads native text before the first uncommitted
      // position. Retain that proven context as well as the existing Unicode
      // and word-boundary guard; no source prefix or whole line is needed.
      let keep = Math.max(0, safe - (plan?.before ?? 0) - 2);
      if (keep && /[\uDC00-\uDFFF]/u.test(haystack[keep])) keep--;
      raw = raw.slice(units[keep]);
      start = bytes[keep];
      if (performance.now() - lastProgress >= 80) await snapshot(false);
      const pause = checkpoint();
      if (pause) await pause;
    }
    searched = scopeEnd;
  }
  searched = file.bytes;
  return snapshot(true);
}
