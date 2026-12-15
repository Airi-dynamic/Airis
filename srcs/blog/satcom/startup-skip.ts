const interactive = "a,button,input,textarea,select,summary,[role=button],[contenteditable=true]";
const tapGapMs = 380;
const tapDistance = 40;
const fingerSlop = 12;

export function installStartupSkip(terminal: HTMLElement, skip: () => void, signal: AbortSignal): void {
  const prompt = terminal.querySelector(".prompt-region");
  if (!prompt) return;
  const controls = document.createElement("div");
  controls.className = "sat-startup-controls";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Skip animation";
  controls.append(button);
  prompt.prepend(controls);
  terminal.classList.add("sat-startup-active");
  signal.addEventListener(
    "abort",
    () => {
      controls.remove();
      terminal.classList.remove("sat-startup-active");
    },
    { once: true },
  );
  button.addEventListener("click", skip, { signal });

  type Tap = { x: number; y: number; at: number };
  let down: (Tap & { pointer: number }) | undefined;
  let released: Tap | undefined;
  let previous: Tap | undefined;
  terminal.addEventListener(
    "pointerdown",
    (event) => {
      released = undefined;
      if (
        event.pointerType !== "touch" ||
        !event.isPrimary ||
        !(event.target instanceof Element) ||
        event.target.closest(interactive)
      ) {
        down = previous = undefined;
        return;
      }
      down = { pointer: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp };
    },
    { signal, capture: true },
  );
  terminal.addEventListener(
    "pointercancel",
    () => {
      down = released = previous = undefined;
    },
    { signal, capture: true },
  );
  terminal.addEventListener(
    "pointerup",
    (event) => {
      const start = down;
      down = undefined;
      if (
        !start ||
        start.pointer !== event.pointerId ||
        event.timeStamp - start.at > tapGapMs ||
        Math.hypot(event.clientX - start.x, event.clientY - start.y) > fingerSlop
      ) {
        previous = undefined;
        return;
      }
      released = { x: event.clientX, y: event.clientY, at: event.timeStamp };
    },
    { signal, capture: true },
  );
  terminal.addEventListener(
    "click",
    (event) => {
      const tap = released;
      released = undefined;
      if (!tap || !event.detail || event.timeStamp - tap.at > tapGapMs) return;
      // The login console can still be scrolled. Only a confirmed tap on its
      // background is ours, and it should not focus the CLI's command input.
      event.preventDefault();
      event.stopPropagation();
      if (
        previous &&
        tap.at - previous.at <= tapGapMs &&
        Math.hypot(tap.x - previous.x, tap.y - previous.y) <= tapDistance
      ) {
        previous = undefined;
        skip();
      } else previous = tap;
    },
    { signal, capture: true },
  );
}
