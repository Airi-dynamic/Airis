import { captureCompileOptions, deriveCompileOptions } from "../../execution/compile-request.mjs";
import { createDocumentSyntax, readSelectedDocumentSyntax } from "../../document/syntax/document-syntax.mjs";
import { captureLocalImageInputs } from "../../../plugins/markdown/remark-local-images.mjs";

/** Own disk image bytes while the invocation still owns its synchronous entry.
 * Validation and lowering reuse this syntax lease. The existing environment
 * records images.assetBytes as a serializable input, including an empty list. */
export function captureDocumentImageInputs(source, options = {}) {
  const captured = captureCompileOptions(options);
  captured.signal?.throwIfAborted();
  captured.assertCurrentInput?.();
  if (captured.images?.assetBytes) return captured;
  const syntaxInput = captured.syntaxInput ?? createDocumentSyntax(source, captured);
  const images = captureLocalImageInputs(
    readSelectedDocumentSyntax(syntaxInput, source, ["image", "imageReference", "definition", "code"]),
    captured.sourcePath ?? "<input>",
    captured.images,
  );
  return deriveCompileOptions(captured, { syntaxInput, images });
}
