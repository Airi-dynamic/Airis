type OwnedPointer = { owner: HTMLElement; kind: "viewport-pan" | "control"; cancel(): void };
const pointers = new Map<number, OwnedPointer>();
// Register before reader feature handlers: an Escape consumed by an open panel
// must still end the active gesture and release its content protection.
addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Escape" || event.isComposing || !pointers.size) return;
    event.preventDefault();
    for (const gesture of [...pointers.values()]) gesture.cancel();
  },
  { capture: true },
);
const removal = new MutationObserver(() => {
  for (const gesture of pointers.values()) if (!gesture.owner.isConnected) gesture.cancel();
});

export const pointerGestureKind = (pointer: number) => pointers.get(pointer)?.kind;
export const ownsPointerWithin = (root: HTMLElement) =>
  [...pointers.values()].some(({ owner }) => root.contains(owner));
export function cancelPointersWithin(root: HTMLElement) {
  for (const gesture of pointers.values()) if (root.contains(gesture.owner)) gesture.cancel();
}

/** Capture transports events; this owner records the actual interaction semantics. */
export function ownPointer(
  event: PointerEvent,
  owner: HTMLElement,
  options: {
    kind: OwnedPointer["kind"];
    capture?: boolean;
    consume?: boolean;
    move(event: PointerEvent): void;
    end(event?: PointerEvent): void;
  },
): (() => void) | undefined {
  if (event.defaultPrevented || !owner.isConnected || pointers.has(event.pointerId)) return;
  const lifetime = new AbortController();
  const finish = (end?: PointerEvent) => {
    if (pointers.get(event.pointerId) !== gesture) return;
    pointers.delete(event.pointerId);
    if (!pointers.size) removal.disconnect();
    lifetime.abort();
    if (owner.hasPointerCapture(event.pointerId)) owner.releasePointerCapture(event.pointerId);
    try {
      options.end(end);
    } finally {
      dispatchEvent(
        new CustomEvent("airi:pointer-ownership", {
          detail: { pointerId: event.pointerId, kind: gesture.kind },
        }),
      );
    }
  };
  const gesture: OwnedPointer = { owner, kind: options.kind, cancel: () => finish() };
  pointers.set(event.pointerId, gesture);
  if (pointers.size === 1) removal.observe(document.documentElement, { childList: true, subtree: true });
  const signal = lifetime.signal;
  addEventListener(
    "pointermove",
    (next) => {
      if (next.pointerId !== event.pointerId) return;
      if ((!next.buttons && next.pointerType !== "touch") || !owner.isConnected) finish();
      else options.move(next);
    },
    { signal, capture: true },
  );
  addEventListener(
    "pointerup",
    (next) => {
      if (next.pointerId === event.pointerId) finish(next);
    },
    { signal, capture: true },
  );
  for (const type of ["pointercancel", "lostpointercapture"] as const)
    addEventListener(
      type,
      (next) => {
        if (next.pointerId === event.pointerId && (type !== "lostpointercapture" || next.target === owner))
          finish();
      },
      { signal, capture: true },
    );
  for (const type of ["blur", "pagehide"]) addEventListener(type, () => finish(), { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) finish();
    },
    { signal },
  );
  if (options.consume !== false) event.preventDefault();
  if (options.capture) {
    try {
      owner.setPointerCapture(event.pointerId);
    } catch (error) {
      finish();
      throw error;
    }
  }
  return gesture.cancel;
}
