type WindowPosition = { x: number; y: number };

/** A native boundary event can precede the scroll event for the position it
 * already hit-tested. Consume that exact position once; elapsed time cannot
 * prove that a cached target was sampled after a scroll. */
export function createScrollHitProof<T>(position: () => WindowPosition, connected: (target: T) => boolean) {
  let previous: WindowPosition | null = position();
  let candidate: { target: T; position: WindowPosition } | null = null;
  return {
    record(target: T, trusted: boolean): boolean {
      candidate = trusted ? { target, position: position() } : null;
      return trusted;
    },
    invalidate() {
      candidate = null;
    },
    consume(documentScroll: boolean, domChanged = false): T | null {
      const hit = candidate;
      candidate = null;
      if (!documentScroll) return null;
      if (!hit || domChanged) {
        // The normal pick frame will reacquire the target. Reading scrollX/Y
        // here can synchronously flush layout even when there is no proof.
        previous = null;
        return null;
      }
      const current = position();
      const vertical = previous && current.x === previous.x && current.y !== previous.y;
      previous = current;
      return vertical && hit.position.x === current.x && hit.position.y === current.y && connected(hit.target)
        ? hit.target
        : null;
    },
  };
}
