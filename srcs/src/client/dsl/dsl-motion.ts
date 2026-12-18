import { lsGet, lsSet } from "../util";
import { mountFrameBeacons, setFrameBeaconPhase } from "../overlay/obstruction-beacon";

const preference = "airi-dsl-ambient";
const framedBlock =
  ":is(.custom-block, .reader-block-shell, .source-context, .review-diff, .section-head, [data-reader-dsl-edge]):not(.source-context .review-diff)";
/** Native capture uses the same default preference as a new reader. The
 * attribute selects authored paint, so it remains part of the map profile. */
export function applyDslAmbientPreference(enabled: boolean): boolean {
  const allowed = enabled && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.documentElement.dataset.dslAmbient = allowed ? "on" : "off";
  return allowed;
}
export const dslMotionEnvironment = () => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  return {
    ambient: document.documentElement.dataset.dslAmbient === "on" && !document.hidden && !reduced,
    feedbackMs: reduced ? 0 : 140,
    settleMs: reduced ? 0 : 240,
  };
};

/** Decoration follows materialized reading surfaces; simulation time belongs
 * to each application. Pausing CSS animation preserves its phase on return. */
export function initDslMotion(root: HTMLElement) {
  const abort = new AbortController(),
    options = { signal: abort.signal };
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const visible = new Set<HTMLElement>(),
    observed = new Set<HTMLElement>();
  const phaseCount = 13;
  let phase = 0;
  let enabled = lsGet(preference) !== "off",
    suspended = false;
  const button = document.getElementById("btn-dsl-ambient");
  const needsBeaconOverflow = !CSS.supports("overflow-clip-margin", "1px");
  let allowed = false;
  let scrolling = false;
  let settleTimer = 0;
  const updateBlock = (block: HTMLElement) => {
    const inView = visible.has(block);
    if (inView && !scrolling) mountFrameBeacons(block);
    // Scroll pauses a lamp at its current brightness. Keep the halo until
    // the frame actually leaves the viewport, then resume paint containment.
    if (needsBeaconOverflow) block.toggleAttribute("data-reader-beacon-overflow", allowed && inView);
    const state = allowed && !document.hidden && !suspended && !scrolling && inView ? "running" : "paused";
    if (block.dataset.dslMotion !== state) block.dataset.dslMotion = state;
  };
  const updateBlocks = () => observed.forEach(updateBlock);
  const updateEnvironment = () => {
    updateBlocks();
    document.dispatchEvent(new CustomEvent("airi:motion-environment"));
  };
  const update = () => {
    allowed = applyDslAmbientPreference(enabled);
    button?.setAttribute("aria-pressed", String(enabled));
    const status = button?.querySelector("output");
    if (status) status.textContent = !enabled ? "关闭" : allowed ? "开启" : "系统减少动态";
    updateEnvironment();
  };
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const block = entry.target as HTMLElement;
      if (entry.isIntersecting) visible.add(block);
      else visible.delete(block);
      updateBlock(block);
    }
  });
  const scan = (scope: Element) => {
    const blocks = [...scope.querySelectorAll<HTMLElement>(framedBlock)];
    if (scope instanceof HTMLElement && scope.matches(framedBlock)) blocks.unshift(scope);
    for (const block of blocks) {
      if (observed.has(block)) continue;
      observed.add(block);
      block.dataset.dslMotion = "paused";
      setFrameBeaconPhase(block, phase / phaseCount);
      // Spread nearby frames across the cycle while each frame's corners stay together.
      phase = (phase + 5) % phaseCount;
      observer.observe(block);
    }
  };
  const materialized = (event: Event) =>
    scan((event as CustomEvent).detail?.root ?? (event.target instanceof Element ? event.target : root));
  const evict = (event: Event) => {
    const scope = ((event as CustomEvent).detail?.root ?? event.target) as Element | undefined;
    for (const block of observed)
      if (!block.isConnected || scope?.contains(block)) {
        observer.unobserve(block);
        if (needsBeaconOverflow) block.removeAttribute("data-reader-beacon-overflow");
        observed.delete(block);
        visible.delete(block);
      }
  };
  button?.addEventListener(
    "click",
    () => {
      enabled = !enabled;
      lsSet(preference, enabled ? "on" : "off");
      update();
    },
    options,
  );
  reduced.addEventListener("change", update, options);
  document.addEventListener("visibilitychange", updateEnvironment, options);
  // Present the text first. Mount and resume nearby decorative SVGs when
  // native scrolling settles, retaining the phase of already visible frames.
  document.addEventListener(
    "scroll",
    () => {
      if (!scrolling) {
        scrolling = true;
        visible.forEach(updateBlock);
      }
      clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        scrolling = false;
        visible.forEach(updateBlock);
      }, 180);
    },
    { ...options, passive: true },
  );
  window.addEventListener(
    "pageshow",
    (event) => {
      suspended = false;
      if (event.persisted) {
        enabled = lsGet(preference) !== "off";
        update();
      } else updateEnvironment();
    },
    options,
  );
  window.addEventListener(
    "storage",
    (event) => {
      if (event.key === preference) {
        enabled = event.newValue !== "off";
        update();
      }
    },
    options,
  );
  for (const name of ["airi:content-materialized", "airi:review-window-materialized"])
    root.addEventListener(name, materialized, options);
  for (const name of ["airi:content-evicting", "airi:review-window-evicting"])
    root.addEventListener(name, evict, options);
  window.addEventListener(
    "pagehide",
    (event) => {
      suspended = true;
      clearTimeout(settleTimer);
      scrolling = false;
      updateEnvironment();
      if (!(event as PageTransitionEvent).persisted) {
        observer.disconnect();
        observed.clear();
        visible.clear();
        abort.abort();
      }
    },
    options,
  );
  scan(root);
  update();
}
