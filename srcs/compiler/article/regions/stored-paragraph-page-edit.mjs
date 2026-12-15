/** An invocation-local paragraph handoff. Persisted page/directory locators
 * carry no such identity and every page resource remains independently read. */
const edits = new WeakMap();
export function captureStoredParagraphPageEdit(state, document, edit) {
  edits.set(state, Object.freeze({ document, edit: Object.freeze(edit) }));
}
export function storedParagraphPageEdit(state, task) {
  const entry = state && edits.get(state),
    edit = entry?.edit;
  if (
    !edit ||
    task?.documentPath !== entry.document ||
    task.hash !== edit.newSourceDigest ||
    task.syntaxBaseDigest !== edit.oldSourceDigest ||
    (edit.oldDocumentArtifact && task.previousDocumentArtifact !== edit.oldDocumentArtifact)
  )
    return null;
  return edit.oldDocumentArtifact
    ? edit
    : Object.freeze({ ...edit, oldDocumentArtifact: task.previousDocumentArtifact });
}
