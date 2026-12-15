import type { LogicalDocumentAttribute } from "../../logical/logical-document";
import { virtualEdgeMargin } from "../../virtual/virtual-box";

export type NativeFlowEdge = readonly {
  tag?: string;
  namespace?: string;
  attributes?: readonly LogicalDocumentAttribute[];
  text?: true;
}[];
export type NativeFlowEdges = {
  first?: NativeFlowEdge;
  last?: NativeFlowEdge;
  previous?: NativeFlowEdge;
  following?: NativeFlowEdge;
};
type NativeBoundary = { edges: NativeFlowEdges; unit: boolean; readingUnit?: boolean };
type GapContext = { node: Node; attributes: string }[];
type GapEdges = {
  before?: NativeFlowEdge;
  after?: NativeFlowEdge;
  margins?: { before?: number; after?: number };
  layout?: string;
  owner?: Node;
  context?: GapContext;
  source?: { parent: Node; previous?: Node; next?: Node };
};
const native = new WeakMap<Node, NativeBoundary>(),
  omitted = new WeakMap<HTMLElement, GapEdges>();

export function bindNativeFlowEdges(node: Node, edges: NativeFlowEdges | undefined, unit = false) {
  if (edges) native.set(node, { edges, unit });
}
/** Mounted reading ownership can be coarser than internal text layout roots.
 * The host supplies only complete atomic owners, never its sparse ancestors. */
export function bindNativeFlowReadingUnit(node: Node, complete: boolean) {
  const boundary = native.get(node);
  if (boundary) boundary.readingUnit = complete;
}
export function copyNativeFlowPresentation(live: Node, prepared: Node) {
  const boundary = native.get(prepared),
    previous = native.get(live);
  if (boundary)
    native.set(live, {
      ...boundary,
      unit: boundary.unit || previous?.unit === true,
      readingUnit: previous?.readingUnit,
    });
  if (live instanceof HTMLElement && prepared instanceof HTMLElement) {
    const gap = omitted.get(prepared);
    if (gap) {
      resolveEdges(gap);
      const current = omitted.get(live) ?? {};
      if (!sameEdge(current.before, gap.before) || !sameEdge(current.after, gap.after))
        delete current.margins;
      // The real retained owner still owns this observation and any pending
      // host binding. A sparse copy changes its edge facts, not its lifetime;
      // fit checks the actual ancestor/neighbour context and layout token.
      current.before = gap.before;
      current.after = gap.after;
      omitted.set(live, current);
    }
  }
}
function sameEdge(left: NativeFlowEdge | undefined, right: NativeFlowEdge | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((node, index) => {
    const other = right[index],
      attributes = node.attributes ?? [],
      otherAttributes = other.attributes ?? [];
    return (
      node.tag === other.tag &&
      node.namespace === other.namespace &&
      node.text === other.text &&
      attributes.length === otherAttributes.length &&
      attributes.every((attribute, index) => {
        const other = otherAttributes[index];
        return (
          attribute.name === other.name &&
          attribute.value === other.value &&
          attribute.namespace === other.namespace &&
          attribute.prefix === other.prefix
        );
      })
    );
  });
}
function gapContext(gap: HTMLElement): GapContext {
  const result: GapContext = [],
    add = (node: Node) => {
      result.push({
        node,
        attributes:
          node instanceof Element
            ? JSON.stringify(
                [...node.attributes].map((attribute) => [
                  attribute.namespaceURI,
                  attribute.name,
                  attribute.value,
                ]),
              )
            : "",
      });
    },
    placement = gap.parentElement?.getAttribute("role") === "presentation" ? gap.parentElement : gap;
  // Sibling selectors consume the real neighbours' state as well as the
  // omitted edge recipe. Placeholder height itself is not such a dependency.
  for (const node of [placement.previousElementSibling, placement.nextElementSibling])
    if (
      node &&
      !node.hasAttribute("data-logical-gap") &&
      !(
        node.getAttribute("role") === "presentation" &&
        node.firstElementChild?.hasAttribute("data-logical-gap")
      )
    )
      add(node);
  for (let node = gap.parentNode; node; node = node.parentNode) {
    // Reader placement is outside the source formatting context. Its theme,
    // width and font environment are already owned by the layout token.
    if (
      node instanceof Element &&
      node.matches("article.content,[data-reading-render-sandbox],[data-minimap-root],html,body")
    ) {
      result.push({ node, attributes: "" });
      break;
    }
    if (node instanceof Document || node instanceof ShadowRoot) break;
    add(node);
  }
  return result;
}
function sameContext(left: GapContext | undefined, right: GapContext): boolean {
  return (
    left !== undefined &&
    left.length === right.length &&
    left.every(
      (entry, index) => entry.node === right[index].node && entry.attributes === right[index].attributes,
    )
  );
}
function resolveEdges(value: GapEdges) {
  const source = value.source;
  if (!source) return;
  const owner = native.get(source.parent)?.edges,
    before = source.previous ? native.get(source.previous)?.edges.following : owner?.first,
    after = source.next ? native.get(source.next)?.edges.previous : owner?.last;
  if (value.owner !== source.parent || !sameEdge(value.before, before) || !sameEdge(value.after, after))
    delete value.margins;
  value.owner = source.parent;
  value.before = before;
  value.after = after;
  delete value.source;
}
export function bindNativeFlowGap(gap: HTMLElement, parent: Node, previous?: Node, next?: Node) {
  // The retained host commits presentation metadata before placement. Resolve
  // these finite neighbour facts then, rather than capturing departure edges.
  const value = omitted.get(gap) ?? {};
  // Rebinding an unchanged boundary does not erase its native observation.
  // Resolve after placement, when the real ancestor state/styles are final.
  value.source = { parent, previous, next };
  omitted.set(gap, value);
}

