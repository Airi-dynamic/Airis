import { ownPointer } from "./pointer-ownership";
export type PointerGesture = {
  move(event: PointerEvent): void;
  commit(event: PointerEvent): void;
  cancel(): void;
};

/** A pointer release commits only its own gesture; interruptions discard its preview. */
export function bindPointerGesture(
  element: HTMLElement,
  begin: (event: PointerEvent) => PointerGesture,
): () => void {
  let cancel = () => {};
  element.addEventListener("pointerdown", (event) => {
    if (event.defaultPrevented || event.button !== 0 || !event.isPrimary) return;
    let gesture: PointerGesture | undefined;
    const release = ownPointer(event, element, {
      kind: "control",
      capture: true,
      move: (next) => gesture?.move(next),
      end: (next) => {
        cancel = () => {};
        if (next) gesture?.commit(next);
        else gesture?.cancel();
      },
    });
    if (!release) return;
    cancel = release;
    try {
      gesture = begin(event);
    } catch (error) {
      release();
      throw error;
    }
  });
  return () => cancel();
}
