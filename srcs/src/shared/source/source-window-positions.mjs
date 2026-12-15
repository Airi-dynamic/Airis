import { SOURCE_POSITION_ABI, sourceWindowPoint } from "./source-window-geometry.mjs";

/** Index only the authenticated window. Repeated compiler/reader lookups
 * then need one line search and no per-point UTF-8 encoding or decoding. */
export function createSourceWindowPositions(window) {
  const { start, text, geometry } = window;
  if (geometry?.abi !== SOURCE_POSITION_ABI) throw Error("Missing source position directory");
  const content = text.slice(geometry.skipUnits);
  const lines = [0];
  for (const match of content.matchAll(/\r\n|\r|\n/gu)) lines.push(match.index + match[0].length);
  const starts = Uint32Array.from(lines);
  // ASCII byte offsets already are UTF-16 offsets. For other windows, leave
  // continuation bytes at zero and store each valid boundary as offset + 1.
  let boundaries;
  if (/[^\x00-\x7f]/u.test(content)) {
    boundaries = new Uint32Array(new TextEncoder().encode(content).length + 1);
    let byte = 0;
    for (let unit = 0; unit < content.length;) {
      boundaries[byte] = unit + 1;
      const code = content.codePointAt(unit);
      byte += code < 0x80 ? 1 : code < 0x800 ? 2 : code <= 0xffff ? 3 : 4;
      unit += code <= 0xffff ? 1 : 2;
    }
    boundaries[byte] = content.length + 1;
  }
  return (offset) => {
    const byte = offset - start - geometry.skipBytes;
    if (byte < 0) return sourceWindowPoint(window, offset);
    let unit = boundaries ? (boundaries[byte] ?? 0) - 1 : byte;
    if (!Number.isSafeInteger(byte) || unit < 0 || unit > content.length)
      throw Error("Invalid UTF-8 source position");
    // Both boundaries in CR|LF and CRLF| map to the start of the next line.
    if (unit > 0 && content.charCodeAt(unit) === 10 && content.charCodeAt(unit - 1) === 13) unit++;
    let low = 0,
      high = starts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (starts[middle] <= unit) low = middle;
      else high = middle;
    }
    return {
      lineNumber: geometry.lineNumber + low,
      column: (low ? 1 : geometry.column) + unit - starts[low],
    };
  };
}
