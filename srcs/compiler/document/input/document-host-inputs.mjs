/** Repository-only defaults and frozen-symbol proof access, not another compiler. */
import "../../article/catalog/unit-directory-host.mjs";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureDocumentExampleInputs } from "../domain/example-bindings.mjs";
import { loadSourceSafety } from "../../source/verification/source-safety.mjs";
import { readDocumentInput } from "./document-input.mjs";
import { verifiedOriginalExcerpts } from "../../authoring/comments/comment-source-proof.mjs";
// Only the root is needed. Importing the project loader would make public
// presentation config part of every document model's dependency closure.
const projectRootPath = (() => {
  for (let dir = path.dirname(fileURLToPath(import.meta.url)); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "project.yaml"))) return dir;
    if (path.dirname(dir) === dir) throw Error("project.yaml not found above document host inputs");
  }
})();
export { verifiedOriginalExcerpts };
export const captureHostDocumentInputs = (source, options) => {
  loadSourceSafety(projectRootPath)?.assertSafe(source, options.sourcePath ?? "document");
  return captureDocumentExampleInputs(source, options, projectRootPath);
};

/** Only the batch host supplies this proof from its frozen source capture.
 * Standalone and live-editor compiles still run the ordinary safety check. */
export function admittedDocumentHostInputs(checkedDigest) {
  return {
    verifiedOriginalExcerpts,
    captureHostDocumentInputs(source, options) {
      if (readDocumentInput(options.inputEvidence, source).digest !== checkedDigest)
        throw Error("source safety check does not match document input");
      return captureDocumentExampleInputs(source, options, projectRootPath);
    },
  };
}
