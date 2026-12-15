/** Reader transport evidence is independent of conversion and cache layout. */
import { keyOf } from "../../../storage/content-identity.mjs";

export function preserveReaderCapture(error, capture) {
  if (!capture) return error;
  const failure = error instanceof Error ? error : new Error(String(error), { cause: error });
  failure.readerRawCapture = capture;
  return failure;
}

export function readerCapturedResult(capture, method, params) {
  const request = capture?.request,
    response = capture?.response;
  if (
    capture?.kind !== "lsp-response/1" ||
    request?.jsonrpc !== "2.0" ||
    response?.jsonrpc !== "2.0" ||
    request.method !== method ||
    request.id === undefined ||
    request.id === null ||
    request.id !== response.id ||
    (request.params !== params && keyOf(request.params) !== keyOf(params)) ||
    Object.hasOwn(response, "result") === Object.hasOwn(response, "error")
  )
    throw Error("reader response lacks an intact matching JSON-RPC envelope");
  if (Object.hasOwn(response, "error")) {
    const value = response.error;
    if (!value || !Number.isInteger(value.code) || typeof value.message !== "string")
      throw Error("invalid captured reader JSON-RPC error");
    const error = new Error(method + ": " + value.message);
    error.lspFailure = { kind: "rpc", request, response };
    throw error;
  }
  if (response.result === undefined) throw Error("LSP reader omitted response");
  return response.result;
}

export async function requestLspReaderRecord(session, method, params, timeout = 60000) {
  // Legacy test/plugin transports are explicitly result-only. Do not invent
  // IDs or envelopes for them; their checkpoint namespace stays separate.
  if (typeof session.requestCaptured !== "function")
    return { response: await session.request(method, params, timeout), reused: false };
  let capture;
  try {
    capture = await session.requestCaptured(method, params, timeout);
    return { response: readerCapturedResult(capture, method, params), capture, reused: false };
  } catch (error) {
    throw preserveReaderCapture(error, capture);
  }
}
