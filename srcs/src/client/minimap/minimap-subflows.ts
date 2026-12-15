/** Independent, already clipped native phase boxes inside a large mirror.
 * Geometry is measured with the complete native tree; display only changes the
 * layout participation of phases outside the camera. Source DOM is untouched. */
import type { VirtualFlowMetrics } from "../virtual/virtual-flow";
export type MinimapSubflow = [
  ordinal: number,
  top: number,
  height: number,
  inset: number,
  slot?: VirtualFlowMetrics,
];
const selector = ".ctx-phase";
type Binding = {
  node: HTMLElement;
  row: MinimapSubflow;
  styles: [string, string][];
  attribute: string | null;
  owned?: string | null;
  parked: boolean;
};
const bindings = new WeakMap<HTMLElement, { rows: MinimapSubflow[]; values: Binding[] }>();
const properties = ["content-visibility", "block-size"];

export function releaseMinimapSubflows(element: HTMLElement): void {
  const saved = bindings.get(element);
  if (!saved) return;
  for (const entry of saved.values) restore(entry);
  bindings.delete(element);
}
function restore(entry: Binding) {
  if (!entry.parked) return;
  if (entry.node.getAttribute("style") === entry.owned) {
    if (entry.attribute === null) entry.node.removeAttribute("style");
    else entry.node.setAttribute("style", entry.attribute);
  } else
    properties.forEach((name, i) => {
      const [value, priority] = entry.styles[i];
      value ? entry.node.style.setProperty(name, value, priority) : entry.node.style.removeProperty(name);
    });
  entry.parked = false;
}
export function measureMinimapSubflows(
  element: HTMLElement,
  content: HTMLElement,
  scale = 1,
): MinimapSubflow[] {
  releaseMinimapSubflows(element);
  const origin = content.getBoundingClientRect().top;
  return [...element.querySelectorAll<HTMLElement>(selector)].flatMap((node, ordinal) => {
    const css = getComputedStyle(node),
      rect = node.getBoundingClientRect();
    if (
      !rect.height ||
      css.transform !== "none" ||
      !["block", "flow-root", "grid", "flex"].includes(css.display) ||
      !["hidden", "clip"].includes(css.overflowX) ||
      !["hidden", "clip"].includes(css.overflowY)
    )
      return [];
    const nativeSize = Math.round(parseFloat(css.height) * 64) / 64;
    const inset =
      css.boxSizing === "border-box"
        ? 0
        : ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
            (sum, key) =>
              sum + Math.round((parseFloat(css[key as keyof CSSStyleDeclaration] as string) || 0) * 64) / 64,
            0,
          );
    // Undo the camera transform, then recover Blink's native layout unit. Tiny
    // float errors must not round every reserved phase down by a whole 1/64 px.
    const height = Math.round((rect.height / scale) * 64) / 64;
    if (!Number.isFinite(nativeSize) || Math.abs(nativeSize + inset - height) > 1 / 64) return [];
    const slot = {
      inset: height - nativeSize,
      nativeAuto: false,
      className: node.className,
      inline: ["display", "overflow", "overflow-x", "overflow-y", "box-sizing"]
        .map((name) => node.style.getPropertyValue(name))
        .join("|"),
    };
    return [
      [
        ordinal,
        Math.round(((rect.top - origin) / scale) * 64) / 64,
        height,
        height - nativeSize,
        slot,
      ] as MinimapSubflow,
    ];
  });
}
export function paintMinimapSubflows(
  element: HTMLElement,
  rows: MinimapSubflow[] | undefined,
  from: number,
  to: number,
): void {
  if (!rows?.length) return;
  let saved = bindings.get(element);
  if (saved?.rows !== rows) {
    releaseMinimapSubflows(element);
    const nodes = element.querySelectorAll<HTMLElement>(selector);
    const values = rows.flatMap((row) => {
      const node = nodes[row[0]];
      return node
        ? [
            {
              node,
              row,
              styles: properties.map(
                (name) =>
                  [node.style.getPropertyValue(name), node.style.getPropertyPriority(name)] as [
                    string,
                    string,
                  ],
              ),
              attribute: node.getAttribute("style"),
              parked: false,
            },
          ]
        : [];
    });
    bindings.set(element, (saved = { rows, values }));
  }
  for (const entry of saved.values) {
    const [, top, height, inset] = entry.row,
      outside = top + height < from || top > to;
    if (!outside) {
      restore(entry);
      continue;
    }
    if (entry.parked) continue;
    entry.node.style.setProperty("block-size", Math.max(0, height - inset) + "px");
    entry.node.style.setProperty("content-visibility", "hidden", "important");
    entry.owned = entry.node.getAttribute("style");
    entry.parked = true;
  }
}
