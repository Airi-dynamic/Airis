import { AsyncLocalStorage } from "node:async_hooks";

/** Presentation IDs belong to one synchronous document-lowering operation.
 * Domain models and query results never contain this mutable render context.
 * AsyncLocalStorage also identifies work escaping a completed scope, instead
 * of assigning its IDs to a later document. */
const documents = new AsyncLocalStorage();

export function withDslSequenceScope(render, { document = null, initialCounts = [] } = {}) {
  const counts = new Map(initialCounts);
  for (const [name, value] of counts)
    if (typeof name !== "string" || !Number.isSafeInteger(value) || value < 0)
      throw Error("invalid DSL allocation prefix");
  const scope = { document, counts, active: true };
  return documents.run(scope, () => {
    try {
      const result = render();
      if (result && typeof result.then === "function") {
        // Report the contract violation synchronously. A rejected continuation
        // is observed here, so rejecting async lowering does not also create
        // an unrelated unhandled-rejection error in the host process.
        Promise.resolve(result).catch(() => {});
        throw new Error("DSL 文档降级作用域必须同步完成，不能返回 Promise");
      }
      return result;
    } finally {
      scope.active = false;
      scope.counts.clear();
    }
  });
}

function currentCounts() {
  const scope = documents.getStore();
  if (!scope) throw new Error("DSL 序号分配需要文档降级作用域");
  if (!scope.active)
    throw new Error(`DSL 序号访问逃逸出已结束的文档降级作用域${scope.document ? `：${scope.document}` : ""}`);
  return scope.counts;
}

/** Allocate presentation IDs in the active document scope. */
export function createDocumentWebIdentities({ onAllocate } = {}) {
  const owned = new Map();
  const allocate = (namespace, prefix, parent = "") => {
    if (parent && !owned.has(parent)) throw Error("foreign document Web identity");
    const sequence = nextDslSequence(namespace),
      name = parent + prefix + "-" + sequence;
    owned.set(name, { namespace, sequence, root: !parent });
    onAllocate?.({ namespace, prefix, sequence });
    return name;
  };
  allocate.derive = (parent, suffix) => {
    if (!owned.has(parent) || !/^[-.][A-Za-z0-9_.-]+$/u.test(suffix))
      throw Error("invalid derived document Web identity");
    const name = parent + suffix;
    owned.set(name, { ...owned.get(parent), root: false });
    return name;
  };
  allocate.peer = (original, prefix) => {
    const leader = owned.get(original);
    if (!leader?.root || !/^[A-Za-z][A-Za-z0-9_.-]*$/u.test(prefix))
      throw Error("invalid shared document Web sequence");
    const name = prefix + "-" + leader.sequence;
    if (owned.has(name)) throw Error("repeated document Web identity");
    owned.set(name, { ...leader, root: false });
    return name;
  };
  return allocate;
}
export function nextDslSequence(kind) {
  const counts = currentCounts();
  const next = (counts.get(kind) ?? 0) + 1;
  counts.set(kind, next);
  return next;
}
