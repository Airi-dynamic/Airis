import { SharedReads } from "../../resources/shared-read.ts";
import { readBoundedBody, responseSignal } from "../../resources/response-body.mjs";
/** Bounded canonical fragment packs. HTTP ranges still name individual logical records. */
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import {
  minimapFragmentLocation,
  minimapFragmentRange,
  MINIMAP_FRAGMENT_PACK_MAX_RAW,
} from "../../../shared/minimap/minimap-fragment-pack.mjs";
import { ByteCache } from "../../resources/byte-cache.ts";
import { resources } from "../../resources/resource-provider.ts";
import { ResourceFailure, reportResourceFailure } from "../../resources/resource-failure.ts";
const text = new TextDecoder("utf-8", { fatal: true });
const envelope = (base64) => `airiPayload("${base64}")\n`;
function unpack(payload, hash, maxPackBytes, maxWireBytes) {
  if (payload.length > maxWireBytes || portableIndexCodec.digest(payload) !== hash)
    throw Error("Payload record pack identity mismatch");
  const value = text.decode(payload),
    match = /^airiPayload\("([A-Za-z0-9+/]*={0,2})"\)\n$/u.exec(value);
  if (!match) throw Error("Invalid payload record pack envelope");
  const raw = portableIndexCodec.unbase64(match[1]);
  if (raw.length > maxPackBytes || portableIndexCodec.base64(raw) !== match[1])
    throw Error("Invalid payload record pack encoding");
  return raw;
}
export class MinimapFragmentTransport {
  constructor({
    baseURL = "",
    maxBytes = 32 * 2 ** 20,
    maxPackBytes = MINIMAP_FRAGMENT_PACK_MAX_RAW,
    extension = ".bin",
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
      throw Error("Invalid payload record base URL");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw Error("Invalid payload record cache budget");
    if (!Number.isSafeInteger(maxPackBytes) || maxPackBytes < 1 || ![".js", ".bin"].includes(extension))
      throw Error("Invalid payload pack bounds");
    this.maxPackBytes = maxPackBytes;
    this.maxWireBytes = 16 + 4 * Math.ceil(maxPackBytes / 3);
    this.extension = extension;
    this.cache = new ByteCache(maxBytes);
    this.fetchResource = fetchResource;
    this.loadResource = loadResource;
    /** @type {SharedReads<Uint8Array>} */
    this.reads = new SharedReads();
    this.disposed = false;
  }
  async fetchResponse(url, options) {
    let response = await this.fetchResource(url, options);
    if (response.status !== 404 && response.status !== 410) return response;
    // As with ResourceProvider, confirm persistent absence against a fresh
    // response before asking the existing release owner to recover this page.
    // A transient error or cancellation must not imply a retired generation.
    await response.body?.cancel();
    options.signal?.throwIfAborted();
    response = await this.fetchResource(url, { ...options, cache: "reload" });
    if (response.status !== 404 && response.status !== 410) return response;
    await response.body?.cancel();
    options.signal?.throwIfAborted();
    const error = new ResourceFailure(`资源读取失败 (${response.status})`, "missing", url);
    reportResourceFailure(error);
    throw error;
  }
  async whole(url, location, signal) {
    const response = await this.fetchResponse(url, { signal });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw Error("Expected whole payload record pack");
    }
    return this.acceptWhole(await readBoundedBody(response, this.maxWireBytes, signal), location.pack);
  }
  acceptWhole(payload, hash) {
    const raw = unpack(payload, hash, this.maxPackBytes, this.maxWireBytes);
    this.cache.set("pack:" + hash, raw);
    return raw;
  }
  async read(input, signal, { whole = false, windowBytes = 0 } = {}) {
    const location = minimapFragmentLocation(input);
    const cached = this.cache.get("pack:" + location.pack);
    if (cached) return this.slice(cached, location);
    const url = new URL(location.pack + this.extension, this.baseURL).href;
    if (this.baseURL.protocol === "file:") {
      // ResourceProvider's classic script bridge authenticates the same canonical envelope.
      const raw = await this.loadResource({ url, digest: location.pack, encoding: "payload-script" }, signal);
      signal.throwIfAborted();
      if (
        raw.length > this.maxPackBytes ||
        portableIndexCodec.digest(envelope(portableIndexCodec.base64(raw))) !== location.pack
      )
        throw Error("Payload record file pack identity mismatch");
      this.cache.set("pack:" + location.pack, raw);
      return this.slice(raw, location);
    }
    // A reader requesting one member can join an already requested pack.
    // Its own subscription keeps the pack alive if the bulk reader exits.
    if (whole || this.reads.hasPending("pack:" + location.pack)) {
      const raw = await this.subscribe(
        "pack:" + location.pack,
        (shared) => this.whole(url, location, responseSignal(shared)),
        signal,
      );
      return this.slice(raw, location);
    }
    if (windowBytes) return this.nearby(url, location, signal, windowBytes);
    signal = responseSignal(signal);
    const range = minimapFragmentRange(location);
    const response = await this.fetchResponse(url, {
      headers: { Range: `bytes=${range.start}-${range.end}` },
      signal,
    });
    if (response.status === 200) {
      // Fetch transparently decompresses Content-Encoding gzip; authenticate the decoded canonical script.
      return this.slice(
        this.acceptWhole(await readBoundedBody(response, this.maxWireBytes, signal), location.pack),
        location,
      );
    }
    if (response.status !== 206) {
      await response.body?.cancel();
      throw Error("Unexpected payload record range status");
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
      Number(expected[3]) > this.maxWireBytes
    ) {
      await response.body?.cancel();
      throw Error("Incorrect payload record Content-Range");
    }
    const encoded = await readBoundedBody(response, range.length, signal);
    if (encoded.length !== range.length) throw Error("Truncated payload record range");
    const base64 = text.decode(encoded);
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(base64)) throw Error("Invalid payload record range encoding");
    const raw = portableIndexCodec.unbase64(base64);
    if (raw.length < location.bytes || portableIndexCodec.base64(raw) !== base64)
      throw Error("Invalid payload record range padding");
    return raw.slice(0, location.bytes);
  }
  /** Reuse neighbouring record bytes without retaining a whole physical pack.
   * Partial pages carry no pack-authentication receipt: the logical consumer
   * still verifies its exact record, as on the ordinary HTTP Range path. */
  async nearby(url, location, signal, windowBytes) {
    if (
      !Number.isSafeInteger(windowBytes) ||
      windowBytes < 3 ||
      windowBytes % 3 ||
      windowBytes > this.maxPackBytes
    )
      throw Error("Invalid payload record window size");
    const start = Math.floor(location.offset / windowBytes) * windowBytes,
      end = Math.min(
        this.maxPackBytes,
        Math.ceil((location.offset + location.bytes) / windowBytes) * windowBytes,
      ),
      cacheKey = (offset) => `range:${location.pack}:${windowBytes}:${offset}`,
      cached = [];
    for (let offset = start; offset < end; offset += windowBytes) {
      const page = this.cache.get(cacheKey(offset));
      if (!page) break;
      cached.push(page);
    }
    const count = Math.ceil((end - start) / windowBytes);
    let raw;
    if (cached.length === count) {
      raw = new Uint8Array(cached.reduce((bytes, page) => bytes + page.length, 0));
      let offset = 0;
      for (const page of cached) {
        raw.set(page, offset);
        offset += page.length;
      }
    } else {
      raw = await this.subscribe(
        `window:${location.pack}:${start}:${end}`,
        async (caller) => {
          const shared = responseSignal(caller);
          const range = minimapFragmentRange({ pack: location.pack, offset: start, bytes: end - start }),
            response = await this.fetchResponse(url, {
              headers: { Range: `bytes=${range.start}-${range.end}` },
              // Neighbour windows overlap and can have different lengths.
              // This transport already owns their bounded byte cache; do not
              // combine a second cache's partial representations in the body.
              cache: "no-store",
              signal: shared,
            });
          if (response.status === 200) {
            const pack = this.acceptWhole(
              await readBoundedBody(response, this.maxWireBytes, shared),
              location.pack,
            );
            return pack.slice(start, end);
          }
          if (response.status !== 206) {
            await response.body?.cancel();
            throw Error("Unexpected payload record range status");
          }
          const encoding = response.headers.get("content-encoding");
          if (encoding && encoding.toLowerCase() !== "identity") {
            await response.body?.cancel();
            const pack = await this.whole(url, location, shared);
            return pack.slice(start, end);
          }
          const expected = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers.get("content-range") ?? ""),
            last = Number(expected?.[2]),
            total = Number(expected?.[3]);
          // The final window may reach the canonical script's three-byte
          // suffix. Closed HTTP ranges are then clamped to the representation.
          if (
            !expected ||
            Number(expected[1]) !== range.start ||
            !Number.isSafeInteger(total) ||
            total > this.maxWireBytes ||
            total <= range.start + 3 ||
            (total - 16) % 4 ||
            last !== Math.min(range.end, total - 1)
          ) {
            await response.body?.cancel();
            throw Error("Incorrect payload record window Content-Range");
          }
          const encoded = await readBoundedBody(response, range.length, shared);
          shared.throwIfAborted();
          if (encoded.length !== last - range.start + 1)
            throw Error(
              `Truncated payload record window [url=${url}; requested=${range.start}-${range.end}; received=${response.headers.get("content-range")}; bytes=${encoded.length}]`,
            );
          const base64 = text.decode(encoded.subarray(0, Math.min(last + 1, total - 3) - range.start));
          if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(base64)) throw Error("Invalid payload record window encoding");
          const value = portableIndexCodec.unbase64(base64);
          if (portableIndexCodec.base64(value) !== base64)
            throw Error("Invalid payload record window padding");
          shared.throwIfAborted();
          for (let offset = 0; offset < value.length; offset += windowBytes)
            this.cache.set(cacheKey(start + offset), value.slice(offset, offset + windowBytes));
          return value;
        },
        signal,
      );
    }
    signal.throwIfAborted();
    return this.slice(raw, { offset: location.offset - start, bytes: location.bytes });
  }
  slice(pack, location) {
    if (location.offset + location.bytes > pack.length) throw Error("Truncated payload record pack");
    return pack.slice(location.offset, location.offset + location.bytes);
  }
  /**
   * @param {string} key
   * @param {(signal: AbortSignal) => Promise<Uint8Array>} operation
   * @param {AbortSignal} signal
   * @returns {Promise<Uint8Array>} */
  subscribe(key, operation, signal) {
    signal.throwIfAborted();
    if (this.disposed) throw Error("Payload record transport disposed");
    return this.reads.read(key, signal, operation);
  }
  dispose() {
    this.disposed = true;
    this.reads.dispose();
    this.cache.clear();
  }
}
