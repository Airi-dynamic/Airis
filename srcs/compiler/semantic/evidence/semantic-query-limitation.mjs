/** A reviewed service boundary may affect admission, never the query's failed
 * state. Bind it to one exact response, byte range and independently reproduced
 * request. Missing integration, transport errors and corrupt data do not qualify. */
import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { SourcePositions } from "../../symbols/symbols-mapping.mjs";
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const methods = new Set([
  "hover",
  "definition",
  "declaration",
  "typeDefinition",
  "implementation",
  "references",
]);
const forbiddenErrors = new Set([-32600, -32601, -32602, -32800, -32801, -32802]);

function responseEnvelope(capture, failed) {
  const request = capture?.request,
    response = capture?.response;
  if (
    capture?.kind !== "lsp-response/1" ||
    request?.jsonrpc !== "2.0" ||
    response?.jsonrpc !== "2.0" ||
    !Number.isSafeInteger(request.id) ||
    request.id !== response.id ||
    typeof request.method !== "string" ||
    !request.params ||
    typeof request.params !== "object" ||
    Object.hasOwn(response, "error") === Object.hasOwn(response, "result")
  )
    throw Error("limitation requires an original JSON-RPC envelope");
  if (failed) {
    if (
      !Number.isInteger(response.error?.code) ||
      forbiddenErrors.has(response.error.code) ||
      typeof response.error?.message !== "string" ||
      !response.error.message.trim()
    )
      throw Error(
        "cancellation, invalid request, unsupported method or transport is not a reviewed service boundary",
      );
  } else if (
    !Object.hasOwn(response, "result") ||
    response.result == null ||
    (Array.isArray(response.result) && !response.result.length)
  )
    throw Error("limitation positive control must have a real result");
  return capture;
}

export function validateQueryLimitation(proof) {
  const raw = proof.raw,
    feature = proof.features?.[0];
  if (
    proof.category !== "language-service-limitation" ||
    proof.status !== "failed" ||
    raw?.kind !== "reproduced-language-service-limitation/1" ||
    !sha(raw.tool?.sha256) ||
    typeof raw.tool.version !== "string" ||
    !raw.tool.version.trim() ||
    !sha(proof.captureDigest) ||
    !sha(proof.context) ||
    typeof proof.variant !== "string" ||
    !proof.variant ||
    proof.features?.length !== 1 ||
    !methods.has(feature) ||
    !Array.isArray(proof.range) ||
    proof.range.length !== 2 ||
    proof.range.some((x) => !Number.isSafeInteger(x) || x < 0) ||
    proof.range[1] <= proof.range[0]
  )
    throw Error("service limitation must identify one precise query and range");
  const capture = responseEnvelope(raw.capture, true),
    reproduction = responseEnvelope(raw.reproduction?.capture, true);
  responseEnvelope(raw.positiveControl, false);
  if (
    capture.request.method !== "textDocument/" + feature ||
    keyOf(capture) !== proof.captureDigest ||
    canonical(capture.request.params) !== canonical(reproduction.request.params) ||
    capture.request.method !== reproduction.request.method ||
    canonical(capture.response.error) !== canonical(reproduction.response.error) ||
    raw.reproduction.kind !== "independent-process/1" ||
    !sha(raw.reproduction.reportDigest) ||
    raw.reproduction.languageServerStarts !== 1 ||
    raw.review?.classification !== "upstream-resolution-boundary" ||
    typeof raw.review.reason !== "string" ||
    !raw.review.reason.trim()
  )
    throw Error("service limitation reproduction or review differs from failed capture");
  const target = raw.target;
  if (
    typeof target?.text !== "string" ||
    digest(target.text) !== proof.sourceHash ||
    target.uri !== capture.request.params.textDocument?.uri ||
    proof.range[1] > Buffer.byteLength(target.text)
  )
    throw Error("service limitation source identity differs");
  const pos = capture.request.params.position;
  if (new SourcePositions(target.text).offset(pos?.line, pos?.character) !== proof.range[0])
    throw Error("service limitation request does not address its declared byte range");
  const sources = raw.sourceEvidence;
  if (
    !Array.isArray(sources) ||
    !sources.length ||
    !sources.some((item) => item.role === "language-service") ||
    sources.some(
      (item) =>
        typeof item.text !== "string" ||
        !sha(item.sha256) ||
        digest(item.text) !== item.sha256 ||
        typeof item.origin !== "string" ||
        !item.origin.trim() ||
        !["language-service", "implementation"].includes(item.role),
    )
  )
    throw Error("service limitation lacks retained pinned implementation evidence");
}

export function matchesQueryLimitation(failure, item) {
  return (
    failure.reason === "failed-position-query" &&
    item.category === "language-service-limitation" &&
    item.captureDigest === failure.captureDigest &&
    item.context === failure.context &&
    failure.contexts?.length === 1 &&
    item.variant === failure.contexts[0] &&
    item.range?.[0] === failure.start &&
    item.range?.[1] === failure.end &&
    item.features?.length === 1 &&
    item.features[0] === failure.feature
  );
}
