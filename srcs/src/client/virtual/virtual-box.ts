/** Preserve the exterior margin strut when replacing a flow-content shard.
 * getBoundingClientRect().height excludes margins collapsed through its edges. */
export type VirtualBox = { height: number; before: number; after: number };
const number = (s: string) => parseFloat(s) || 0;
const measured = new WeakMap<HTMLElement, VirtualBox>();
const components = new WeakMap<HTMLElement, number[]>();
export function seedVirtualComponents(
  element: HTMLElement,
  heights?: number[],
  beforeLayoutChange?: () => void,
): void {
  prepareVirtualComponents(element, heights, beforeLayoutChange)();
}
/** Prepare all box-model reads before a multi-block geometry commit writes. */
export function prepareVirtualComponents(
  element: HTMLElement,
  heights?: number[],
  beforeLayoutChange?: () => void,
): () => void {
  if (heights) components.set(element, heights);
  const saved = heights ?? components.get(element);
  if (!saved) return () => {};
  const nodes = element.querySelectorAll<HTMLElement>(".custom-block,.source-context");
  const records = [...nodes].flatMap((node, index) => {
    const height = saved[index];
    if (!(height > 0)) return [];
    const style = getComputedStyle(node),
      inset = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
        (sum, key) => sum + (parseFloat(style[key as keyof CSSStyleDeclaration] as string) || 0),
        0,
      );
    return [{ node, size: "auto " + Math.max(0, height - inset) + "px" }];
  });
  return () => {
    for (const { node, size } of records) {
      if (
        node.style.containIntrinsicSize === size &&
        !node.style.getPropertyPriority("contain-intrinsic-size")
      )
        continue;
      beforeLayoutChange?.();
      node.style.containIntrinsicSize = size;
    }
  };
}
/** A skipped subtree's fallback height is not a new measurement. */
export function virtualBoxIsMeasurable(element: HTMLElement): boolean {
  if (element.checkVisibility && !element.checkVisibility({ contentVisibilityAuto: true })) return false;
  for (const block of [
    ...(element.matches(".custom-block,.source-context") ? [element] : []),
    ...element.querySelectorAll<HTMLElement>(".custom-block,.source-context"),
  ]) {
    const probe = block.firstElementChild as HTMLElement | null;
    if (probe?.checkVisibility && !probe.checkVisibility({ contentVisibilityAuto: true })) return false;
  }
  return true;
}
export function stableVirtualBox(element: HTMLElement): VirtualBox {
  const previous = measured.get(element);
  return previous && !virtualBoxIsMeasurable(element) ? previous : measureVirtualBox(element);
}
export function virtualEdgeMargin(element: HTMLElement, start: boolean): number {
  let style = getComputedStyle(element),
    positive = 0,
    negative = 0;
  for (;;) {
    const margin = number(start ? style.marginTop : style.marginBottom);
    positive = Math.max(positive, margin);
    negative = Math.min(negative, margin);
    if (
      !["block", "list-item"].includes(style.display) ||
      style.float !== "none" ||
      style.position === "absolute" ||
      style.position === "fixed" ||
      style.overflow !== "visible" ||
      /layout|paint|strict|content/.test(style.contain)
    )
      return positive + negative;
    if (
      number(start ? style.borderTopWidth : style.borderBottomWidth) ||
      number(start ? style.paddingTop : style.paddingBottom)
    )
      return positive + negative;
    if (!start && ((style.height !== "auto" && element.style.height) || number(style.minHeight)))
      return positive + negative;
    let edge: HTMLElement | undefined, edgeStyle: CSSStyleDeclaration | undefined;
    for (
      let node = start ? element.firstChild : element.lastChild;
      node;
      node = start ? node.nextSibling : node.previousSibling
    ) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.textContent?.trim()) break;
        continue;
      }
      // Adopted DOM can retain another window's prototype. Geometry must not
      // silently omit its margins because instanceof uses the caller's realm.
      if (
        node.nodeType !== Node.ELEMENT_NODE ||
        (node as Element).namespaceURI !== "http://www.w3.org/1999/xhtml"
      )
        continue;
      const child = node as HTMLElement;
      const childStyle = getComputedStyle(child);
      if (
        childStyle.display === "none" ||
        childStyle.position === "absolute" ||
        childStyle.position === "fixed" ||
        childStyle.float !== "none"
      )
        continue;
      // A grid/flex/flow-root child's outer margin can collapse through its
      // block parent even though its own children cannot collapse through it.
      // The next iteration stops at that boundary after recording the
      // child's margin. Inline formatting boxes must still stop the strut.
      if (!["block", "list-item", "flow-root", "grid", "flex", "table"].includes(childStyle.display)) break;
      edge = child;
      edgeStyle = childStyle;
      break;
    }
    if (!edge) return positive + negative;
    element = edge;
    style = edgeStyle!;
  }
}
export function measureVirtualBox(element: HTMLElement): VirtualBox {
  const box = {
    height: element.getBoundingClientRect().height,
    before: virtualEdgeMargin(element, true),
    after: virtualEdgeMargin(element, false),
  };
  measured.set(element, box);
  return box;
}
export function applyVirtualBox(element: HTMLElement, box: VirtualBox): void {
  measured.set(element, box);
  element.style.minHeight = box.height + "px";
  element.style.marginTop = box.before + "px";
  element.style.marginBottom = box.after + "px";
  element.dataset.virtualBox = "";
}
/** Replace a pending reservation when the same fragment's layout changes. */
export function commitVirtualBox(
  element: HTMLElement,
  box: VirtualBox,
  beforeLayoutChange?: () => void,
): void {
  if (!element.childNodes.length) {
    beforeLayoutChange?.();
    applyVirtualBox(element, box);
    return;
  }
  if (element.hasAttribute("data-virtual-box-pending")) {
    beforeLayoutChange?.();
    measured.set(element, box);
    element.style.height = box.height + "px";
    element.style.marginTop = box.before + "px";
    element.style.marginBottom = box.after + "px";
    return;
  }
  // A completed source island owns its measured geometry. A late mirror must
  // not replace that eviction snapshot with an older font/fold/layout height.
  // Skipped content-visibility islands still accept an exact prepared seed;
  // checking their visibility never forces their descendants into layout.
  if (virtualBoxIsMeasurable(element)) measureVirtualBox(element);
  else measured.set(element, box);
}
export function releaseVirtualBox(element: HTMLElement): void {
  if (element.hasAttribute("data-virtual-box")) {
    element.style.removeProperty("margin-top");
    element.style.removeProperty("margin-bottom");
    delete element.dataset.virtualBox;
  }
}

