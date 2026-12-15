// Monaco portals widgets outside their editor. Give document interactions a
// stable link back to the editor's container, including through a menu's shadow root.
export function bindEditorOverlayOwner(editor, node) {
  const container = editor.getContainerDomNode();
  const owner = editor.getId();
  container.dataset.codeOverlayEditor = owner;
  node.dataset.codeOverlayOwner = owner;
  return () => {
    if (node.dataset.codeOverlayOwner !== owner) return;
    delete node.dataset.codeOverlayOwner;
    container.dispatchEvent(new CustomEvent("airi:code-overlay-closed", { bubbles: true }));
  };
}
