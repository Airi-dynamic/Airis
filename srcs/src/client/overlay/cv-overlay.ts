/** A single transparent top-layer owner keeps all CV visuals above popovers and
 * editor widgets, without inheriting their clipping or stacking contexts. */
export function cvOverlay(): HTMLElement {
  let layer = document.getElementById("cv-overlay");
  if (!layer) {
    layer = document.createElement("div");
    layer.id = "cv-overlay";
    layer.setAttribute("aria-hidden", "true");
    layer.setAttribute("popover", "manual");
    document.body.append(layer);
    const overlay = layer;
    let x = 0,
      y = 0;
    const align = () => {
      if (!overlay.getClientRects().length) return;
      // Fixed top-layer elements can follow the visual viewport. Rebase their
      // drawing plane to the same origin as the content rectangles.
      const rect = overlay.getBoundingClientRect();
      if (Math.abs(rect.left) < 0.01 && Math.abs(rect.top) < 0.01) return;
      x -= rect.left;
      y -= rect.top;
      overlay.style.translate = `${x}px ${y}px`;
    };
    for (const type of ["resize", "scroll"])
      window.visualViewport?.addEventListener(type, align, { passive: true });
    if (typeof layer.showPopover === "function") {
      layer.showPopover();
      const lifetime = new AbortController();
      let queued = false;
      const openings = new Set<HTMLElement>();
      const raise = (event: Event) => {
        const opened = event.target;
        if (opened === layer || !(opened instanceof HTMLElement)) return;
        if ((event as ToggleEvent).newState !== "open") return;
        if (!opened.hasAttribute("popover") && !(opened instanceof HTMLDialogElement)) return;
        openings.add(opened);
        if (queued) return;
        queued = true;
        // beforetoggle lets the complete CV layer regain its place before
        // paint. toggle alone runs later and can expose a frame under a popup.
        // Check again after the opening commit, including cancelled openings.
        queueMicrotask(() => {
          queued = false;
          const open = [...openings].some((node) => node.matches(":popover-open,:modal"));
          openings.clear();
          if (!open || !layer?.isConnected || lifetime.signal.aborted) return;
          // Leave compact reader controls above the annotations so their
          // labels and selection states remain legible.
          const controlsOpen = document.querySelector(
            "#reader-settings:popover-open,.pane-search-field-menu:popover-open",
          );
          if (!controlsOpen) {
            layer.hidePopover();
            layer.showPopover();
            align();
          }
        });
      };
      // Native popover actions can finish their opening algorithm after a
      // beforetoggle microtask. Keep toggle as a post-commit fallback too.
      for (const event of ["beforetoggle", "toggle"])
        document.addEventListener(event, raise, { capture: true, signal: lifetime.signal });
      addEventListener("pagehide", (event) => {
        if (!event.persisted) lifetime.abort();
      });
    }
    align();
  }
  return layer;
}
