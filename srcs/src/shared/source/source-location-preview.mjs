const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const continuation = (byte) => (byte & 0xc0) === 0x80;
const low = (unit) => unit >= 0xdc00 && unit <= 0xdfff;
const high = (unit) => unit >= 0xd800 && unit <= 0xdbff;

/** A preview is context around an address, not a materialized source line or
 * symbol span. Keep the real range separately; neither a giant line nor a
 * giant identifier changes this small decoded working set. */
export function sourceLocationPreview(bytes, start, end = start, { fileStart = false } = {}) {
  const bom = fileStart && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0,
    anchor = Math.max(bom, start);
  let left = Math.max(bom, anchor - 80 * 3 - 4),
    right = Math.min(bytes.length, anchor + 160 * 3 + 4);
  while (left < anchor && continuation(bytes[left])) left++;
  while (right < bytes.length && continuation(bytes[right])) right++;
  const before = decoder.decode(bytes.subarray(left, anchor)),
    after = decoder.decode(bytes.subarray(anchor, right)),
    rowStart = Math.max(before.lastIndexOf("\r"), before.lastIndexOf("\n")) + 1,
    ending = after.search(/[\r\n]/u);
  let from = Math.max(rowStart, before.length - 80),
    to = Math.min(ending < 0 ? after.length : ending, 160);
  if (low(before.charCodeAt(from)) && high(before.charCodeAt(from - 1))) from--;
  if (high(after.charCodeAt(to - 1)) && low(after.charCodeAt(to))) to++;
  const prefix = before.slice(from),
    suffix = after.slice(0, to),
    selected = end > anchor ? decoder.decode(bytes.subarray(anchor, Math.min(end, right))).length : 0;
  return {
    preview: prefix + suffix,
    highlight: { start: prefix.length, end: prefix.length + Math.min(suffix.length, selected) },
  };
}
