/** Exact, version-specific unsupported-position responses, not a general error suppression list.
 * Source: golang.org/x/tools/gopls@v0.17.1/internal/golang/{implementation,references,identifier,definition}.go.
 * Timeouts, missing packages, compiler errors and backend internal errors remain fatal.
 */
import { SNAPSHOT_GO_VERSIONS } from "../go/go-source-build-identity.mjs";
const reviewedGoVersion = (version) =>
  [
    "v0.17.1",
    ...SNAPSHOT_GO_VERSIONS,
    "v0.17.1+docs.error-method.1",
    "v0.17.1+docs.error-method.2",
    "v0.17.1+docs.error-method.3",
    "v0.17.1+docs.error-method.4",
    "v0.17.1+docs.error-method.5",
    "v0.17.1+docs.error-method.6",
    "v0.17.1+docs.error-method.7",
    "v0.17.1+docs.error-method.8",
    "v0.17.1+docs.error-method.9",
    "v0.17.1+docs.error-method.10",
    "v0.17.1+docs.error-method.12",
    "v0.17.1+docs.upstream-file-batch.13",
    "v0.17.1+docs.file-batch.13",
  ].includes(version);
export function unsupportedLspPosition(language, version, method, message, context = {}) {
  if (language !== "go" || !reviewedGoVersion(version)) return false;
  // At its fake source declaration, builtin.append is treated as a body-less
  // Go function and definition.go tries a non-Go (assembly) implementation.
  // Compiler intrinsics have none. Do not apply this to ordinary Go functions:
  // a missing assembly source or package there is still a real failure.
  if (method === "textDocument/definition" && context.builtinDocumentation === true)
    return /^textDocument\/definition: can't find non-Go definition of (?:append|copy|delete|complex|real|imag|len|cap|make|new|close|panic|recover|print|println|clear|min|max)$/u.test(
      message,
    );
  if (method === "textDocument/implementation")
    return /^textDocument\/implementation: (?:no identifier found|\S+ denotes unknown object|\S+ is a function, not a method|\S+ is a (?:var|const|pkgname|builtin|nil), not a type)$/u.test(
      message,
    );
  if (method === "textDocument/references")
    return /^textDocument\/references: references to builtin "[^"]+" are not supported$/u.test(message);
  return false;
}
export function emptyLspPosition(language, version, method, message) {
  // type_definition.go returns this when the compiler type has no named
  // declaration (for example an untyped constant), not when analysis failed.
  return (
    language === "go" &&
    reviewedGoVersion(version) &&
    method === "textDocument/typeDefinition" &&
    /^textDocument\/typeDefinition: no type definition for \S+$/u.test(message)
  );
}
