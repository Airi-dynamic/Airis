import { digest } from "../../storage/content-identity.mjs";
import { restoreAuthorEditBase } from "../../authoring/author-edits.mjs";

const fail = (code, message) => {
  throw Object.assign(Error(message), { code });
};

/** Conservative wire/temporary string charge, separate from new-source parsing.
 * Large deletions must not masquerade as a tiny new document to the scheduler. */
export function savedDocumentEditCharge(request) {
  if (request === undefined) return 0;
  return (
    256 +
    request.edits.reduce((bytes, edit) => bytes + 128 + 8 * (edit.text.length + edit.removedText.length), 0)
  );
}

/** Wire boundary: neither retained worker state nor an encoded "verified" flag
 * proves an editor's base. Rebuild it from the captured input and reversible edits. */
export function verifySavedDocumentEdit(source, request, acceptedGeneration = request?.baseGeneration) {
  if (
    !request ||
    typeof request.baseGeneration !== "string" ||
    !/^[a-f0-9]{64}$/u.test(request.baseGeneration) ||
    !Array.isArray(request.edits)
  )
    fail("DOC_EDIT_INVALID", "invalid saved document edit request");
  if (request.baseGeneration !== acceptedGeneration)
    fail("DOC_EDIT_STALE", "document edit does not reference the accepted source generation");
  let applied;
  try {
    applied = restoreAuthorEditBase(source, request.edits);
  } catch (cause) {
    throw Object.assign(Error("invalid saved document edit", { cause }), { code: "DOC_EDIT_INVALID" });
  }
  if (digest(applied.before) !== request.baseGeneration)
    fail("DOC_EDIT_BASE_MISMATCH", "document edit does not reproduce its accepted source generation");
  return Object.freeze({
    baseGeneration: request.baseGeneration,
    edits: Object.freeze(
      applied.edits.map((edit, index) =>
        Object.freeze({
          ...edit,
          removedText: request.edits[index].removedText,
        }),
      ),
    ),
  });
}

/** Admission precedes all source collection, document/publication cache shortcuts
 * and output commits. Ordinary watch requests do not read extra source bytes. */
export async function captureDocumentEdits(requests, { documents, previous, snapshot }) {
  const result = new Map();
  if (requests === undefined) return result;
  if (!Array.isArray(requests)) fail("DOC_EDIT_INVALID", "documentEdits must be an array");
  for (const request of requests) {
    const { collection, document } = request ?? {};
    const input =
      typeof collection === "string" && typeof document === "string"
        ? documents.get(collection)?.find((item) => item.id === document)
        : undefined;
    if (!input) fail("DOC_EDIT_SCOPE", "document edit is outside the captured document selection");
    if (result.has(input.sourcePath)) fail("DOC_EDIT_DUPLICATE", "duplicate document edit request");
    const accepted = previous?.collections?.[collection]?.docs?.[document]?.sourceHash;
    if (!accepted)
      fail(
        "DOC_EDIT_BASE_MISSING",
        "document edit has no committed source baseline; build the saved file first",
      );
    try {
      const text = await snapshot.text(input.sourcePath);
      if (digest(text) !== input.input.hash)
        fail("DOC_EDIT_SNAPSHOT", "document edit input changed after capture");
      result.set(input.sourcePath, verifySavedDocumentEdit(text, request, accepted));
    } catch (error) {
      error.file = input.sourcePath;
      error.diagnostic = { ...error.diagnostic, stage: "capture", collection, document };
      throw error;
    }
  }
  return result;
}
