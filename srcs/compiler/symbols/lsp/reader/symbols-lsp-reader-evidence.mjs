/** Bounded measurement only. Does not memoize, omit, reinterpret or synthesize
 * service answers. Sizes describe serialized capture records, not wire bytes. */
import { digest } from "../../../storage/content-identity.mjs";

export function createLspReaderEvidence({ uniqueLimit = 30000 } = {}) {
  if (!Number.isSafeInteger(uniqueLimit) || uniqueLimit < 1 || uniqueLimit > 2000000)
    throw Error("invalid LSP reader evidence limit");
  const methods = new Map(),
    seen = new Set();
  let rpcResponses = 0,
    notifications = 0,
    recordBytes = 0,
    responseBytes = 0,
    duplicateResponseBytes = 0,
    duplicateResponses = 0,
    untrackedResponses = 0,
    largest = null;
  return {
    observe(record) {
      if (
        !record ||
        typeof record.method !== "string" ||
        !record.method ||
        (!Object.hasOwn(record, "response") && record.method !== "textDocument/publishDiagnostics")
      )
        throw Error("invalid LSP reader evidence record");
      const notification = !Object.hasOwn(record, "response");
      const serialized = JSON.stringify(record),
        answer = JSON.stringify(notification ? record.params : record.response);
      if (answer === undefined) throw Error("LSP reader evidence response omitted");
      const bytes = Buffer.byteLength(serialized),
        answerBytes = Buffer.byteLength(answer),
        responseSha256 = digest(answer),
        recordSha256 = digest(serialized);
      const signature = record.method + ":" + responseSha256;
      const row = methods.get(record.method) ?? {
        records: 0,
        rpcResponses: 0,
        notifications: 0,
        recordBytes: 0,
        responseBytes: 0,
        duplicateResponses: 0,
        duplicateResponseBytes: 0,
        largestRecordBytes: 0,
        reusedRpcResponses: 0,
      };
      row.records++;
      row.recordBytes += bytes;
      row.responseBytes += answerBytes;
      row.largestRecordBytes = Math.max(row.largestRecordBytes, bytes);
      if (notification) {
        notifications++;
        row.notifications++;
      } else {
        rpcResponses++;
        row.rpcResponses++;
        if (record.reused === true) row.reusedRpcResponses++;
      }
      recordBytes += bytes;
      responseBytes += answerBytes;
      if (seen.has(signature)) {
        duplicateResponses++;
        duplicateResponseBytes += answerBytes;
        row.duplicateResponses++;
        row.duplicateResponseBytes += answerBytes;
      } else if (seen.size < uniqueLimit) seen.add(signature);
      else untrackedResponses++;
      methods.set(record.method, row);
      const witness = {
        method: record.method,
        recordBytes: bytes,
        recordSha256,
        responseBytes: answerBytes,
        responseSha256,
      };
      if (!largest || largest.recordBytes < bytes) largest = witness;
      return witness;
    },
    summary() {
      return {
        kind: "lsp-reader-response-evidence/1",
        rpcResponses,
        notifications,
        recordBytes,
        responseBytes,
        duplicateResponses,
        duplicateResponseBytes,
        uniqueResponseBodies: seen.size,
        uniqueLimit,
        untrackedResponses,
        largest: largest && { ...largest },
        methods: Object.fromEntries([...methods].sort().map(([method, row]) => [method, { ...row }])),
        boundary:
          "Serialized record/body bytes, not transport bytes; matching response digests are measurement only, not permission to skip queries. Bounded duplicate tracking explicitly reports untracked records. RPC responses include actual answers received before a capture-budget failure; notifications are counted separately.",
      };
    },
  };
}
