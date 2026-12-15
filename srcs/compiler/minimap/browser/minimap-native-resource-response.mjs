/** Native CAS interception serves the same unencoded byte representation as the
 * private reader server. Keep ranges on stored script bytes, before base64 or
 * gzip decoding; each logical payload still authenticates its decoded record. */
export function nativeResourceResponse(bytes, type, requested) {
  const headers = {
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "Content-Range, Accept-Ranges, Content-Length",
    "accept-ranges": "bytes",
    "content-type": type,
  };
  const response = (status, body, contentRange) => ({
    status,
    headers: {
      ...headers,
      "content-length": String(body.byteLength),
      ...(contentRange ? { "content-range": contentRange } : {}),
    },
    body,
  });
  if (requested === undefined) return response(200, bytes);
  const size = BigInt(bytes.byteLength),
    match = typeof requested === "string" ? /^bytes=(\d*)-(\d*)$/iu.exec(requested.trim()) : null,
    invalid = () => response(416, bytes.subarray(0, 0), `bytes */${size}`);
  // Multipart ranges are deliberately unsupported; never return a partial body
  // with a full/ambiguous identity. Keep large suffix/end values exact before clipping.
  if (!match || (!match[1] && !match[2]) || !size) return invalid();
  let start, end;
  if (!match[1]) {
    const suffix = BigInt(match[2]);
    if (!suffix) return invalid();
    start = suffix >= size ? 0n : size - suffix;
    end = size - 1n;
  } else {
    start = BigInt(match[1]);
    if (start >= size) return invalid();
    end = match[2] ? BigInt(match[2]) : size - 1n;
    if (end < start) return invalid();
    if (end >= size) end = size - 1n;
  }
  return response(206, bytes.subarray(Number(start), Number(end) + 1), `bytes ${start}-${end}/${size}`);
}

/** Shared by the actual capture surface and its real-browser contract test. */
export async function respondNativeResource(request, bytes, type, observe = () => {}) {
  let response;
  if (request.method() === "OPTIONS") {
    // A suffix Range is valid HTTP but not CORS-safelisted. The opaque capture
    // document must be able to preflight it without downloading the whole pack.
    response = nativeResourceResponse(bytes.subarray(0, 0), type);
    response.status = 204;
    response.headers["access-control-allow-headers"] = "Range";
    response.headers["access-control-allow-methods"] = "GET, HEAD, OPTIONS";
  } else response = nativeResourceResponse(bytes, type, request.headers().range);
  observe({ responseBytes: response.body.byteLength, status: response.status });
  await request.respond(response);
}
