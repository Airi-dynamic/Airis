/** Native byte codecs avoid per-byte callbacks; portable fallbacks keep the
 * same standard alphabet without building a second array of byte values. */
export function decodeBase64(value) {
  const native = Uint8Array.fromBase64;
  if (native) return native(value);
  const binary = atob(value),
    bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function encodeBase64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  const parts = [];
  for (let i = 0; i < bytes.length; i += 8192)
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  return btoa(parts.join(""));
}
