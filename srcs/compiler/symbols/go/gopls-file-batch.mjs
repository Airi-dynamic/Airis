/** Multiplex real read-only calls while the native service pins their snapshot.
 * Each nested envelope is sent verbatim and retained with its actual response;
 * the outer capture is stored once rather than repeated for every position. */
import { randomUUID } from "node:crypto";
import { readerCapturedResult } from "../lsp/reader/symbols-lsp-reader-response.mjs";
import { recordSemanticTransport } from "../../semantic/evidence/semantic-execution-metrics.mjs";

export const GOPLS_FILE_BATCH_CAPABILITY = "airi-file-batch/1";
// References depend on declaration admission. Only the Go server's
// immutable position operations can bypass that sequential decision.
const actions = [
  ["hover", "hover"],
  ["definitions", "definition"],
  ["typeDefinitions", "typeDefinition"],
  ["implementations", "implementation"],
];
const methods = new Set(actions.map(([, method]) => "textDocument/" + method));

export function supportsGoplsFileBatch(capabilities) {
  return capabilities?.experimental?.airiFileBatch === GOPLS_FILE_BATCH_CAPABILITY;
}

export async function captureGoplsFileBatch(session, queries, { retain, timeout = 60000 } = {}) {
  if (!supportsGoplsFileBatch(session.capabilities) || !queries.length)
    throw Error("gopls file batch requires the negotiated native extension and real queries");
  const uri = queries[0].params?.textDocument?.uri;
  if (
    typeof uri !== "string" ||
    queries.some(({ method, params }) => !methods.has(method) || params?.textDocument?.uri !== uri)
  )
    throw Error("gopls file batch must contain independent methods for one frozen file");
  const identity = randomUUID();
  const requests = queries.map(({ method, params }, index) => ({
    jsonrpc: "2.0",
    id: `docs-file-batch:${identity}:${index}`,
    method,
    params,
  }));
  const timeouts = queries.map((query) => query.timeout ?? timeout);
  const params = { requests, timeouts };
  for (const request of requests) recordSemanticTransport("logical-request", "lsp", request.method);
  const outer = await session.requestCaptured(
    "airi/fileBatch",
    params,
    timeouts.reduce((sum, value) => sum + value, 0),
  );
  const responses = readerCapturedResult(outer, "airi/fileBatch", params);
  if (!Array.isArray(responses) || responses.length !== requests.length)
    throw Error("native gopls file batch returned an incomplete response set");
  const captures = requests.map((request, index) => {
    const response = responses[index];
    if (
      response?.jsonrpc !== "2.0" ||
      response.id !== request.id ||
      Object.hasOwn(response, "result") === Object.hasOwn(response, "error")
    )
      throw Error("native gopls file batch response does not match its received request");
    return { kind: "lsp-response/1", request, response };
  });
  const retained = await retain?.(outer);
  return captures.map((capture, index) =>
    retained === undefined
      ? capture
      : {
          ...capture,
          transport: { kind: "lsp-file-batch/1", batch: retained, index },
        },
  );
}

/** The negotiated extension holds the file snapshot across requests.
 * Stock gopls can overlap independent reads only at the current position. */
export function goPositionPlan(session) {
  const batch = supportsGoplsFileBatch(session.capabilities);
  return {
    width: batch ? 128 : 1,
    capture: batch ? captureGoplsFileBatch : undefined,
    actions: actions.filter(([, method]) => session.capabilities[method + "Provider"]),
  };
}
