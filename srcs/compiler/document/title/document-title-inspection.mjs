import { documentIdentity } from "../../../src/shared/wire/document-identity.mjs";
import { assertDocumentContextCoverage } from "../syntax/document-context-coverage.mjs";
import { requiredDocumentTitle } from "./document-title.mjs";
import { parseMarkdownSyntax } from "../syntax/markdown-parser.mjs";
import { MarkdownSyntaxSession } from "../syntax/markdown-syntax.mjs";

export function inspectDocumentTitle(
  bytes,
  { name, id, sourcePath, ordinary, allowMissingContext, requireSectionContext, syntaxDocument },
  onSyntax,
) {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
  let snapshot, tree;
  if (onSyntax) {
    try {
      snapshot = new MarkdownSyntaxSession(syntaxDocument).parse(source).snapshot;
      tree = snapshot.tree;
    } catch {
      // The optional handoff cannot change the title or its diagnostics.
      snapshot = undefined;
    }
  }
  tree ??= parseMarkdownSyntax(source);
  assertDocumentContextCoverage(source, { tree, sourcePath, allowMissingContext, requireSectionContext });
  const title = ordinary ? documentIdentity(name).title : requiredDocumentTitle(source, id, { tree });
  if (snapshot) onSyntax(snapshot);
  return title;
}
