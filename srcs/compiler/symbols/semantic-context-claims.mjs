import { createHash } from "node:crypto";
const hex = (v) => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
const headPath =
  /^(nodes|receipts|snapshots|projections|provider-captures|provider-shared|reader-captures|complete-readers|complete-raw-readers|reader-entries|semantic-cache-commits|clangd-query-checkpoints|clangd-scoped-checkpoints|lsp-query-checkpoints)\/[^/]+\.json$/u;
const bucketNodeHead = /^nodes\/([a-f0-9]{2})\/([a-f0-9]{64})\.json$/u;
/** Claims retain exact storage names, including legacy flat heads. A bucket
 * cannot claim a different key or introduce an arbitrary nested pathname. */
export function isSemanticHeadPath(file) {
  if (typeof file !== "string") return false;
  if (headPath.test(file)) return true;
  const node = bucketNodeHead.exec(file);
  return Boolean(node && node[2].startsWith(node[1]));
}
export function validateSemanticContext(record) {
  if (
    !record ||
    !["semantic-context/1", "semantic-context/2", "semantic-head-claims/1"].includes(record.abi) ||
    !hex(record.request)
  )
    throw Error("invalid semantic context");
  if (
    record.abi !== "semantic-head-claims/1" &&
    (!Array.isArray(record.objects) || record.objects.some((v) => !hex(v)))
  )
    throw Error("invalid semantic objects");
  if (record.abi !== "semantic-context/1") {
    if (
      !hex(record.epoch) ||
      (record.abi === "semantic-context/2" && !hex(record.implementation)) ||
      !Array.isArray(record.heads)
    )
      throw Error("invalid semantic epoch claims");
    if (
      record.abi === "semantic-context/2" &&
      createHash("sha256")
        .update(record.request + ":" + record.implementation)
        .digest("hex") !== record.epoch
    )
      throw Error("mismatched semantic epoch identity");
    const seen = new Set();
    for (const head of record.heads) {
      if (!head || !isSemanticHeadPath(head.file) || !hex(head.witness) || seen.has(head.file))
        throw Error("invalid owned semantic head");
      seen.add(head.file);
    }
  }
  return record;
}
