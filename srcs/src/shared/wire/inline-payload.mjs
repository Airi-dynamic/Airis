import { gunzipSync } from "fflate";

export const INLINE_PAYLOAD_ENCODING = "gzip-base64-v1";
export const ARTICLE_SHELL_OPEN = '<script type="application/json" id="airi-article-shell">';

export function articleShellFile(digest) {
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest)) throw Error("Invalid article digest");
  return "content-shards/" + digest + ".bin";
}

/** Static captures and live patches parse the same article as the reader. */
export function expandArticleShell(html, inflate) {
  const start = html.indexOf(ARTICLE_SHELL_OPEN);
  if (start < 0 || !html.startsWith('{"encoding":"', start + ARTICLE_SHELL_OPEN.length)) return html;
  const from = start + ARTICLE_SHELL_OPEN.length;
  const end = html.indexOf("</script>", from);
  if (end < 0) throw Error("Unclosed article shell");
  const text = decodeInlinePayload(JSON.parse(html.slice(from, end)), inflate);
  return html.slice(0, start) + text + html.slice(end + "</script>".length);
}
const decoder = new TextDecoder("utf-8", { fatal: true });
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
const crc32 = (bytes) => {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) crc = crcTable[(crc ^ bytes[index]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

/** Legacy strings and explicitly versioned compressed strings share one reader.
 * Unknown encodings and damaged payloads fail rather than becoming empty HTML. */
export function decodeInlinePayload(value, inflate = gunzipSync) {
  if (typeof value === "string") return value;
  return decodePackedPayload(value, packedBytes(value), inflate);
}
function decodePackedPayload(value, packed, inflate) {
  const raw = inflate(packed);
  if (
    raw.length !== rawBytes(value, packed) ||
    crc32(raw) !== new DataView(packed.buffer, packed.byteOffset + packed.length - 8, 4).getUint32(0, true)
  )
    throw Error("Damaged inline payload");
  return decoder.decode(raw);
}

function packedBytes(value) {
  if (
    ![INLINE_PAYLOAD_ENCODING, "gzip-base64"].includes(value?.encoding) ||
    typeof value.data !== "string" ||
    (value.encoding === INLINE_PAYLOAD_ENCODING &&
      (!Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.bytes > 512 * 2 ** 20))
  )
    throw Error("Incompatible inline payload");
  let packed;
  if (Uint8Array.fromBase64) packed = Uint8Array.fromBase64(value.data);
  else {
    const binary = atob(value.data);
    packed = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) packed[index] = binary.charCodeAt(index);
  }
  if (packed.length < 18) throw Error("Truncated inline payload");
  return packed;
}
function rawBytes(value, packed) {
  const bytes =
    value.encoding === INLINE_PAYLOAD_ENCODING
      ? value.bytes
      : new DataView(packed.buffer, packed.byteOffset + packed.length - 4, 4).getUint32(0, true);
  if (bytes > 512 * 2 ** 20) throw Error("Inline payload exceeds its budget");
  return bytes;
}

export function parseInlineJson(text, inflate = gunzipSync) {
  const value = JSON.parse(text);
  return value?.encoding ? JSON.parse(decodeInlinePayload(value, inflate)) : value;
}
export { parseInlineJson as parseInlineSearchSeed };

/** Native streaming gzip validates its checksum and avoids JS inflate/CRC
 * work for a giant seed. The synchronous decoder remains the compatibility path. */
export async function decodeInlinePayloadAsync(value, signal) {
  if (typeof value === "string") return value;
  signal?.throwIfAborted();
  return decodePackedPayloadAsync(value, packedBytes(value), signal);
}

export async function decodePackedPayloadAsync(value, packed, signal) {
  if (typeof DecompressionStream === "undefined") return decodePackedPayload(value, packed, gunzipSync);
  const expected = rawBytes(value, packed);
  // The bytes already belong to this Worker. A Blob adds another backing
  // store/read operation and can fail in WebKit's file-origin Workers.
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(packed);
      controller.close();
    },
  });
  const stream = source.pipeThrough(new DecompressionStream("gzip"), { signal });
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  signal?.throwIfAborted();
  if (raw.length !== expected) throw Error("Damaged inline payload");
  return decoder.decode(raw);
}
export async function parseInlineSearchSeedAsync(text, signal) {
  const value = JSON.parse(text);
  return value?.encoding ? JSON.parse(await decodeInlinePayloadAsync(value, signal)) : value;
}
