export const outlineKnotSize = (leaf: boolean) => (leaf ? 12 : 14);
/** Rewriting an SVG geometry attribute with its own value still invalidates
 * the tree's layout; a repainted knot that did not move forced ~45ms. */
const attribute = (element: SVGElement, name: string, value: string) => {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
};
type KnotState = {
  x: number;
  y: number;
  leaf: boolean;
  hexagon?: boolean;
  folded?: boolean;
  ancestor?: boolean;
  active?: boolean;
  alpha?: number;
};
/** Both navigation trees draw their junction in the rail's coordinate space. */
export function presentOutlineKnot(state: KnotState, existing?: SVGGElement) {
  const svg = <K extends keyof SVGElementTagNameMap>(name: K) =>
    document.createElementNS("http://www.w3.org/2000/svg", name);
  const node = existing ?? svg("g");
  if (!existing) {
    const ring = svg("path"),
      glyph = svg("path");
    node.classList.add("reader-outline-fold-node");
    ring.classList.add("reader-outline-fold-ring");
    glyph.classList.add("reader-outline-fold-glyph");
    node.append(ring, glyph);
  }
  const { x, y } = state,
    ring = node.firstElementChild as SVGPathElement,
    glyph = node.lastElementChild as SVGPathElement,
    size = outlineKnotSize(state.leaf);
  const r = size / 2;
  if (state.hexagon) {
    const side = (Math.sqrt(3) * r) / 2;
    attribute(
      ring,
      "d",
      `M ${x} ${y - r} L ${x + side} ${y - r / 2} V ${y + r / 2} L ${x} ${y + r} L ${x - side} ${y + r / 2} V ${y - r / 2} Z`,
    );
  } else {
    const a = x - r,
      b = x + r,
      c = y - r,
      d = y + r,
      k = 1.5;
    attribute(
      ring,
      "d",
      `M ${a + k} ${c} H ${b - k} Q ${b} ${c} ${b} ${c + k} V ${d - k} Q ${b} ${d} ${b - k} ${d} H ${a + k} Q ${a} ${d} ${a} ${d - k} V ${c + k} Q ${a} ${c} ${a + k} ${c} Z`,
    );
  }
  attribute(glyph, "d", `M ${x - 2.5} ${y - 1.2} L ${x} ${y + 1.3} L ${x + 2.5} ${y - 1.2}`);
  node.style.transformOrigin = glyph.style.transformOrigin = `${x}px ${y}px`;
  glyph.style.transform = state.folded ? "rotate(-90deg)" : "rotate(0deg)";
  node.style.opacity = state.alpha === undefined ? "" : String(state.alpha);
  node.classList.toggle("is-folded", !!state.folded);
  node.classList.toggle("is-leaf", state.leaf);
  node.classList.toggle("is-ancestor", !!state.ancestor);
  node.classList.toggle("is-active", !!state.active);
  return node;
}
