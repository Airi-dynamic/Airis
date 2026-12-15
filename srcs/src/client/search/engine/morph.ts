/** Only presentation/focus state is shared. Search engines remain independent. */
export function bindSearchMorph(
  root: HTMLElement,
  callbacks: { open: () => void; close: () => void; input: () => void },
  idle?: { idleMs: number; region: HTMLElement },
) {
  const launcher = root.querySelector<HTMLButtonElement>(".pane-search-launcher")!;
  const editor = root.querySelector<HTMLElement>("[data-search-editor]")!;
  const input = root.querySelector<HTMLInputElement>("input")!;
  const head = root.closest<HTMLElement>(".pane-head-group")!;
  const clear = root.querySelector<HTMLButtonElement>("[data-search-clear]")!;
  let active = false,
    composing = false,
    revision = 0;
  let timer = 0,
    pointerInside = false,
    dragging = false;
  const region = idle?.region ?? root;
  const held = () =>
    region.hasAttribute("data-page-search") ||
    region.hasAttribute("data-right-search-used") ||
    composing ||
    dragging ||
    pointerInside ||
    region.contains(document.activeElement) ||
    (!getSelection()?.isCollapsed && region.contains(getSelection()?.anchorNode ?? null));
  const arm = () => {
    clearTimeout(timer);
    if (!active || !idle?.idleMs || held()) return;
    timer = window.setTimeout(() => {
      if (active && !held()) close(false);
    }, idle.idleMs);
  };
  const sync = () => {
    clear.disabled = !input.value;
  };
  const open = (focus = true) => {
    if (!active) {
      active = true;
      root.dataset.searchState = "open";
      head.dataset.searchOpen = "true";
      launcher.setAttribute("aria-expanded", "true");
      launcher.inert = true;
      editor.inert = false;
      callbacks.open();
    }
    sync();
    if (focus) input.focus({ preventScroll: true });
    arm();
  };
  const close = (restoreFocus = true) => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    revision++;
    composing = false;
    root.dataset.searchState = "closed";
    delete head.dataset.searchOpen;
    launcher.setAttribute("aria-expanded", "false");
    launcher.inert = false;
    if (restoreFocus) launcher.focus({ preventScroll: true });
    editor.inert = true;
    callbacks.close();
  };
  launcher.addEventListener("click", () => open());
  root.querySelector("[data-search-close]")!.addEventListener("click", () => close());
  clear.addEventListener("click", () => {
    input.value = "";
    sync();
    callbacks.input();
    input.focus({ preventScroll: true });
  });
  input.addEventListener("compositionstart", () => {
    composing = true;
    clearTimeout(timer);
    revision++;
  });
  input.addEventListener("input", (event) => {
    sync();
    if (!active || composing || (event as InputEvent).isComposing) return;
    revision++;
    callbacks.input();
  });
  input.addEventListener("compositionend", () => {
    composing = false;
    arm();
    const own = revision;
    setTimeout(() => {
      if (active && own === revision) {
        sync();
        callbacks.input();
      }
    }, 0);
  });
  root.addEventListener("keydown", (event) => {
    if (event.target === input) event.stopPropagation();
    if (active && !event.isComposing && !composing && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });
  if (idle) {
    region.addEventListener("pointerenter", () => {
      pointerInside = true;
      clearTimeout(timer);
    });
    region.addEventListener("pointerleave", () => {
      pointerInside = false;
      arm();
    });
    region.addEventListener("focusin", () => clearTimeout(timer));
    region.addEventListener("focusout", () => queueMicrotask(arm));
    region.addEventListener("pointerdown", () => {
      dragging = true;
      clearTimeout(timer);
    });
    const release = () => {
      dragging = false;
      arm();
    };
    addEventListener("pointerup", release);
    addEventListener("pointercancel", release);
    region.addEventListener("scroll", arm, { capture: true, passive: true });
    document.addEventListener("selectionchange", arm);
    addEventListener("pagehide", (event) => {
      if (!event.persisted) {
        clearTimeout(timer);
        removeEventListener("pointerup", release);
        removeEventListener("pointercancel", release);
        document.removeEventListener("selectionchange", arm);
      }
    });
  }
  input.maxLength = 256;
  sync();
  return {
    open,
    close,
    isOpen: () => active,
    isComposing: () => composing,
    /** History restores presentation without stealing the article's focus or
     * synthesizing input. The owning engine receives exactly one update. */
    restore(value: { open: boolean; value: string }) {
      revision++;
      composing = false;
      input.value = value.value;
      sync();
      const changed = active !== value.open;
      if (value.open) open(false);
      else close(false);
      if (!changed) callbacks.input();
    },
  };
}