/** Probe source presentation at this exact sibling position. The native CSS,
 * including block/grid, padding and border boundaries, decides collapse; no
 * guessed Section-specific margin is installed. Probes never survive a turn. */
function margin(gap: HTMLElement, edge: NativeFlowEdge | undefined, start: boolean): number | undefined {
  if (!edge) return undefined;
  const fragment = document.createDocumentFragment();
  let parent: Node = fragment;
  for (const item of edge) {
    if (item.text) {
      parent.appendChild(document.createTextNode("x"));
      break;
    }
    const element = document.createElementNS(item.namespace ?? "http://www.w3.org/1999/xhtml", item.tag!);
    for (const attribute of item.attributes ?? []) {
      // These probes consume only native box styles, never media content.
      // Creating an image/iframe with its URL would start a second resource
      // preparation merely to inspect a neighbouring omitted margin.
      if (
        ["img", "video", "audio", "iframe", "object", "embed"].includes(item.tag!) &&
        ["src", "srcset", "poster", "data"].includes(attribute.name)
      )
        continue;
      if (attribute.namespace)
        element.setAttributeNS(
          attribute.namespace,
          attribute.prefix ? `${attribute.prefix}:${attribute.name}` : attribute.name,
          attribute.value,
        );
      else element.setAttribute(attribute.name, attribute.value);
    }
    if (element instanceof HTMLElement && element.hasAttribute("data-shard")) element.style.minHeight = "0";
    parent.appendChild(element);
    parent = element;
  }
  const probe = fragment.firstChild;
  if (!(probe instanceof HTMLElement)) return 0;
  const host = gap.parentNode;
  if (!host) return undefined;
  host.replaceChild(fragment, gap);
  try {
    const style = getComputedStyle(probe);
    if (style.display === "none" || ["absolute", "fixed"].includes(style.position) || style.float !== "none")
      return 0;
    return virtualEdgeMargin(probe, start);
  } finally {
    host.replaceChild(gap, probe);
  }
}
type FlowObservations = WeakMap<Node, HTMLElement | null | undefined>;
function firstFlow(node: Node, observations: FlowObservations): HTMLElement | null | undefined {
  if (!observations.has(node)) observations.set(node, inspectFirstFlow(node, observations));
  return observations.get(node);
}
function inspectFirstFlow(node: Node, observations: FlowObservations): HTMLElement | null | undefined {
  if (node instanceof HTMLElement) {
    if (node.hasAttribute("data-logical-gap")) return undefined;
    const style = getComputedStyle(node);
    if (style.display === "none" || ["absolute", "fixed"].includes(style.position) || style.float !== "none")
      return null;
    const boundary = native.get(node);
    if (
      boundary?.unit ||
      (boundary?.readingUnit &&
        ["block", "flow-root", "flex", "grid", "table", "list-item"].includes(style.display))
    )
      return node;
  } else if (node instanceof Text) return node.textContent?.trim() ? undefined : null;
  for (const child of node.childNodes) {
    const found = firstFlow(child, observations);
    if (found !== null) return found;
  }
  return null;
}
function followingFlow(gap: HTMLElement, observations: FlowObservations): HTMLElement | undefined {
  for (let cursor: Node | null = gap; cursor?.parentNode; cursor = cursor.parentNode) {
    for (let next = cursor.nextSibling; next; next = next.nextSibling) {
      const found = firstFlow(next, observations);
      if (found !== null) return found;
    }
    if (
      cursor.parentNode instanceof ShadowRoot ||
      cursor.parentNode === document.body ||
      (cursor.parentNode instanceof HTMLElement && cursor.parentNode.matches("article.content"))
    )
      break;
  }
  return undefined;
}
export type NativeFlowGap = {
  node: HTMLElement | null;
  height: number;
  cutBefore?: number;
  cutAfter?: number;
};

