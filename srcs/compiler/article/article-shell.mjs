/** The article shell is a structural projection of prepared units. It excludes
 * delivery text and logical source length: a label edit must not invalidate the
 * HTML5 boundary. Identity is inherited along the persistent preparation tree,
 * not recovered by hashing or comparing the complete page. */
export function unitArticleShell(unit, previous) {
  const kind = unit.delivery || unit.searchOnly ? "delivery" : "literal";
  const text = kind === "delivery" ? unit.value.root.tagName : unit.html;
  if (previous?.kind === kind && previous.text === text) return previous;
  return Object.freeze({ kind, text, count: 1 });
}
export function joinArticleShell(left, right, previous) {
  if (previous?.left === left && previous.right === right) return previous;
  return Object.freeze({ left, right, count: left.count + right.count });
}
export function materializeArticleShell(root) {
  const chunks = ['<article class="content">'],
    slots = [];
  let offset = chunks[0].length,
    ordinal = 0;
  const visit = (node) => {
    if (!node) return;
    if (node.left) {
      visit(node.left);
      visit(node.right);
      return;
    }
    const text =
      node.kind === "literal"
        ? node.text
        : "<" + node.text + ' data-compiler-unit="' + ordinal + '"></' + node.text + ">";
    slots.push(Object.freeze({ from: offset, to: offset + text.length }));
    chunks.push(text);
    offset += text.length;
    ordinal++;
  };
  visit(root);
  chunks.push("</article>");
  return Object.freeze({ source: chunks.join(""), slots: Object.freeze(slots) });
}
