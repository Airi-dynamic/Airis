import { mutateSearchViewportStyle } from "../search/ui/presentation-mutations.mjs";
import { restoreHeadingContainment } from "../reading/layout/heading-containment";

type Declaration = { value: string; priority: string };
export type VirtualFlowMetrics = { inset: number; nativeAuto: boolean; className: string; inline: string };
const properties = ["content-visibility", "block-size"] as const;
const selector = ".section-head,.source-context,.custom-block,.ctx-phase";
type Reservation = { styles: Declaration[]; nativeAuto: boolean; owned: Declaration[] };
const originals = /* @__PURE__ */ new WeakMap<HTMLElement, Reservation>();
let active = false;
/** An absent reservation cannot change source geometry. Consumers can avoid
 * capturing/restoring the reading point when a whole batch has no writes. */
export const unchangedVirtualFlow = () => {};

function restore(element: HTMLElement, saved: Declaration[], owned?: Declaration[]): void {
  const updates = properties.flatMap((name, index) => {
    const old = saved[index],
      value = element.style.getPropertyValue(name),
      priority = element.style.getPropertyPriority(name);
    if (owned && (value !== owned[index].value || priority !== owned[index].priority)) return [];
    return value === old.value && priority === old.priority ? [] : [{ name, old }];
  });
  if (updates.length)
    mutateSearchViewportStyle(element, () => {
      for (const { name, old } of updates)
        old.value
          ? element.style.setProperty(name, old.value, old.priority)
          : element.style.removeProperty(name);
    });
}
const declarations = (element: HTMLElement) =>
  properties.map((name) => ({
    value: element.style.getPropertyValue(name),
    priority: element.style.getPropertyPriority(name),
  }));
function reserve(element: HTMLElement, size: number, saved: Reservation): void {
  originals.set(element, saved);
  active = true;
  const next = Math.max(0, size) + "px",
    sizeChanged = element.style.blockSize !== next || !!element.style.getPropertyPriority("block-size"),
    visibilityChanged =
      element.style.contentVisibility !== "auto" || !!element.style.getPropertyPriority("content-visibility");
  if (sizeChanged || visibilityChanged)
    mutateSearchViewportStyle(element, () => {
      if (sizeChanged) element.style.setProperty("block-size", next);
      if (visibilityChanged) element.style.setProperty("content-visibility", "auto");
    });
  saved.owned = declarations(element);
}

/** A committed offscreen slot owns its block size. Active reading regions have
 * no slot constraint: source text always receives native layout. Chrome adds
 * auto size memory to content-visibility:auto, so intrinsic fallbacks alone
 * cannot install a new profile's geometry on an already rendered element. */
export function prepareVirtualFlow(
  element: HTMLElement,
  height: number,
  exact = true,
  visible = true,
  metrics?: VirtualFlowMetrics | null,
): () => void {
  const previous = originals.get(element);
  const release = () => {
    if (previous) {
      restore(element, previous.styles, previous.owned);
      originals.delete(element);
    }
  };
  if (visible) return previous ? release : unchangedVirtualFlow;
  if (
    previous &&
    properties.some(
      (name, index) =>
        element.style.getPropertyValue(name) !== previous.owned[index].value ||
        element.style.getPropertyPriority(name) !== previous.owned[index].priority,
    )
  )
    return release;
  if (!element.matches(selector) || !(height > 0) || (!exact && !previous)) return unchangedVirtualFlow;
  if (metrics === null) return previous ? release : unchangedVirtualFlow;
  if (!previous && (element.style.blockSize || element.style.height)) return unchangedVirtualFlow;
  const proof =
    exact &&
    metrics &&
    metrics.className === element.className &&
    metrics.inline ===
      ["display", "overflow", "overflow-x", "overflow-y", "box-sizing"]
        .map((name) => element.style.getPropertyValue(name))
        .join("|");
  if (proof) {
    if (!previous && element.style.getPropertyValue("content-visibility")) return unchangedVirtualFlow;
    if (
      previous &&
      element.style.blockSize === Math.max(0, height - metrics.inset) + "px" &&
      element.style.contentVisibility === "auto"
    )
      return unchangedVirtualFlow;
    const saved = previous ?? { styles: declarations(element), nativeAuto: metrics.nativeAuto, owned: [] };
    return () => reserve(element, height - metrics.inset, saved);
  }
  const css = getComputedStyle(element);
  // Our own auto declaration is not evidence of an authored paint boundary.
  const clipped = ["hidden", "clip"].includes(css.overflowX) && ["hidden", "clip"].includes(css.overflowY);
  const nativeAuto = previous?.nativeAuto ?? css.contentVisibility === "auto",
    contained = nativeAuto || clipped;
  if (
    !["block", "grid", "inline-grid", "flex", "inline-flex", "flow-root"].includes(css.display) ||
    !contained
  )
    return previous ? release : unchangedVirtualFlow;
  if (!exact && previous && nativeAuto && !clipped) return release;
  if (
    !previous &&
    (element.style.getPropertyValue("content-visibility") ||
      !["visible", "auto"].includes(css.contentVisibility))
  )
    return unchangedVirtualFlow;
  const inset = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
    (sum, key) => sum + (parseFloat(css[key as keyof CSSStyleDeclaration] as string) || 0),
    0,
  );
  const size = css.boxSizing === "border-box" ? height : Math.max(0, height - inset);
  // Match the proven-slot path: an unchanged reservation needs no anchor
  // capture. The earlier ownership check already validated its declarations.
  if (previous && element.style.blockSize === size + "px" && element.style.contentVisibility === "auto")
    return unchangedVirtualFlow;
  const saved = previous ?? { styles: declarations(element), nativeAuto, owned: [] };
  return () => reserve(element, size, saved);
}

/** Pure mirrors exclude the reader's transient offscreen slot constraints. */
export function restoreVirtualFlowStyles(source: HTMLElement, clone: HTMLElement): void {
  const matching = active ? selector : ".section-head";
  const sources = [
    ...(source.matches(matching) ? [source] : []),
    ...source.querySelectorAll<HTMLElement>(matching),
  ];
  const targets = [
    ...(clone.matches(matching) ? [clone] : []),
    ...clone.querySelectorAll<HTMLElement>(matching),
  ];
  for (let i = 0; i < sources.length; i++) {
    const saved = originals.get(sources[i]),
      target = targets[i];
    if (target) {
      restoreHeadingContainment(sources[i], target);
      if (saved) restore(target, saved.styles, saved.owned);
    }
  }
}
