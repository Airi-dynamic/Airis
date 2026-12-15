import { publishReaderTarget } from "../reader/navigation/reader-target";
import { setReaderSurfaceLock } from "../reader/reader-surface";
import { DEFAULTS } from "../reader/preferences/defaults";

type LockState =
  | { mode: "idle" | "region"; target: null }
  | { mode: "acquiring" | "locked" | "control" | "pinned"; target: Element };

/** One owner of the candidate, confirmation timer, surface hold and published
 * target. A manual region has a visible lock but no element to inspect.
 * Only a pin retains the underlying reading surface across navigation. */
export function createReticleLock(onChange: (owner: Element | null) => void) {
  let state: LockState = { mode: "idle", target: null };
  let timer = 0;
  const confirmed = () => state.mode !== "idle" && state.mode !== "acquiring";
  const pin = () => (state.mode === "pinned" ? state.target : null);

  function enter(next: LockState) {
    clearTimeout(timer);
    const previousPin = pin();
    state = next;
    if (pin() !== previousPin) setReaderSurfaceLock(pin());
    const owner = confirmed() ? state.target : null;
    publishReaderTarget(owner);
    onChange(owner);
  }

  function release() {
    enter({ mode: "idle", target: null });
  }

  function acquire(target: Element) {
    const candidate = { mode: "acquiring", target } as const;
    enter(candidate);
    timer = window.setTimeout(() => {
      if (state !== candidate) return;
      if (!target.isConnected) return release();
      enter({ mode: "locked", target });
    }, DEFAULTS.reticleBehavior.lockMs);
  }

  return {
    get target() {
      return state.target;
    },
    get pinned() {
      return pin();
    },
    get region() {
      return state.mode === "region";
    },
    get acquiring() {
      return state.mode === "acquiring";
    },
    get confirmed() {
      return confirmed();
    },
    acquire,
    release,
    pin(target: Element) {
      enter({ mode: "pinned", target });
    },
    pressControl(target: Element) {
      enter({ mode: "control", target });
    },
    selectRegion() {
      enter({ mode: "region", target: null });
    },
  };
}
