/** Source type errors are IDE data, not proof that a frozen workspace is unusable.
 * Opt-in only for the independently locked basedpyright executable. Parsing,
 * import resolution, unknown diagnostics and transport/server health stay fatal.
 * Rules below come from that executable's DiagnosticRule enum, not message text.
 */
import { digest, canonical } from "../../storage/content-identity.mjs";
import { lspReaderSource } from "../lsp/reader/symbols-lsp-reader.mjs";
export const PYTHON_SOURCE_DIAGNOSTIC_POLICY = "retain-source-diagnostics/1";
const sha256 = "f200762078eb9880faf421a5b30f9ef3055b1d85c6f10780d75db4da8d8499f1";
const sourceRules = new Set([
  "reportGeneralTypeIssues",
  "reportPropertyTypeMismatch",
  "reportFunctionMemberAccess",
  "reportInvalidTypeForm",
  "reportAbstractUsage",
  "reportArgumentType",
  "reportAssertTypeFailure",
  "reportAssignmentType",
  "reportAttributeAccessIssue",
  "reportCallIssue",
  "reportInconsistentOverload",
  "reportIndexIssue",
  "reportInvalidTypeArguments",
  "reportNoOverloadImplementation",
  "reportOperatorIssue",
  "reportOptionalSubscript",
  "reportOptionalMemberAccess",
  "reportOptionalCall",
  "reportOptionalIterable",
  "reportOptionalContextManager",
  "reportOptionalOperand",
  "reportRedeclaration",
  "reportReturnType",
  "reportTypedDictNotRequiredAccess",
  "reportConstantRedefinition",
  "reportIncompatibleMethodOverride",
  "reportIncompatibleVariableOverride",
  "reportInconsistentConstructor",
  "reportOverlappingOverload",
  "reportPossiblyUnboundVariable",
  "reportUninitializedInstanceVariable",
  "reportInvalidTypeVarUse",
  "reportUndefinedVariable",
  "reportUnboundVariable",
  "reportUnhashable",
  "reportInvalidStubStatement",
  "reportInvalidCast",
  "reportUnsafeMultipleInheritance",
  "reportIncompatibleUnannotatedOverride",
  "reportInvalidAbstractMethod",
]);
export function validatePythonDiagnosticPolicy(configuration) {
  if (configuration.diagnosticPolicy === undefined) return false;
  const server = configuration.server;
  if (
    configuration.diagnosticPolicy !== PYTHON_SOURCE_DIAGNOSTIC_POLICY ||
    configuration.backend !== "basedpyright" ||
    configuration.language !== "python" ||
    server?.version !== "1.31.0" ||
    !server.command?.endsWith("/node_modules/basedpyright/langserver.index.js") ||
    server.sha256 !== sha256
  )
    throw Error("source diagnostic retention requires the exact reviewed basedpyright context");
  return true;
}
function withinSource(range, text) {
  if (typeof text !== "string") return false;
  const lines = text.split(/\r\n|\n|\r/u),
    points = [range?.start, range?.end];
  if (
    !points.every(
      (p) =>
        p &&
        Number.isSafeInteger(p.line) &&
        p.line >= 0 &&
        p.line < lines.length &&
        Number.isSafeInteger(p.character) &&
        p.character >= 0 &&
        p.character <= lines[p.line].length,
    )
  )
    return false;
  return (
    points[0].line < points[1].line ||
    (points[0].line === points[1].line && points[0].character <= points[1].character)
  );
}
export function nativeCompilationDiagnostics(configuration, diagnostics, sourceText) {
  return classifySourceDiagnostics(diagnostics, sourceText, validatePythonDiagnosticPolicy(configuration));
}

function classifySourceDiagnostics(diagnostics, sourceText, retain) {
  if (!Array.isArray(diagnostics)) throw Error("malformed compiler diagnostics");
  const errors = diagnostics.filter((item) => item?.severity === 1);
  const retained = errors.filter(
    (item) =>
      retain &&
      item.source === "basedpyright" &&
      sourceRules.has(item.code) &&
      typeof item.message === "string" &&
      item.message.length &&
      withinSource(item.range, sourceText),
  );
  const fatal = errors.filter((item) => !retained.includes(item));
  return {
    compilation: {
      status: errors.length ? "partial" : "parsed",
      diagnostics,
      ...(retained.length
        ? {
            diagnosticPolicy: PYTHON_SOURCE_DIAGNOSTIC_POLICY,
            retainedSourceDiagnosticRules: [...new Set(retained.map((item) => item.code))].sort(),
          }
        : {}),
    },
    fatal,
  };
}
/** A self-contained source witness survives validation's graph-free projection.
 * Only authored files actually checked by the collector may supply witnesses.
 * SDK diagnostics, other servers and unclassified errors cannot opt themselves in.
 */
export function retainedPythonSourceWitnesses(output) {
  if (output.backend !== "python-lsp/1.31.0/2") return [];
  const witnesses = [];
  for (const [file, compilation] of Object.entries(output.compilation ?? {})) {
    if (compilation.diagnosticPolicy !== PYTHON_SOURCE_DIAGNOSTIC_POLICY) continue;
    if (!output.compiled?.includes(file) || file.startsWith("@dependencies/")) continue;
    const source =
      output.files?.[file] ?? output.sourceDiagnosticWitnesses?.find((item) => item.file === file);
    const text = source?.text,
      hash = source?.hash;
    if (typeof text !== "string" || digest(text) !== hash) continue;
    // The collector already authenticated the exact server. Replay only the
    // classification over the saved source, independently of its host path.
    const assessed = classifySourceDiagnostics(compilation.diagnostics, text, true);
    if (assessed.fatal.length || canonical(assessed.compilation) !== canonical(compilation)) continue;
    witnesses.push({ file, text, hash, compilation });
  }
  return witnesses;
}
export function retainedPythonRawDiagnostic(witnesses, uri, item) {
  let decoded;
  try {
    decoded = decodeURI(uri);
  } catch {
    return false;
  }
  return witnesses.some(
    (w) =>
      decoded.endsWith("/" + w.file) &&
      w.compilation.diagnostics.some((d) => canonical(d) === canonical(item)),
  );
}
export function retainedPythonDisplayDiagnostic(witnesses, file, item) {
  const witness = witnesses.find((w) => w.file === file);
  if (!witness) return false;
  const source = lspReaderSource(file, witness.text, witness.hash);
  return witness.compilation.diagnostics.some((d) => {
    if (d.severity !== 1) return false;
    const range = source.range(d.range);
    return (
      item.file === file &&
      item.start === range.start &&
      item.end === range.end &&
      item.severity === "error" &&
      item.code === d.code &&
      item.source === d.source &&
      item.message === d.message
    );
  });
}
