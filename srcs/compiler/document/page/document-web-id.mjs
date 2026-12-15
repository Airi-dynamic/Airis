export function validateDocumentWebNamespace(namespace) {
  if (namespace != null && (typeof namespace !== "string" || !/^[a-f0-9]{64}$/u.test(namespace)))
    throw TypeError("document Web namespace must be a complete lowercase SHA-256 identity");
}
export function documentWebId(id, namespace) {
  return namespace == null || !id ? id : `airi-doc-${namespace}-${id}`;
}
