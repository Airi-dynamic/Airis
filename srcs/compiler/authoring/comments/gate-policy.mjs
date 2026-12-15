/** Admission policy is independent of annotation-quality thresholds. */
export const GATE_POLICY = "frozen-local-degradation/2";
export const INDEX_FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
function* errorNodes(error) {
  const pending = [error],
    seen = new Set();
  while (pending.length) {
    const node = pending.pop();
    if (node && typeof node === "object") {
      if (seen.has(node)) continue;
      seen.add(node);
      if (node.cause) pending.push(node.cause);
      if (Array.isArray(node.errors)) pending.push(...node.errors);
    }
    yield node;
  }
}
const message = (error) => error?.message ?? (typeof error === "string" ? error : "");
const unsafe = (error) =>
  /unsafe |escapes (?:.*root|.*workspace)|path traversal|symbolic link|ownership conflict|output ownership/iu.test(
    message(error),
  );
const interrupted = (error) => error?.name === "AbortError" || error?.code === "ABORT_ERR";
export function safetyFailure(error) {
  return [...errorNodes(error)].some(unsafe);
}
/** A batch or wrapper must not hide security errors or user cancellation. */
export function fatalPreparationFailure(error) {
  return [...errorNodes(error)].some((node) => unsafe(node) || interrupted(node));
}
export function transientIndexFailure(error) {
  if (fatalPreparationFailure(error)) return false;
  const leaves = [...errorNodes(error)].filter((node) => !node?.cause && !node?.errors?.length);
  return (
    leaves.length > 0 &&
    leaves.every(
      (node) =>
        ["ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNREFUSED"].includes(node?.code) ||
        /connection (?:closed|reset)|transport .*closed/iu.test(message(node)),
    )
  );
}
