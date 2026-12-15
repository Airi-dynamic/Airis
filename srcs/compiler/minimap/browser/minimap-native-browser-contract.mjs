/** Pixel-affecting browser startup is an explicit semantic input. Execution
 * hosts choose lifetime and concurrency, and apply this exact launch policy. */
export const NATIVE_MINIMAP_BROWSER_OPTIONS = Object.freeze({
  headless: true,
  // Every admitted lane creates its actual capture page explicitly. Avoid
  // Chrome's additional startup tab and its unused renderer/context.
  waitForInitialPage: false,
  ignoreDefaultArgs: Object.freeze(["about:blank"]),
  args: Object.freeze(["--no-sandbox", "--no-startup-window"]),
});

/** CDP's output density alone does not configure the browser's native layout
 * scale. Fractional display scales also snap CSS borders and viewport edges;
 * the capture process must own that same scale before creating its page. */
export function nativeMinimapBrowserOptions(profile) {
  return {
    ...NATIVE_MINIMAP_BROWSER_OPTIONS,
    args: [...NATIVE_MINIMAP_BROWSER_OPTIONS.args, "--force-device-scale-factor=" + (profile.dpr ?? 1)],
  };
}
