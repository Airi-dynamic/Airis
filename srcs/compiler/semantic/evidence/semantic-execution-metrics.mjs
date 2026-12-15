/** Per-invocation transport work, excluded from immutable semantic identities.
 * Nested collectors contribute to their parent; concurrent projects do not. */
import { AsyncLocalStorage } from "node:async_hooks";
const observations = new AsyncLocalStorage();
export function recordSemanticTransport(kind, protocol, method) {
  for (const counter of observations.getStore() ?? []) {
    if (kind === "start") counter.languageServerStarts++;
    else if (kind === "request") counter.semanticRpcRequests++;
    else if (kind !== "logical-request") throw Error("unknown semantic transport event");
    if (kind !== "start" && (kind === "logical-request" || method !== "airi/fileBatch")) {
      counter.semanticLogicalRequests++;
      const key = protocol + ":" + method;
      counter.logicalRequests[key] = (counter.logicalRequests[key] ?? 0) + 1;
    }
    if (kind === "logical-request") continue;
    const key = kind === "start" ? protocol : protocol + ":" + method;
    const group = kind === "start" ? counter.servers : counter.requests;
    group[key] = (group[key] ?? 0) + 1;
  }
}
export async function measureSemanticExecution(run) {
  const counters = {
    languageServerStarts: 0,
    semanticRpcRequests: 0,
    semanticLogicalRequests: 0,
    servers: {},
    requests: {},
    logicalRequests: {},
  };
  const started = performance.now();
  try {
    const value = await observations.run([...(observations.getStore() ?? []), counters], run);
    return {
      value,
      metrics: {
        schema: "SemanticExecutionMetrics/1",
        ...counters,
        elapsedMs: performance.now() - started,
        boundary:
          "Actual Node LSP/tsserver starts and outgoing wire requests; logicalRequests also counts the real nested native fileBatch calls. Separate worker processes and non-LSP compiler subprocesses are not counted; cache replay counts neither.",
      },
    };
  } catch (error) {
    error.semanticExecutionMetrics = {
      schema: "SemanticExecutionMetrics/1",
      ...counters,
      elapsedMs: performance.now() - started,
    };
    throw error;
  }
}
