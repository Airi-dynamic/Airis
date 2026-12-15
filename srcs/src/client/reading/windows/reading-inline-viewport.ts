import { readerContentViewport } from "../layout/reader-geometry";
import { resolveReadingPoint, type LogicalReadingPoint } from "./reading-point";
import {
  placeLogicalReadingNode,
  releaseLogicalReadingNode,
  retainLogicalReadingPresentation,
} from "../../search/ui/presentation-mutations.mjs";

type Viewport = {
  tail?: HTMLElement;
  releaseTail?: () => void;
  owners: Map<symbol, number>;
  anchor?: string;
  point?: LogicalReadingPoint;
};
const viewports = new WeakMap<HTMLElement, Viewport>(),
  tails = new WeakSet<Node>(),
  reading = Symbol("reading-inline-tail");

export function rememberReadingInlineViewport(viewport: HTMLElement): void {
  if (!viewports.has(viewport)) viewports.set(viewport, { owners: new Map() });
}

/** Only live native viewports carry pan state; no document-wide scroll table. */
export const captureReadingInlineScroll = (viewport: HTMLElement): number | null =>
  viewports.has(viewport) ? viewport.scrollLeft : null;
export function restoreReadingInlineScroll(viewport: HTMLElement, position: number | null): void {
  if (position !== null && viewport.scrollLeft !== position) viewport.scrollLeft = position;
}
export const isReadingInlineTail = (node: Node): boolean => tails.has(node);

/** Search and reading navigation lease the same zero-height native end space.
 * An overflowing nested block cannot be extended with viewport padding. */
export function reserveReadingInlineTail(viewport: HTMLElement, width: number, owner: symbol): HTMLElement {
  rememberReadingInlineViewport(viewport);
  const state = viewports.get(viewport)!;
  let tail = state.tail;
  if (!tail || tail.parentElement !== viewport) {
    tail = document.createElement("li");
    tail.dataset.searchIgnore = "";
    tail.setAttribute("aria-hidden", "true");
    tail.setAttribute("role", "presentation");
    tail.inert = true;
    tail.style.cssText =
      "display:block;list-style:none;width:0;height:0;min-height:0;margin:0;padding:0;border:0;visibility:hidden;pointer-events:none";
    state.tail = tail;
    tails.add(tail);
    placeLogicalReadingNode(viewport, tail, null);
    state.releaseTail?.();
    state.releaseTail = retainLogicalReadingPresentation(tail);
  }
  state.owners.set(owner, Math.max(state.owners.get(owner) ?? 0, width));
  let extent = 0;
  for (const width of state.owners.values()) extent = Math.max(extent, width);
  tail.style.width = extent + "px";
  return tail;
}

export function releaseReadingInlineTail(viewport: HTMLElement, owner: symbol, keepSpace = false): void {
  const state = viewports.get(viewport);
  if (!state) return;
  if (keepSpace)
    state.owners.set(reading, Math.max(state.owners.get(reading) ?? 0, state.owners.get(owner) ?? 0));
  state.owners.delete(owner);
  if (!state.owners.size && state.tail) {
    state.releaseTail?.();
    state.releaseTail = undefined;
    releaseLogicalReadingNode(state.tail);
    state.tail = undefined;
  } else if (state.tail) {
    let extent = 0;
    for (const width of state.owners.values()) extent = Math.max(extent, width);
    state.tail.style.width = extent + "px";
  }
}

/** Reveal the addressed text inside the native list's horizontal viewport.
 * Its logical ancestors remain intact; vertical reading stays in the article. */
export function revealReadingInlineTarget(target: Element, point?: LogicalReadingPoint, reset = false): void {
  const article = target.closest(".content");
  if (!article) return;
  const owner = point && document.getElementById(point.owner),
    start = owner && article.contains(owner) ? owner : target;
  let viewport: HTMLElement | null = null;
  for (let node: Element | null = start; node && node !== article; node = node.parentElement)
    if (
      node instanceof HTMLElement &&
      (node.localName === "ol" || node.localName === "ul") &&
      node.getAttribute("data-native-structure") === "list"
    )
      viewport = node;
  if (!viewport) return;
  const style = getComputedStyle(viewport);
  if (!/^(auto|scroll)$/u.test(style.overflowX)) return;
  rememberReadingInlineViewport(viewport);
  const camera = readerContentViewport(),
    bounds = viewport.getBoundingClientRect(),
    left = Math.max(camera.left, bounds.left + viewport.clientLeft),
    right = Math.min(camera.right, bounds.left + viewport.clientLeft + viewport.clientWidth),
    width = right - left;
  if (width <= 0) return;
  const state = viewports.get(viewport)!,
    anchor = target.getAttribute("data-logical-node") ?? target.id;
  if (
    reset ||
    state.anchor !== anchor ||
    state.point?.owner !== point?.owner ||
    state.point?.offset !== point?.offset ||
    state.point?.affinity !== point?.affinity
  )
    releaseReadingInlineTail(viewport, reading);
  state.anchor = anchor;
  state.point = point && { ...point };
  const resolved = point && resolveReadingPoint(point),
    range = resolved && document.createRange();
  if (range && resolved) {
    const start = Math.min(resolved.offset, Math.max(0, resolved.node.length - 1));
    range.setStart(resolved.node, start);
    range.setEnd(resolved.node, Math.min(resolved.node.length, start + 1));
  }
  const offset = () => {
    const whole = target.getBoundingClientRect(),
      character = range?.getBoundingClientRect(),
      rect = character && character.height > 0 ? character : whole;
    if (character && rect === character) return (rect.left + rect.right - left - right) / 2;
    if (rect.width > width) return rect.left - left;
    return rect.left < left || rect.right > right ? (rect.left + rect.right - left - right) / 2 : 0;
  };
  viewport.scrollBy({ left: offset(), top: 0, behavior: "instant" });
  const remaining = offset(),
    towardsEnd = style.direction === "rtl" ? remaining < 0 : remaining > 0;
  if (towardsEnd) {
    reserveReadingInlineTail(
      viewport,
      viewport.scrollWidth - (parseFloat(style.paddingInlineStart) || 0) + Math.abs(remaining),
      reading,
    );
    viewport.scrollBy({ left: remaining, top: 0, behavior: "instant" });
  }
}
