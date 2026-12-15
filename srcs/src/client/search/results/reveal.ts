import { revealAncestors } from "../../reading/windows/section-folds";

/** A presentation surface may reveal and map a canonical authored-text range.
 * The canonical corpus remains in place; visible copies never become occurrences. */
const revealed = new Set<Element>();
export function clearSearchReveals() {
  for (const element of revealed) element.removeAttribute("data-search-revealed");
  revealed.clear();
  dispatchEvent(new Event("airi:search-clear"));
}
export function revealSearchRange(range: Range): Range {
  const detail: { range: Range; visibleRange: Range; error?: Error } = { range, visibleRange: range };
  const target = range.startContainer.parentElement;
  if (!target) return range;
  revealAncestors(target);
  const role = target.closest("[data-symbol-role]");
  if (role && !role.hasAttribute("data-search-revealed")) {
    role.setAttribute("data-search-revealed", "");
    revealed.add(role);
  }
  target.dispatchEvent(new CustomEvent("airi:search-reveal", { bubbles: true, detail }));
  if (detail.error) throw detail.error;
  return detail.visibleRange;
}

/** Map exact text-node coordinates, rejecting stale or structurally different copies. */
export function mapSearchRange(range: Range, source: Element, copy: Element): Range | null {
  const texts = (root: Element) => {
    const nodes: Text[] = [],
      walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
    return nodes;
  };
  const before = texts(source),
    after = texts(copy);
  if (before.length !== after.length || before.some((node, i) => node.data !== after[i].data)) return null;
  const start = before.indexOf(range.startContainer as Text),
    end = before.indexOf(range.endContainer as Text);
  if (start < 0 || end < 0) return null;
  const visible = document.createRange();
  visible.setStart(after[start], range.startOffset);
  visible.setEnd(after[end], range.endOffset);
  return visible;
}
