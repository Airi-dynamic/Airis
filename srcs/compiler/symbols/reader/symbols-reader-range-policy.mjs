/** Recorded collector semantics, never inferred from language or response shape. */
const policies = new Set([
  "lsp-enclosing-range",
  "gopls-identifier-range/1",
  "pyright-identifier-range/1",
  "jdt-enclosing-range/1",
  // Native LLVM17 index callers expose an identifier range, not a fabricated
  // function body. The collector verifies its exact service contract and all
  // same-file call-site coordinates before this downstream packing step.
  "clangd17-index-identifier-range/1",
]);
export function readerHierarchyRangePolicy(record) {
  if (!record || typeof record !== "object") throw Error("invalid reader range policy record");
  // Legacy sidecars without a policy retain the original strict enclosing rule.
  if (!Object.hasOwn(record, "hierarchyRangePolicy")) return "lsp-enclosing-range";
  const policy = record.hierarchyRangePolicy;
  if (!policies.has(policy)) throw Error("unknown recorded LSP hierarchy range policy");
  return policy;
}
