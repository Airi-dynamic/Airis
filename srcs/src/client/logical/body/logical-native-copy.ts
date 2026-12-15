import { logicalNativeTextPolicy } from "../../../shared/logical/logical-text-policy.mjs";

const complete = new WeakSet<HTMLElement>();
const roots = new Set(["span", "p", "pre", "summary", "h1", "h2", "h3", "h4", "h5", "h6"]);
const inline = new Set([
  "span",
  "a",
  "b",
  "strong",
  "i",
  "em",
  "code",
  "s",
  "del",
  "ins",
  "u",
  "small",
  "sub",
  "sup",
  "mark",
  "abbr",
  "cite",
  "q",
  "kbd",
  "samp",
  "var",
  "time",
  "bdi",
  "bdo",
  "br",
  "wbr",
]);

/** Only the renderer can certify a complete placed recipe. An authored DOM
 * attribute cannot turn an omitted logical range into a native copy unit. */
export function markNativeCopyUnit(node: HTMLElement) {
  if (roots.has(node.localName)) complete.add(node);
}
export function transferNativeCopyUnit(previous: HTMLElement, prepared: HTMLElement) {
  if (complete.has(prepared)) complete.add(previous);
  else complete.delete(previous);
}
function nativeInline(node: HTMLElement) {
  if (!roots.has(node.localName)) return false;
  const cursor = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  let count = 0,
    text = 0;
  for (let current: Node | null = node; current; current = cursor.nextNode()) {
    // This is an optional native handoff budget, not a document/selection cap.
    // Larger or interactive units retain the complete logical text adapter.
    if (++count > 256) return false;
    if (current instanceof Text) {
      text += current.length;
      if (text > 32768) return false;
    } else if (current instanceof HTMLElement) {
      if (
        (current !== node && !inline.has(current.localName)) ||
        current.hasAttribute("data-shard") ||
        current.hasAttribute("data-logical-gap") ||
        logicalNativeTextPolicy(current.localName, (name: string) => current.getAttribute(name)) !== "text"
      )
        return false;
    } else return false;
  }
  return true;
}

/** Native Copy already has the exact selected text in these cases. Whole
 * article ranges and ranges crossing omitted content keep the logical reader. */
export function nativeCopyRange(range: Range, article: HTMLElement): boolean {
  if (!article.contains(range.startContainer) || !article.contains(range.endContainer)) return false;
  if (range.startContainer instanceof Text && range.startContainer === range.endContainer) return true;
  for (
    let node =
      range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
    node && node !== article;
    node = node.parentElement
  )
    if (node instanceof HTMLElement && complete.has(node) && node.contains(range.endContainer))
      return nativeInline(node);
  return false;
}
