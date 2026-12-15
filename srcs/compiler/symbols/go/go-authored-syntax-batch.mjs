/** Bounded notification batching, never a semantic context shortcut. */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { digest } from "../../storage/content-identity.mjs";
import { validateGoProjectBuildFiles } from "./go-project-build-files.mjs";
export const GO_AUTHORED_SYNTAX_BATCH_LIMIT = 128;
export async function leaseFrozenGoBuildDocuments(
  lsp,
  { directory, documents, proof, snapshot, configuration },
  request,
  expectedViews,
) {
  // Validate all authority/bytes before even querying the process. Without a
  // native compiler file proof the caller must keep the individual guard.
  if (!proof) throw Error("Go authored syntax batching requires native compilation proof");
  validateGoProjectBuildFiles(proof, snapshot, configuration);
  if (
    !path.isAbsolute(directory) ||
    !Array.isArray(documents) ||
    !documents.length ||
    documents.length > GO_AUTHORED_SYNTAX_BATCH_LIMIT
  )
    throw Error("native Go authored syntax batch exceeds explicit bounds");
  const compiled = new Map(proof.files.map((item) => [item.file, item.sha256])),
    seen = new Set();
  for (const document of documents) {
    const hash = compiled.get(document.file),
      absolute = path.resolve(directory, document.file ?? "");
    if (
      !hash ||
      typeof document.text !== "string" ||
      seen.has(document.file) ||
      !absolute.startsWith(directory + path.sep) ||
      document.uri !== pathToFileURL(absolute).href ||
      digest(document.text) !== hash
    )
      throw Error("Go authored syntax batch is not the native frozen compiled file set");
    seen.add(document.file);
  }
  return leaseAuthoredGoDocuments(lsp, documents, request, expectedViews);
}

/** Open a bounded set of authored Go documents behind ONE quiet barrier. The
 * frozen build views are compared before and after the whole set; any added
 * OS, module or ad hoc view rejects the batch before a position query, exactly
 * as the per-document guard would, without paying the quiet window per file. */
export async function leaseAuthoredGoDocuments(lsp, documents, request, expectedViews) {
  if (!Array.isArray(documents) || !documents.length || documents.length > GO_AUTHORED_SYNTAX_BATCH_LIMIT)
    throw Error("Go authored syntax batch exceeds explicit bounds");
  const seen = new Set();
  for (const document of documents) {
    if (typeof document.text !== "string" || typeof document.uri !== "string" || seen.has(document.uri))
      throw Error("Go authored syntax batch has an invalid document");
    seen.add(document.uri);
  }
  const views = () => request("workspace/executeCommand", { command: "gopls.views", arguments: [] });
  const before = await views();
  if (
    !Array.isArray(before) ||
    !before.length ||
    (expectedViews && JSON.stringify(before) !== JSON.stringify(expectedViews))
  )
    throw Error("Go authored syntax batch left its frozen importing views before opening");
  const opened = [];
  const release = () => {
    for (const document of opened.splice(0))
      lsp.notify("textDocument/didClose", { textDocument: { uri: document.uri } });
  };
  try {
    for (const document of documents) {
      lsp.notify("textDocument/didOpen", {
        textDocument: { uri: document.uri, text: document.text, languageId: "go", version: 1 },
      });
      opened.push(document);
    }
    // No position request is admitted before all notifications settle and the
    // real service verifies that no OS, module or build view was added.
    await lsp.waitIdle(120000);
    const after = await views();
    if (JSON.stringify(after) !== JSON.stringify(before))
      throw Error("Go authored syntax batch changed its frozen build views");
    return { views: before, files: documents.map((document) => document.file), release };
  } catch (error) {
    release();
    throw error;
  }
}
