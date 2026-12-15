/** Direct compiler API: author admission remains mandatory by default.
 * Production workers consume document-core with independently captured quality. */
import { compileDocument as compileCore } from "./document-core.mjs";
import { checkDocumentCode, previewDocumentCode } from "./syntax/document-code-contract.mjs";
import { assertDocumentContextCoverage } from "./syntax/document-context-coverage.mjs";
import { createDocumentSyntax, readDocumentSyntax } from "./syntax/document-syntax.mjs";
const admittedOptions = (options) => ({
  ...options,
  checkCode: options.commentReview === "preview" ? previewDocumentCode : checkDocumentCode,
});
export async function compileDocument(raw, options = {}) {
  // Incremental editor lowering can operate on a syntax range. Admission
  // covers the current whole source before such a range is consumed.
  const syntaxInput =
    options.syntaxInput ?? (options.reviewAdmission ? undefined : createDocumentSyntax(raw, options));
  const tree =
    options.syntaxInput || !syntaxInput || options.range ? undefined : readDocumentSyntax(syntaxInput, raw);
  assertDocumentContextCoverage(raw, {
    tree,
    sourcePath: options.sourcePath,
    allowMissingContext: options.allowMissingContext === true,
  });
  return compileCore(raw, admittedOptions({ ...options, syntaxInput }), hostInputs);
}

const hostInputs = await import("./input/document-host-inputs.mjs");