/** Retain an already measured flow box while its mounted DSL finishes layout.
 * This does not invent a new estimate or materialize another shard. Exterior
 * margins remain the same collapsed strut until the real content is ready. */
export function holdVirtualBox(element: HTMLElement): () => void {
  const box = measured.get(element);
  if (!box) return () => {};
  const previous = {
    height: element.style.height,
    minHeight: element.style.minHeight,
    marginTop: element.style.marginTop,
    marginBottom: element.style.marginBottom,
  };
  element.style.height = box.height + "px";
  element.style.minHeight = "0";
  element.style.marginTop = box.before + "px";
  element.style.marginBottom = box.after + "px";
  element.dataset.virtualBoxPending = "";
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    Object.assign(element.style, previous);
    delete element.dataset.virtualBoxPending;
  };
}

/** Atomic shards keep their measured outer height while the newly inserted
 * block is still outside native content-visibility's rendering window. */
export function seedVirtualChild(element: HTMLElement): void {
  seedVirtualComponents(element);
  const box = measured.get(element),
    child = element.firstElementChild as HTMLElement | null;
  if (!box || element.children.length !== 1 || !child?.matches(".custom-block,.source-context")) return;
  const style = getComputedStyle(child),
    inset = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
      (sum, key) => sum + (parseFloat(style[key as keyof CSSStyleDeclaration] as string) || 0),
      0,
    );
  child.style.containIntrinsicSize = "auto " + Math.max(0, box.height - inset) + "px";
}

const headingStyles = new WeakMap<HTMLElement, { value: string; priority: string }>();
export function virtualHeadingInset(element: HTMLElement): number {
  const style = getComputedStyle(element);
  return style.boxSizing === "border-box"
    ? 0
    : ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
        (sum, key) => sum + (parseFloat(style[key as keyof CSSStyleDeclaration] as string) || 0),
        0,
      );
}
export function reserveVirtualHeading(
  element: HTMLElement,
  height: number,
  inset?: number,
  beforeLayoutChange?: () => void,
): void {
  prepareVirtualHeading(element, height, inset, beforeLayoutChange)();
}
export function prepareVirtualHeading(
  element: HTMLElement,
  height: number,
  inset = virtualHeadingInset(element),
  beforeLayoutChange?: () => void,
): () => void {
  if (!headingStyles.has(element))
    headingStyles.set(element, {
      value: element.style.getPropertyValue("min-height"),
      priority: element.style.getPropertyPriority("min-height"),
    });
  return () => {
    const size = Math.max(0, height - inset) + "px";
    if (element.style.minHeight === size && !element.style.getPropertyPriority("min-height")) return;
    beforeLayoutChange?.();
    element.style.minHeight = size;
  };
}
export function releaseVirtualHeading(element: HTMLElement): void {
  const original = headingStyles.get(element);
  if (!original) return;
  if (original.value) element.style.setProperty("min-height", original.value, original.priority);
  else element.style.removeProperty("min-height");
  headingStyles.delete(element);
}
