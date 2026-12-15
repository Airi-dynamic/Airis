/** Pure author lexical contract; host scheduling and proof transport are separate. */
import { createDocumentSyntax, readDocumentSyntax } from "../../document/syntax/document-syntax.mjs";
import { openAdmittedSyntax } from "../../document/title/admitted-document-syntax.mjs";
import { sourceBoundExcerptLines } from "../../source/bindings/source-implicit.mjs";
import { checkDocumentCode } from "../../document/syntax/document-code-contract.mjs";
/** Shared lexical computation; background callers request diagnostics without
 * granting formal admission or source-integrity authority. */
export function checkAuthoredCode(markdown, { check = checkDocumentCode, syntax, ...options } = {}) {
  const syntaxInput = createDocumentSyntax(markdown, { syntax });
  const boundLines = sourceBoundExcerptLines(readDocumentSyntax(syntaxInput, markdown));
  return {
    ...check(markdown, { ...options, syntaxInput, boundLines }),
    hasSourceExcerpts: boundLines.size > 0,
  };
}

/** Exact worker business invocation, included in the lexical recipe. */
export function auditAuthoredCode(markdown, { onWork, admittedSyntax } = {}) {
  const syntax = admittedSyntax && openAdmittedSyntax(admittedSyntax, admittedSyntax.document, markdown);
  if (syntax) onWork?.({ authoredSyntaxRestored: 1 });
  return checkAuthoredCode(markdown, {
    sourcePath: "<authored-input>",
    enforceComments: false,
    onWork,
    syntax,
  });
}
