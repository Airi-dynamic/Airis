/** Static coordinates use UTF-8 bytes, never JS string offsets. */
const boundary = (bytes, at) =>
  Number.isSafeInteger(at) &&
  at >= 0 &&
  at <= bytes.length &&
  (at === bytes.length || (bytes[at] & 0xc0) !== 0x80);
export function assertByteDomain(bytes, start, end, { point = false } = {}) {
  if (!boundary(bytes, start) || !boundary(bytes, end) || end < start || (!point && start === end))
    throw Error("semantic domain has invalid UTF-8 byte coordinates");
}
