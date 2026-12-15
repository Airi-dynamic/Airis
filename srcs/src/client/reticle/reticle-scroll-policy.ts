/** Hover targets follow hit testing; explicit pointer/pinned locks follow their target. */
export function reticleScrollAction(state: {
  hasPointer: boolean;
  pointerLock: boolean;
  pinnedTarget: boolean;
}): "reacquire" | "release" | "preserve" {
  if (state.pointerLock || state.pinnedTarget) return "preserve";
  return state.hasPointer ? "reacquire" : "release";
}
