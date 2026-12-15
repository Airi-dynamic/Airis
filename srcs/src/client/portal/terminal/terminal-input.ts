/** Keep native typing, paste and IME directed at the prompt, without stealing selections. */
import { hasSelectionRange } from "../../util";
export function installTerminalInputCapture(input: HTMLInputElement, paused: () => boolean) {
  const editing = (target: EventTarget | null) =>
    target instanceof HTMLElement &&
    (target.isContentEditable || Boolean(target.closest('input, textarea, select, [role="textbox"]')));
  const focus = () => {
    if (paused() || document.hidden || editing(document.activeElement)) return;
    input.focus({ preventScroll: true });
  };
  const autoFocus = () => {
    if (document.activeElement?.closest("a,button")) return;
    if (matchMedia("(hover: hover) and (pointer: fine)").matches) focus();
  };
  window.addEventListener("focus", autoFocus);
  window.addEventListener("pageshow", autoFocus);
  document.addEventListener("visibilitychange", autoFocus);
  document.addEventListener(
    "compositionstart",
    (event) => {
      if (!editing(event.target)) focus();
    },
    true,
  );
  document.addEventListener("pointerup", (event) => {
    if (event.pointerType !== "mouse" || paused() || editing(event.target)) return;
    if ((event.target as HTMLElement)?.closest('a,button,[role="option"]')) return;
    if (hasSelectionRange()) return;
    focus();
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (paused() || document.activeElement === input || editing(event.target)) return;
      if ((event.target as HTMLElement)?.closest("a,button") && ["Enter", " "].includes(event.key)) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        ["c", "a"].includes(event.key.toLowerCase()) &&
        hasSelectionRange()
      )
        return;
      // Focusing before the browser's default edit preserves native IME, paste and deletion.
      const typing = event.key.length === 1 && !event.altKey;
      if (
        typing ||
        event.isComposing ||
        [
          "Process",
          "Dead",
          "Backspace",
          "Delete",
          "Enter",
          "ArrowUp",
          "ArrowDown",
          "ArrowLeft",
          "ArrowRight",
          "Home",
          "End",
        ].includes(event.key)
      )
        input.focus({ preventScroll: true });
    },
    true,
  );
  document.addEventListener("paste", (event) => {
    if (paused() || editing(event.target)) return;
    const text = event.clipboardData?.getData("text/plain");
    if (text === undefined) return;
    event.preventDefault();
    input.focus({ preventScroll: true });
    input.setRangeText(
      text,
      input.selectionStart ?? input.value.length,
      input.selectionEnd ?? input.value.length,
      "end",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return autoFocus;
}
