/** The document owns one logical scroll coordinate. Native wheel and touch
 * still scroll the window; a logical reader translates its bounded band here. */
export interface DocumentScrollDriver {
  enabled?(): boolean;
  position(): number;
  maximum(): number;
  fromWindow(position: number): number;
  request(position: number, behavior: ScrollBehavior, left?: number): void | Promise<void>;
}
let driver: DocumentScrollDriver | null = null;
const activeDriver = () => (driver && (driver.enabled?.() ?? true) ? driver : null);

type ScrubPreparation = (position: number, signal: AbortSignal) => number | Promise<number>;
let prepareScrub: ScrubPreparation | undefined;
let scrub: { controller: AbortController; target: number; latest: number } | undefined;

export function cancelDocumentScrub(): void {
  scrub?.controller.abort();
  scrub = undefined;
}

export function finishDocumentScrub(): void {
  if (!scrub || scrub.target === scrub.latest) return;
  const target = scrub.latest;
  cancelDocumentScrub();
  scrubDocumentTo(target);
}

export function configureDocumentScrub(prepare: ScrubPreparation, signal: AbortSignal): void {
  signal.throwIfAborted();
  cancelDocumentScrub();
  prepareScrub = prepare;
  for (const type of ["pointerdown", "wheel", "keydown", "airi:reader-surface", "resize"])
    addEventListener(type, cancelDocumentScrub, { signal, capture: true, passive: true });
  signal.addEventListener(
    "abort",
    () => {
      if (prepareScrub !== prepare) return;
      cancelDocumentScrub();
      prepareScrub = undefined;
    },
    { once: true },
  );
}

/** A held control may send a new destination every frame. Let one cold
 * viewport finish, retain only the latest following position, and leave the
 * last readable viewport on screen in the meantime. */
export function scrubDocumentTo(position: number): void {
  if (document.documentElement.dataset.readerMain === "terminal") return;
  if (!prepareScrub || activeDriver()) {
    scrollDocumentTo(position);
    return;
  }
  const target = Math.max(0, Math.min(documentScrollMaximum(), position));
  if (scrub) {
    const from = documentScrollPosition();
    if ((target - from) * (scrub.target - from) > 0) {
      scrub.latest = target;
      return;
    }
    cancelDocumentScrub();
  }
  const controller = new AbortController();
  const prepared = prepareScrub(target, controller.signal);
  if (typeof prepared === "number") {
    scrollDocumentTo(prepared);
    return;
  }
  const request = { controller, target, latest: target };
  scrub = request;
  void prepared
    .then((top) => {
      if (scrub !== request) return;
      const from = documentScrollPosition();
      if (target === request.latest || (target - from) * (request.latest - target) > 0) scrollDocumentTo(top);
    })
    .catch((error) => {
      if (!controller.signal.aborted) console.error("滚动位置的正文暂不可用", error);
    })
    .finally(() => {
      if (scrub !== request) return;
      scrub = undefined;
      if (request.latest !== target) scrubDocumentTo(request.latest);
    });
}

export function configureDocumentScroll(next: DocumentScrollDriver, signal: AbortSignal): void {
  signal.throwIfAborted();
  driver = next;
  signal.addEventListener(
    "abort",
    () => {
      if (driver === next) {
        driver = null;
        dispatchEvent(new Event("airi:document-scroll-range"));
      }
    },
    { once: true },
  );
  dispatchEvent(new Event("airi:document-scroll-range"));
}
export const documentScrollPosition = (): number => activeDriver()?.position() ?? scrollY;
export const documentScrollMaximum = (): number =>
  activeDriver()?.maximum() ??
  Math.max(0, (document.scrollingElement?.scrollHeight ?? innerHeight) - innerHeight);
export const documentPositionFromWindow = (position: number): number =>
  activeDriver()?.fromWindow(position) ?? position;
export function scrollDocumentTo(
  position: number,
  behavior: ScrollBehavior = "instant",
  left?: number,
): void | Promise<void> {
  if (document.documentElement.dataset.readerMain === "terminal") return;
  const active = activeDriver();
  if (active) return active.request(position, behavior, left);
  else scrollTo({ top: position, behavior, ...(left === undefined ? {} : { left }) });
}
export function scrollDocumentBy(delta: number, behavior: ScrollBehavior = "instant"): void {
  scrollDocumentTo(documentScrollPosition() + delta, behavior);
}