/** The range stores border-top advances, whereas CSS height stores a border
 * box. Exterior margins stay native and the outgoing native space is deducted
 * from the placeholder box, so it is not counted a second time. */
export function fitNativeFlowGaps(gaps: readonly NativeFlowGap[], scale = 1, layout?: string): boolean {
  const margins: { gap: NativeFlowGap; before?: number; after?: number }[] = [];
  for (const gap of gaps) {
    if (!gap.node?.isConnected) continue;
    const edges = omitted.get(gap.node);
    if (!edges) continue;
    resolveEdges(edges);
    const context = gapContext(gap.node);
    if (edges.layout !== layout || !sameContext(edges.context, context)) {
      edges.layout = layout;
      delete edges.margins;
    }
    edges.context = context;
    const measured = (edges.margins ??= {
      before: margin(gap.node, edges.before, true),
      after: margin(gap.node, edges.after, false),
    });
    margins.push({
      gap,
      before: gap.cutBefore ? undefined : measured.before,
      after: gap.cutAfter ? undefined : measured.after,
    });
  }
  let changed = false;
  for (const { gap, before, after } of margins)
    for (const [name, value] of [
      ["margin-top", before],
      ["margin-bottom", after],
    ] as const) {
      const next = (value ?? 0) + "px";
      if (gap.node!.style.getPropertyValue(name) !== next) {
        changed = true;
        gap.node!.style.setProperty(name, next, "important");
      }
    }
  // Margins have all been written. Until the height pass below, this phase
  // only reads the same native tree: sibling gaps can share its flow search
  // and border observations without another subtree walk or layout query.
  const observations: FlowObservations = new WeakMap(),
    borders = new WeakMap<HTMLElement, DOMRect>(),
    border = (node: HTMLElement) => {
      let box = borders.get(node);
      if (!box) borders.set(node, (box = node.getBoundingClientRect()));
      return box;
    },
    heights = margins.map(({ gap }) => {
      const node = gap.node!,
        next = !gap.cutAfter && followingFlow(node, observations),
        box = border(node),
        outside = next
          ? (border(next).top - box.top - box.height) / scale
          : Number.parseFloat(node.style.marginBottom) || 0;
      return { node, height: Math.max(0, gap.height - outside) };
    });
  for (const { node, height } of heights)
    if (Math.abs(Number.parseFloat(node.style.height) - height) >= 1 / 64) {
      changed = true;
      node.style.height = height + "px";
    }
  return changed;
}

/** Only a fully represented source edge is a real next border-top. Clipping
 * away its beginning or receiving an older product keeps the existing lower
 * bound instead of certifying an invented measurement. */
export function nativeGapStart(gap: NativeFlowGap): number | undefined {
  if (
    !gap.node ||
    gap.cutBefore ||
    !omitted.get(gap.node)?.before ||
    gap.node.getBoundingClientRect().height === 0
  )
    return undefined;
  return gap.node.getBoundingClientRect().top;
}
