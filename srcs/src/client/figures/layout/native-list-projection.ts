import { createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { mutateSearchViewportStyle } from "../../search/ui/presentation-mutations.mjs";

type Pair = { list: HTMLElement; item: HTMLElement; gap: HTMLElement; next: HTMLElement };
type Group = { pairs: Pair[]; target: HTMLElement };
const trait = "data-logical-list-projection";
const properties = ["display", "margin-left", "margin-right", "margin-top", "margin-bottom"];
const nativeList = (node: Element | null): node is HTMLElement =>
  node instanceof HTMLElement &&
  (node.localName === "ol" || node.localName === "ul") &&
  node.getAttribute("data-native-structure") === "list";
const viewportSelector = '[data-native-structure="list"]:not(:where([data-native-structure="list"] *))';
export type NativeListViewports = Map<string, number>;

/** Local native cameras are reading state too. A synchronous replacement can
 * temporarily shrink overflow and clamp scrollLeft before the next subtree is
 * placed. Retain logical identities and coordinates, never the old DOM. */
export function captureNativeListViewports(root: HTMLElement): NativeListViewports {
  const result: NativeListViewports = new Map();
  for (const node of root.querySelectorAll<HTMLElement>(viewportSelector)) {
    const key = node.dataset.logicalNode;
    if (key) result.set(key, node.scrollLeft);
  }
  return result;
}
export function restoreNativeListViewports(root: HTMLElement, values: NativeListViewports): void {
  for (const node of root.querySelectorAll<HTMLElement>(viewportSelector)) {
    const key = node.dataset.logicalNode,
      left = key && values.get(key);
    if (typeof left === "number" && node.scrollLeft !== left) node.scrollLeft = left;
  }
}
/** A local append only mutates these parents. Retained list cameras elsewhere
 * never shrink, and do not need a document-wide capture and identity lookup. */
export function captureLocalNativeListViewports(parents: readonly HTMLElement[]) {
  const result = new Map<HTMLElement, number>();
  for (const parent of parents) {
    const list = parent.closest<HTMLElement>(viewportSelector);
    if (list && !result.has(list)) result.set(list, list.scrollLeft);
  }
  return result;
}
export function restoreLocalNativeListViewports(values: ReadonlyMap<HTMLElement, number>) {
  for (const [node, left] of values) if (node.isConnected && node.scrollLeft !== left) node.scrollLeft = left;
}
const omittedItem = (node: Element | null): node is HTMLElement =>
  node instanceof HTMLElement &&
  node.localName === "li" &&
  node.hasAttribute("data-native-list-item") &&
  node.hasAttribute("data-logical-list-marker-hidden");
function elements(node: Element): HTMLElement[] | null {
  const result: HTMLElement[] = [];
  for (const child of node.childNodes)
    if (child instanceof HTMLElement) result.push(child);
    else if (child.nodeType === Node.TEXT_NODE) {
      if (child.textContent?.trim()) return null;
    } else if (child.nodeType !== Node.COMMENT_NODE) return null;
  return result;
}
function tail(item: HTMLElement) {
  const children = elements(item);
  if (
    children?.length !== 2 ||
    !children[0].hasAttribute("data-logical-gap") ||
    !(parseFloat(children[0].style.height) > 0) ||
    !nativeList(children[1])
  )
    return null;
  return { gap: children[0], next: children[1] };
}
const plain = (node: HTMLElement) =>
  !node.style.length && !node.hasAttribute("hidden") && !node.hasAttribute("tabindex");
function project(node: HTMLElement, values: Record<string, string>) {
  const names = new Set(node.getAttribute(trait)?.split(" ").filter(Boolean));
  for (const [name, value] of Object.entries(values)) {
    node.style.setProperty(name, value, "important");
    names.add(name);
  }
  node.setAttribute(trait, [...names].join(" "));
}

/** Missing item heads need logical ancestors, not an outside-marker/baseline
 * box at every level. Keep the actual nodes, IDs and inheritance paths while
 * preparing a native box projection for a plain, single-branch prefix. */
export async function prepareNativeListProjection(root: HTMLElement, signal: AbortSignal): Promise<Group[]> {
  const budget = createReaderTaskBudget(signal),
    candidates = new Map<HTMLElement, Pair>();
  for (const list of root.querySelectorAll<HTMLElement>('[data-native-structure="list"]')) {
    const pause = budget();
    if (pause) await pause;
    const parent = list.parentElement;
    if (!nativeList(list) || !plain(list) || !omittedItem(parent)) continue;
    const before = tail(parent),
      children = elements(list),
      item = children?.length === 1 ? children[0] : null;
    if (before?.next !== list || !omittedItem(item) || !plain(item)) continue;
    const after = tail(item);
    if (after) candidates.set(list, { list, item, ...after });
  }
  const groups: Group[] = [],
    visited = new Set<HTMLElement>();
  for (const first of candidates.values()) {
    if (visited.has(first.list)) continue;
    const pairs: Pair[] = [];
    let current = first.list;
    for (;;) {
      const pause = budget();
      if (pause) await pause;
      const pair = candidates.get(current);
      if (!pair) break;
      visited.add(current);
      pairs.push(pair);
      current = pair.next;
    }
    for (const { list, item } of pairs) {
      project(list, { display: "contents" });
      project(item, { display: "contents" });
    }
    groups.push({ pairs, target: current });
  }
  return groups;
}

const pixels = (value: string) => (value.endsWith("px") ? Number(value.slice(0, -2)) : NaN);
const strut = (values: number[]) => Math.max(0, ...values) + Math.min(0, ...values);
function box(node: HTMLElement) {
  const style = getComputedStyle(node),
    margins = [style.marginTop, style.marginBottom, style.marginLeft, style.marginRight].map(pixels),
    padding = [style.paddingLeft, style.paddingRight].map(pixels);
  // Painted or constrained boxes retain their original renderer. These are
  // presentation semantics, independent of document depth or byte count.
  const transparent =
    style.backgroundImage === "none" &&
    ["transparent", "rgba(0, 0, 0, 0)"].includes(style.backgroundColor) &&
    style.boxShadow === "none" &&
    style.transform === "none" &&
    style.filter === "none" &&
    style.opacity === "1" &&
    style.position === "static" &&
    style.float === "none" &&
    style.width === "auto" &&
    ["0px", "auto", "min-content"].includes(style.minWidth) &&
    style.maxWidth === "none" &&
    style.height === "auto" &&
    ["0px", "auto"].includes(style.minHeight) &&
    style.maxHeight === "none" &&
    style.overflowX === "visible" &&
    style.overflowY === "visible" &&
    style.writingMode === "horizontal-tb" &&
    style.animationName === "none" &&
    style.textDecorationLine === "none" &&
    [style.borderTopWidth, style.borderBottomWidth, style.borderLeftWidth, style.borderRightWidth].every(
      (value) => pixels(value) === 0,
    ) &&
    pixels(style.paddingTop) === 0 &&
    pixels(style.paddingBottom) === 0;
  return { margins, padding, transparent: transparent && [...margins, ...padding].every(Number.isFinite) };
}

/** Read the real reader sheet and loaded-font environment on a shallow box
 * tree, then apply the omitted ancestors' native spacing in one write batch.
 * Text/numbering still use the existing native list and formatting contexts. */
export async function finishNativeListProjection(groups: Group[], signal: AbortSignal): Promise<void> {
  const budget = createReaderTaskBudget(signal),
    writes: { node: HTMLElement; values: Record<string, string> }[] = [],
    restore: HTMLElement[] = [];
  for (const { pairs, target } of groups) {
    let left = 0,
      right = 0,
      positiveBottom = 0,
      negativeBottom = 0,
      valid = true;
    const gaps: { node: HTMLElement; values: Record<string, string> }[] = [];
    for (const pair of pairs) {
      const pause = budget();
      if (pause) await pause;
      const list = box(pair.list),
        item = box(pair.item);
      valid &&= list.transparent && item.transparent;
      left += list.margins[2] + list.padding[0] + item.margins[2] + item.padding[0];
      right += list.margins[3] + list.padding[1] + item.margins[3] + item.padding[1];
      positiveBottom = Math.max(positiveBottom, list.margins[1], item.margins[1]);
      negativeBottom = Math.min(negativeBottom, list.margins[1], item.margins[1]);
      gaps.push({
        node: pair.gap,
        values: { "margin-top": strut([list.margins[0], item.margins[0]]) + "px" },
      });
    }
    const style = getComputedStyle(target),
      targetLeft = pixels(style.marginLeft),
      targetRight = pixels(style.marginRight),
      targetBottom = pixels(style.marginBottom);
    if (!valid || ![targetLeft, targetRight, targetBottom].every(Number.isFinite)) {
      for (const pair of pairs) restore.push(pair.list, pair.item);
      continue;
    }
    for (const gap of gaps) writes.push(gap);
    writes.push({
      node: target,
      values: {
        "margin-left": targetLeft + left + "px",
        "margin-right": targetRight + right + "px",
        "margin-bottom": strut([positiveBottom, negativeBottom, targetBottom]) + "px",
      },
    });
  }
  signal.throwIfAborted();
  for (const node of restore) {
    node.style.removeProperty("display");
    node.removeAttribute(trait);
  }
  for (const { node, values } of writes) project(node, values);
}

/** Reused source nodes retain their IDs, controls and text endpoints. Restore
 * authored inline declarations when a later window needs the native box. */
export function syncNativeListProjection(live: HTMLElement, prepared: HTMLElement): void {
  const before = live.getAttribute(trait),
    after = prepared.getAttribute(trait);
  if (!before && !after) return;
  const changed = new Set([...(before?.split(" ") ?? []), ...(after?.split(" ") ?? [])]),
    updates: { name: string; value: string; priority: string }[] = [];
  for (const name of properties) {
    if (!changed.has(name)) continue;
    const value = prepared.style.getPropertyValue(name),
      priority = prepared.style.getPropertyPriority(name);
    if (live.style.getPropertyValue(name) !== value || live.style.getPropertyPriority(name) !== priority)
      updates.push({ name, value, priority });
  }
  if (!updates.length && before === after) return;
  mutateSearchViewportStyle(
    live,
    () => {
      for (const { name, value, priority } of updates) {
        if (value) live.style.setProperty(name, value, priority);
        else live.style.removeProperty(name);
      }
      if (before !== after) {
        if (after) live.setAttribute(trait, after);
        else live.removeAttribute(trait);
      }
    },
    true,
  );
}
