/** Shared protocol coordinates, independent of reader answer conversion. */
import { digest } from "../../storage/content-identity.mjs";
import { relativePath } from "../symbols-contract.mjs";
const coordinateStates = new WeakMap();
export const readerSourceCoordinateStats = (source) => ({ ...coordinateStates.get(source) });
/** Exact protocol text: unlike tsserver, a BOM is not silently stripped.
 * Physical LF/CRLF/CR and astral Unicode remain reversible. Each conversion
 * scans at most a 256-unit checkpoint tail instead of the whole file prefix. */
export function lspReaderSource(name, text, expectedHash = digest(text)) {
  relativePath(name, "LSP reader source");
  if (typeof text !== "string" || digest(text) !== expectedHash)
    throw Error("LSP reader source digest mismatch");
  // Most frozen SDK files are inventory witnesses, not queried locations.
  // Authenticate their bytes now, but build coordinates only for actual use.
  if (
    !(text.isWellFormed
      ? text.isWellFormed()
      : !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text))
  )
    throw Error("unpaired LSP source surrogate");
  const byteLength = Buffer.byteLength(text),
    state = { indexBuilds: 0, bufferAllocations: 0 };
  let bytes = null,
    fullRange;
  const starts = [0],
    ends = [],
    checkpoints = [[0, 0]];
  const ensureCoordinates = () => {
    if (state.indexBuilds) return;
    state.indexBuilds++;
    let index = 0,
      size = 0,
      checkpoint = 0,
      prior = "";
    for (const point of text) {
      const at = index;
      index += point.length;
      size += Buffer.byteLength(point);
      if (point === "\r") {
        ends.push(at);
        starts.push(index);
      } else if (point === "\n") {
        if (prior === "\r") starts[starts.length - 1] = index;
        else {
          ends.push(at);
          starts.push(index);
        }
      }
      if (index - checkpoint >= 256) {
        checkpoints.push([index, size]);
        checkpoint = index;
      }
      prior = point;
    }
    ends.push(text.length);
  };
  const floor = (values, value, column = null) => {
    let low = 0,
      high = values.length;
    while (low < high) {
      const mid = (low + high) >>> 1,
        actual = column === null ? values[mid] : values[mid][column];
      if (actual <= value) low = mid + 1;
      else high = mid;
    }
    return low - 1;
  };
  const offset = (position) => {
    ensureCoordinates();
    const { line, character } = position ?? {};
    if (
      !Number.isSafeInteger(line) ||
      line < 0 ||
      line >= starts.length ||
      !Number.isSafeInteger(character) ||
      character < 0
    )
      throw Error("invalid LSP reader UTF-16 position");
    const at = starts[line] + character;
    if (
      at > ends[line] ||
      (at > 0 && /[\ud800-\udbff]/u.test(text[at - 1]) && /[\udc00-\udfff]/u.test(text[at] ?? ""))
    )
      throw Error("LSP reader column outside source or splits surrogate");
    const [from, count] = checkpoints[floor(checkpoints, at, 0)];
    return count + Buffer.byteLength(text.slice(from, at));
  };
  const position = (at) => {
    ensureCoordinates();
    if (bytes === null) {
      bytes = Buffer.from(text);
      state.bufferAllocations++;
    }
    if (
      !Number.isSafeInteger(at) ||
      at < 0 ||
      at > bytes.length ||
      (at < bytes.length && (bytes[at] & 0xc0) === 0x80)
    )
      throw Error("invalid LSP reader byte offset");
    const [from, count] = checkpoints[floor(checkpoints, at, 1)];
    const utf16 =
      from +
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(count, at)).length;
    const line = floor(starts, utf16);
    if (utf16 > ends[line]) throw Error("LSP byte offset inside physical line ending");
    return { line, character: utf16 - starts[line] };
  };
  const source = {
    name,
    text,
    hash: expectedHash,
    bytes: byteLength,
    offset,
    position,
    range(value) {
      const start = offset(value?.start),
        end = offset(value?.end);
      if (end < start) throw Error("reversed LSP reader range");
      return { start, end };
    },
    get fullRange() {
      ensureCoordinates();
      return (fullRange ??= {
        start: { line: 0, character: 0 },
        end: { line: starts.length - 1, character: text.length - starts[starts.length - 1] },
      });
    },
  };
  coordinateStates.set(source, state);
  return source;
}
