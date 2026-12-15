/** gopls v0.17.1 definition.go packageDefinition: "incl. unsafe".
 * This is a synthetic compiler package, not a missing dependency exemption.
 * Only the exact queried frozen literal and native error are classified.
 * The original error remains in the raw record as unsupported, never empty. */
import { SNAPSHOT_GO_VERSIONS } from "./go-source-build-identity.mjs";
export const UNSAFE_IMPORT_DEFINITION_ERROR =
  'textDocument/definition: package "unsafe" has no readable files';
export function unsupportedGoBuiltinImport({
  language,
  version,
  method,
  message,
  frozenGoRuntime,
  grammar,
  bytes,
  offset,
}) {
  if (
    language !== "go" ||
    ![
      "v0.17.1",
      ...SNAPSHOT_GO_VERSIONS,
      "v0.17.1+docs.error-method.12",
      "v0.17.1+docs.upstream-file-batch.13",
      "v0.17.1+docs.file-batch.13",
    ].includes(version) ||
    method !== "textDocument/definition" ||
    message !== UNSAFE_IMPORT_DEFINITION_ERROR ||
    !frozenGoRuntime ||
    !Buffer.isBuffer(bytes) ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    return false;
  const literal = grammar?.candidates?.find(
    (c) =>
      ["interpreted_string_literal", "raw_string_literal"].includes(c.kind) &&
      Number.isSafeInteger(c.start) &&
      Number.isSafeInteger(c.end) &&
      c.start <= offset &&
      offset < c.end &&
      c.end <= bytes.length,
  );
  if (!literal) return false;
  const spelling = bytes.subarray(literal.start, literal.end).toString("utf8");
  return spelling === '"unsafe"' || spelling === "`unsafe`";
}
