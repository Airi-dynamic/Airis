/** These source shells remain in every native sidebar row. Scroll transport
 * attributes do not draw; author classes, inline styles and semantic fields do. */
export function sidebarNativeViewStyle(surface: HTMLElement): string {
  const style = document.createElement("span").style;
  style.cssText = surface.style.cssText;
  Object.assign(style, {
    display: "block",
    position: "relative",
    overflow: "visible",
    width: "100%",
    height: "auto",
    flex: "none",
    background: "transparent",
    overflowAnchor: "none",
  });
  return [...style]
    .sort()
    .map((name) => [name, style.getPropertyValue(name), style.getPropertyPriority(name)])
    .map(([name, value, priority]) => `${name}:${value}${priority ? " !" + priority : ""}`)
    .join(";");
}
/** Native DOMRect widths originate in Blink's float box representation.
 * Canonicalize cancellation at a translated edge, without a pixel tolerance. */
export const nativeSidebarContentWidth = (element: HTMLElement) =>
  Math.fround(element.getBoundingClientRect().width - (element.offsetWidth - element.clientWidth));
export function sidebarAppearance(surface: HTMLElement): string {
  const shells = [];
  for (let node: HTMLElement | null = surface; node; node = node.parentElement) {
    shells.push([
      node.localName,
      [...node.attributes]
        .filter(({ name }) => !["data-region-scroller", "aria-busy", "tabindex"].includes(name))
        .filter(({ name }) => node !== surface || name !== "style")
        .map(({ name, value }) => [
          name,
          name === "class" ? value.split(/\s+/u).filter(Boolean).sort().join(" ") : value,
        ])
        .concat(node === surface ? [["style", sidebarNativeViewStyle(surface)]] : [])
        .sort(([a], [b]) => a.localeCompare(b)),
    ]);
    if (node.id === "pane-left") break;
  }
  return JSON.stringify(shells);
}
