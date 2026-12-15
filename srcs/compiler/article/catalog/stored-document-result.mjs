/** An invocation-local handoff of already written occurrence roots. This
 * carries no native syntax/page/resource authority and cannot survive JSON. */
const marker = Symbol("stored-document-result"),
  results = new WeakMap();
export function captureStoredDocumentResult(value, { semanticContributions, documentPlanReference }) {
  const token = Object.freeze({});
  results.set(token, Object.freeze({ semanticContributions, documentPlanReference }));
  return { ...value, [marker]: token };
}
export function readStoredDocumentResult(value) {
  const roots = value && results.get(value[marker]);
  if (!roots) return null;
  const { [marker]: _token, documentPlan: _fragment, semanticDocument: _native, ...rest } = value;
  return { ...rest, storageVersion: 4, ...roots };
}
