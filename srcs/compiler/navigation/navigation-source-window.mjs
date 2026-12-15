import { sourceWindowGeometry } from "../../src/shared/source/source-window-geometry.mjs";

export const SOURCE_WINDOW = 32768;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Both the delivered source and the relation projector consume the same
// sequence of UTF-8 windows. Only cursor state crosses a window boundary.
export function navigationSourceWindow(bytes, bucket, start, cursor) {
  let end = Math.min((bucket + 1) * SOURCE_WINDOW, bytes.length);
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end++;
  const text = decoder.decode(bytes.subarray(start, end));
  return { start, end, text, ...sourceWindowGeometry(text, cursor) };
}
