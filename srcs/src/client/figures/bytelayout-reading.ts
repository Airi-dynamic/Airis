const bound = new WeakSet<HTMLElement>();
type Field = { node: HTMLElement; block: HTMLElement; key: string };

/** A field's strip and exact table row share one native identity. Delegation
 * covers later reading windows without retaining listeners or a field table
 * for every group the user has visited. */
export function initBytelayoutInteractions(root: HTMLElement): void {
  const surface = root.closest<HTMLElement>("#content-wrap") ?? root;
  if (bound.has(surface)) return;
  bound.add(surface);
  let hover: Field | null = null,
    focus: Field | null = null,
    painted: Field | null = null,
    paintedNodes = new Set<HTMLElement>(),
    pointer: { x: number; y: number } | null = null,
    input: "pointer" | "focus" = "pointer",
    frame = 0;
  const field = (target: EventTarget | null): Field | null => {
    const node = target instanceof Element ? target.closest<HTMLElement>("[data-bl-key]") : null,
      block = node?.closest<HTMLElement>(".bytelayout");
    return node && block && surface.contains(block) ? { node, block, key: node.dataset.blKey! } : null;
  };
  const apply = (refresh = false, removed?: Node) => {
    if (hover && !hover.node.isConnected) hover = null;
    if (focus && !focus.node.isConnected) focus = null;
    const next = input === "focus" ? (focus ?? hover) : (hover ?? focus);
    if (!refresh && next?.block === painted?.block && next?.key === painted?.key) {
      painted = next;
      return;
    }
    const nodes = new Set(
      next
        ? [...next.block.querySelectorAll<HTMLElement>(`[data-bl-key="${CSS.escape(next.key)}"]`)].filter(
            (node) => !removed?.contains(node),
          )
        : [],
    );
    for (const node of paintedNodes) if (!nodes.has(node)) node.classList.remove("is-related");
    for (const node of nodes) if (!paintedNodes.has(node)) node.classList.add("is-related");
    if (painted && painted.block !== next?.block) painted.block.classList.remove("has-bl-focus");
    next?.block.classList.add("has-bl-focus");
    painted = next;
    paintedNodes = nodes;
  };
  let refreshMembers = false;
  const refresh = (members = false) => {
    refreshMembers ||= members;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (pointer) hover = field(document.elementFromPoint(pointer.x, pointer.y));
      const members = refreshMembers;
      refreshMembers = false;
      apply(members);
    });
  };
  surface.addEventListener("pointerover", (event) => {
    pointer = { x: event.clientX, y: event.clientY };
    // Scrolling can change the hit target beneath a stationary pointer.
    // Pointer movement owns the handoff from the focused field.
    const next = field(event.target);
    if (next?.node === hover?.node) return;
    hover = next;
    apply();
  });
  surface.addEventListener("pointermove", (event) => {
    pointer = { x: event.clientX, y: event.clientY };
    if (input !== "pointer") {
      input = "pointer";
      hover = field(event.target);
      apply();
    }
  });
  surface.addEventListener("pointerout", (event) => {
    const next = field(event.relatedTarget);
    if (next?.node === hover?.node) return;
    hover = next;
    apply();
  });
  surface.addEventListener("pointerleave", () => {
    pointer = null;
    hover = null;
    apply();
  });
  surface.addEventListener("focusin", (event) => {
    input = "focus";
    focus = field(event.target);
    apply();
  });
  surface.addEventListener("focusout", (event) => {
    input = "focus";
    focus = field(event.relatedTarget);
    apply();
  });
  surface.addEventListener("scroll", () => refresh(), { capture: true, passive: true });
  surface.addEventListener("airi:content-materialized", () => refresh(true));
  surface.addEventListener("airi:content-evicting", (event) => {
    const removed = (event as CustomEvent).detail?.root;
    if (!(removed instanceof Node)) return;
    if (hover && removed.contains(hover.node)) hover = null;
    if (focus && removed.contains(focus.node)) focus = null;
    apply(true, removed);
  });
}
