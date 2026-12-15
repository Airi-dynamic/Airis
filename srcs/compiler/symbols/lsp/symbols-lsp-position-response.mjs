/** Classify retained server envelopes without altering the original response.
 * This transformation can be replayed without a language-server process. */
import { emptyLspPosition, unsupportedLspPosition } from "./symbols-lsp-errors.mjs";

// JDT LS v1.50.0 wraps its nullable typeDefinition return in Either.forLeft.
// Its locked LSP4j 0.24.0 serializer omits the result property for Either(null),
// unlike literal null. This exact server/version/method shape represents
// an empty result; all other envelopes keep the usual JSON-RPC checks.
// Never repair the stored envelope or generalize this to errors/other methods.
function jdtOmittedNullResult(capture, language, version, method) {
  return (
    language === "java" &&
    version === "1.50.0" &&
    method === "textDocument/typeDefinition" &&
    Object.keys(capture.response).length === 2 &&
    Object.hasOwn(capture.response, "jsonrpc") &&
    Object.hasOwn(capture.response, "id")
  );
}

export function classifyLspPositionResponse(
  capture,
  { language, version, method, positionContext = {}, unsupportedPosition = () => false } = {},
) {
  if (capture?.kind === "lsp-not-requested/1") {
    if (capture.method !== method || capture.reason !== "unsupported-capability")
      throw Error("invalid unrequested LSP capability evidence");
    return { status: "unsupported", reason: capture.reason, value: null };
  }
  if (
    capture?.kind !== "lsp-response/1" ||
    capture.request?.method !== method ||
    capture.request?.jsonrpc !== "2.0" ||
    capture.response?.jsonrpc !== "2.0" ||
    !Object.hasOwn(capture.request, "id") ||
    !Object.hasOwn(capture.response, "id") ||
    !(
      Number.isSafeInteger(capture.request.id) ||
      (typeof capture.request.id === "string" && capture.request.id.length > 0)
    ) ||
    capture.request.id !== capture.response.id
  )
    throw Error("position response lacks an intact matching JSON-RPC envelope");
  if (jdtOmittedNullResult(capture, language, version, method))
    return { status: "queried-empty", reason: "jdtls-1.50.0-lsp4j-either-null-result-omitted", value: null };
  if (Object.hasOwn(capture.response, "result") === Object.hasOwn(capture.response, "error"))
    throw Error("position response lacks an intact matching JSON-RPC envelope");
  if (Object.hasOwn(capture.response, "error")) {
    const error = capture.response.error;
    if (!error || !Number.isInteger(error.code) || typeof error.message !== "string")
      throw Error("invalid captured JSON-RPC error");
    const message = method + ": " + error.message;
    if (emptyLspPosition(language, version, method, message))
      return { status: "queried-empty", reason: message, value: null };
    if (
      unsupportedLspPosition(language, version, method, message, positionContext) ||
      unsupportedPosition(message)
    )
      return { status: "unsupported", reason: message, value: null };
    return {
      status: "failed",
      reason: message,
      value: null,
      failure: { kind: "rpc", request: capture.request, response: capture.response },
    };
  }
  const value = capture.response.result;
  return {
    status: value === null || (Array.isArray(value) && !value.length) ? "queried-empty" : "result",
    value,
  };
}

/** Legacy consumers remain fail-closed until they can deliver failed coverage
 * and enforce release acceptance. Classification itself must not conflate one
 * valid server error with an invalid capture or an empty semantic answer. */
export function normalizeLspPositionResponse(capture, options) {
  const answer = classifyLspPositionResponse(capture, options);
  if (answer.status !== "failed") return answer;
  const error = new Error(answer.reason);
  error.lspFailure = answer.failure;
  throw error;
}
