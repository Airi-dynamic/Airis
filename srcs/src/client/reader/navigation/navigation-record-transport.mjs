import { SharedReads } from "../../resources/shared-read.ts";
import { readBoundedBody, responseSignal } from "../../resources/response-body.mjs";
/** Authenticated direct NAV records with bounded HTTP Range, whole and file loading. */
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import { navigationRef } from "../../../shared/navigation/navigation-identity.mjs";
import { ByteCache } from "../../resources/byte-cache.ts";
import { resources } from "../../resources/resource-provider.ts";
import { ResourceFailure } from "../../resources/resource-failure.ts";
import {
  NAVIGATION_RECORD_MAX_PACK_BYTES,
  NAVIGATION_RECORD_MAX_WIRE_BYTES,
  decodeNavigationRecord,
  navigationRecordLocation,
  navigationRecordRange,
} from "../../../shared/navigation/navigation-record-codec.mjs";
const text = new TextDecoder("utf-8", { fatal: true });
const envelope = (base64) => `airiPayload("${base64}")\n`;
function responseFailure(response, url) {
  return [404, 410].includes(response.status)
    ? new ResourceFailure(`此冻结版本的源码资源不可用（HTTP ${response.status}）。`, "missing", url)
    : Error(`源码资源读取失败（HTTP ${response.status}）。`);
}
function unpack(payload, hash) {
  if (payload.length > NAVIGATION_RECORD_MAX_WIRE_BYTES || portableIndexCodec.digest(payload) !== hash)
    throw Error("Navigation record pack identity mismatch");
  const value = text.decode(payload),
    match = /^airiPayload\("([A-Za-z0-9+/]*={0,2})"\)\n$/u.exec(value);
  if (!match) throw Error("Invalid navigation record pack envelope");
  const raw = portableIndexCodec.unbase64(match[1]);
  if (raw.length > NAVIGATION_RECORD_MAX_PACK_BYTES || portableIndexCodec.base64(raw) !== match[1])
    throw Error("Invalid navigation record pack encoding");
  return raw;
}
export class NavigationRecordTransport {
  constructor({
    baseURL,
    maxBytes = 32 * 2 ** 20,
    fetchResource = globalThis.fetch.bind(globalThis),
    loadResource = (request, signal) => resources.read(request, signal),
  } = {}) {
    this.baseURL = new URL(baseURL);
    if (!this.baseURL.pathname.endsWith("/")) this.baseURL.pathname += "/";
    if (
      this.baseURL.search ||
      this.baseURL.hash ||
      !["http:", "https:", "file:"].includes(this.baseURL.protocol)
    )
      throw Error("Invalid navigation record base URL");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
      throw Error("Invalid navigation record cache budget");
    this.cache = new ByteCache(maxBytes);
    this.fetchResource = fetchResource;
    this.loadResource = loadResource;
    /** @type {SharedReads<Uint8Array>} */
    this.reads = new SharedReads();
    this.disposed = false;
  }
  async whole(url, location, signal) {
    const response = await this.fetchResource(url, { signal });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw responseFailure(response, url);
    }
    return this.acceptWhole(
      await readBoundedBody(response, NAVIGATION_RECORD_MAX_WIRE_BYTES, signal),
      location.pack,
    );
  }
  acceptWhole(payload, hash) {
    const raw = unpack(payload, hash);
    this.cache.set("pack:" + hash, raw);
    return raw;
  }
  async read(location, signal) {
    const cached = this.cache.get("pack:" + location.pack);
    if (cached) return this.slice(cached, location);
    const url = new URL(location.pack + ".js", this.baseURL).href;
    if (this.baseURL.protocol === "file:") {
      // ResourceProvider's classic script bridge authenticates the same canonical envelope.
      const raw = await this.loadResource({ url, digest: location.pack, encoding: "payload-script" }, signal);
      signal.throwIfAborted();
      if (
        raw.length > NAVIGATION_RECORD_MAX_PACK_BYTES ||
        portableIndexCodec.digest(envelope(portableIndexCodec.base64(raw))) !== location.pack
      )
        throw Error("Navigation record file pack identity mismatch");
      this.cache.set("pack:" + location.pack, raw);
      return this.slice(raw, location);
    }
    signal = responseSignal(signal);
    const range = navigationRecordRange(location);
    const response = await this.fetchResource(url, {
      headers: { Range: `bytes=${range.start}-${range.end}` },
      signal,
    });
    if (response.status === 200) {
      // Fetch transparently decompresses Content-Encoding gzip; authenticate the decoded canonical script.
      return this.slice(
        this.acceptWhole(
          await readBoundedBody(response, NAVIGATION_RECORD_MAX_WIRE_BYTES, signal),
          location.pack,
        ),
        location,
      );
    }
    if (response.status !== 206) {
      await response.body?.cancel();
      throw responseFailure(response, url);
    }
    const encoding = response.headers.get("content-encoding");
    if (encoding && encoding.toLowerCase() !== "identity") {
      // Encoded representation offsets need not name script bytes. Retry a complete authenticated representation.
      await response.body?.cancel();
      return this.slice(await this.whole(url, location, signal), location);
    }
    const expected = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers.get("content-range") ?? "");
    if (
      !expected ||
      Number(expected[1]) !== range.start ||
      Number(expected[2]) !== range.end ||
      !Number.isSafeInteger(Number(expected[3])) ||
      Number(expected[3]) < range.end + 4 ||
      Number(expected[3]) > NAVIGATION_RECORD_MAX_WIRE_BYTES
    ) {
      await response.body?.cancel();
      throw Error("Incorrect navigation record Content-Range");
    }
    const encoded = await readBoundedBody(response, range.length, signal);
    if (encoded.length !== range.length) throw Error("Truncated navigation record range");
    const base64 = text.decode(encoded);
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(base64)) throw Error("Invalid navigation record range encoding");
    const raw = portableIndexCodec.unbase64(base64);
    if (raw.length < location.bytes || portableIndexCodec.base64(raw) !== base64)
      throw Error("Invalid navigation record range padding");
    return raw.slice(0, location.bytes);
  }
  slice(pack, location) {
    if (location.offset + location.bytes > pack.length) throw Error("Truncated navigation record pack");
    return pack.slice(location.offset, location.offset + location.bytes);
  }
  subscribe(key, operation, signal) {
    signal.throwIfAborted();
    if (this.disposed) throw Error("Navigation record transport disposed");
    return this.reads.read(key, signal, operation);
  }
  async load(input, inputLocation, signal = new AbortController().signal) {
    const ref = navigationRef(input),
      location = navigationRecordLocation(inputLocation);
    const key = "record:" + location.hash;
    let raw = this.cache.get(key);
    if (!raw)
      raw = await this.subscribe(
        key,
        async (sharedSignal) => {
          const bytes = await this.read(location, sharedSignal);
          sharedSignal.throwIfAborted();
          if (portableIndexCodec.digest(bytes) !== location.hash)
            throw Error("Navigation record identity mismatch");
          this.cache.set(key, bytes);
          return bytes;
        },
        signal,
      );
    signal.throwIfAborted();
    const value = decodeNavigationRecord(raw, location.pack);
    for (const child of value.children)
      if (child.pack === location.pack && child.offset + child.bytes > location.offset)
        throw Error("Navigation record local link is not backward");
    if (portableIndexCodec.digest(envelope(portableIndexCodec.base64(value.gzip))) !== ref.hash)
      throw Error("Navigation record semantic envelope mismatch");
    return value;
  }
  dispose() {
    this.disposed = true;
    this.reads.dispose();
    this.cache.clear();
  }
}
