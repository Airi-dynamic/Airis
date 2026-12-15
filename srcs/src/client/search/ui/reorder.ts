import { PUBLIC_CONFIG } from "../../../shared/public-config";

/** Commit once when user interaction is idle; never disturb selection/IME. */
export function reorderGate(root: HTMLElement) {
  let composing = false,
    down = false,
    last = 0,
    timer = 0,
    generation = 0;
  const idle = PUBLIC_CONFIG.reader.search.interactionIdleMs;
  const touch = () => {
    last = performance.now();
  };
  root.addEventListener("compositionstart", () => {
    composing = true;
    touch();
  });
  root.addEventListener("compositionend", () => {
    composing = false;
    touch();
  });
  root.addEventListener("pointerdown", () => {
    down = true;
    touch();
  });
  document.addEventListener("pointerup", () => {
    down = false;
    touch();
  });
  document.addEventListener("pointercancel", () => {
    down = false;
    touch();
  });
  root.addEventListener("keydown", touch);
  root.addEventListener("wheel", touch, { passive: true });
  return {
    cancel() {
      generation++;
      clearTimeout(timer);
    },
    schedule(commit: () => void) {
      const own = ++generation;
      clearTimeout(timer);
      const attempt = () => {
        if (own !== generation) return;
        const selection = getSelection();
        if (composing || down || (selection && !selection.isCollapsed) || performance.now() - last < idle) {
          timer = window.setTimeout(attempt, idle);
          return;
        }
        commit();
      };
      timer = window.setTimeout(attempt, idle);
    },
  };
}
