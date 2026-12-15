// Read the same styled runs as the figure. The overlay lives outside its
// camera and carries neither the source action nor the original member ID.
const fragments = [
  ".dg-node-label",
  ".dg-edge-text > span",
  ".dg-edge-text",
  ".dg-node-head",
  ".dg-node-details li",
  ".dg-group > span",
  ".af-label",
  ".af-edge-label > span",
  ".af-stage svg text",
  ".gg-range-content > span",
  ".gg-caption",
  ".gm-cell",
  ".gn-task-name",
  ".gn-sample-value",
  ".gn-identity-name",
  ".gn-bar-label",
  ".tm-time",
  ".qdr-label",
].join(",");
const members = ".dg-node,.dg-edge-label,.dg-group,.af-node,.af-edge-label";
const excluded =
  '[hidden],[aria-hidden="true"],.dsl-detail-pin,.dsl-detail-data,.dsl-detail-description,svg:not(.af-stage > svg)';
function copyRuns(from: Element, to: HTMLElement, minimum: number) {
  const style = getComputedStyle(from);
  Object.assign(to.style, {
    fontFamily: style.fontFamily,
    fontWeight: style.fontWeight,
    fontStyle: style.fontStyle,
    fontSize: Math.max(minimum, parseFloat(style.fontSize)) + "px",
    color: style.color,
    letterSpacing: style.letterSpacing,
  });
  for (const node of from.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) to.append(node.textContent ?? "");
    else if (node instanceof Element && !node.matches(excluded)) {
      if (node.tagName.toLowerCase() === "br") {
        to.append(document.createElement("br"));
        continue;
      }
      const child = document.createElement(getComputedStyle(node).display === "block" ? "div" : "span");
      copyRuns(node, child, minimum);
      to.append(child);
    }
  }
}
export function initFigureTextHover(root: HTMLElement) {
  const lifetime = new AbortController(),
    options = { signal: lifetime.signal };
  const layer = document.createElement("aside");
  layer.className = "figure-readable-text";
  layer.hidden = true;
  layer.setAttribute("aria-hidden", "true");
  layer.dataset.searchOverlay = "";
  document.body.append(layer);
  let active: Element | null = null;
  const watch = new MutationObserver(() => {
    if (active && (!active.isConnected || !active.closest('[data-dg-mode="fit"],[data-figure-mode="fit"]')))
      hide();
  });
  function hide() {
    watch.disconnect();
    active = null;
    layer.hidden = true;
    layer.replaceChildren();
  }
  function show(event: Event) {
    const target = event.target;
    if (
      !(target instanceof Element) ||
      target.closest(".dsl-detail-pin,[data-dsl-detail-trigger]:is(button,a)") ||
      (event instanceof PointerEvent && event.buttons)
    ) {
      hide();
      return;
    }
    const figure = target.closest<HTMLElement>('[data-dg-mode="fit"],[data-figure-mode="fit"]');
    if (!figure) {
      hide();
      return;
    }
    const member = target.closest(members);
    let part =
      target.closest(fragments) ??
      (event.type === "focusin" ? (member?.querySelector(fragments) ?? member) : null);
    // Domain-specific bars and matrix cells may render their own text spans.
    if (!part && member && target !== member && target.textContent?.trim() && !target.closest("button,a"))
      part = target;
    if (!part || !part.textContent?.trim() || !figure.contains(part)) {
      hide();
      return;
    }
    if (part === active) return;
    hide();
    const stage = figure.querySelector<HTMLElement>(".dg-stage,.af-stage");
    if (!stage) return;
    const css = getComputedStyle(stage),
      scale = figure.hasAttribute("data-figure-mode")
        ? Number(css.zoom) || 1
        : new DOMMatrixReadOnly(css.transform === "none" ? undefined : css.transform).a;
    const style = getComputedStyle(part);
    layer.hidden = false;
    const floor = parseFloat(getComputedStyle(layer).fontSize);
    if (scale >= 1 || parseFloat(style.fontSize) * scale >= floor) {
      hide();
      return;
    }
    const body = document.createElement("span");
    copyRuns(part, body, floor);
    layer.append(body);
    const box = part.getBoundingClientRect(),
      tip = layer.getBoundingClientRect();
    layer.style.left = Math.max(6, Math.min(innerWidth - tip.width - 6, box.left)) + "px";
    layer.style.top =
      Math.max(
        6,
        Math.min(
          innerHeight - tip.height - 6,
          box.bottom + tip.height + 10 <= innerHeight ? box.bottom + 5 : box.top - tip.height - 5,
        ),
      ) + "px";
    active = part;
    watch.observe(figure, { attributes: true, attributeFilter: ["data-dg-mode", "data-figure-mode"] });
    watch.observe(root, { subtree: true, childList: true });
  }
  root.addEventListener("pointerover", show, options);
  root.addEventListener("focusin", show, options);
  root.addEventListener(
    "pointerout",
    (event) => {
      if (active && !(event.relatedTarget instanceof Node && active.contains(event.relatedTarget))) hide();
    },
    options,
  );
  root.addEventListener("focusout", hide, options);
  window.addEventListener("pointerdown", hide, { ...options, capture: true });
  window.addEventListener("scroll", hide, { ...options, capture: true, passive: true });
  window.addEventListener("resize", hide, options);
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") hide();
    },
    options,
  );
  return () => {
    hide();
    lifetime.abort();
    layer.remove();
  };
}
