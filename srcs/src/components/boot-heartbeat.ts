import { bootCopy } from "../shared/reader/boot-copy";
/**
 * Runs immediately after the SSR loader markup, before the large document body
 * has finished parsing. The main client adopts the same interval and clears it
 * after the first complete visual layout.
 */
import { PUBLIC_CONFIG } from "../shared/public-config";
import { readReleaseVersion } from "../client/release/release-version";
import { readerLayoutPreferencesScript } from "../shared/reader/reader-layout-preferences";
export const BOOT_HEARTBEAT_SCRIPT =
  readerLayoutPreferencesScript() +
  String.raw`(function () {
  // A z-index cannot cover native popovers. Hold the loader in the browser's
  // modal layer so keyboard focus and pointer input cannot reach the article
  // while its controllers are still being assembled.
  var boot = document.getElementById("boot-screen");
  var root = document.documentElement;
  if (boot && typeof boot.showModal === "function" && root.classList.contains("is-booting")) {
    var embedded = window.frameElement && window.frameElement.hasAttribute("data-reader-workspace-frame");
    var bootReveal;
    if (embedded) {
      bootReveal = window.setTimeout(function () {
        if (boot.isConnected && root.classList.contains("is-booting")) boot.show();
      }, 180);
    } else {
      boot.addEventListener("cancel", function (event) { event.preventDefault(); });
      boot.showModal();
    }
    var bootObserver = new MutationObserver(function () {
      if (root.classList.contains("is-booting")) return;
      bootObserver.disconnect();
      window.clearTimeout(bootReveal);
      if (boot.open) boot.close();
    });
    bootObserver.observe(root, { attributes: true, attributeFilter: ["class"] });
  }
  var watchModuleError = function (event) {
    if (event.target && event.target.tagName === "SCRIPT" && event.target.type === "module") {
      var live = document.getElementById("boot-live-message");
      if (live && event.target.src) live.dataset.errorResource = event.target.src;
    }
  };
  window.addEventListener("error", watchModuleError, true);
  window.addEventListener("airi:reader-ready", function () {
    window.removeEventListener("error", watchModuleError, true);
  }, { once: true });
  // Fix native scrollbar geometry before parsing the large article.
  document.documentElement.classList.add("has-region-scrollbars");
  function format(ms) {
    var total = Math.max(0, Math.floor(ms));
    var minutes = Math.floor(total / 60000);
    var seconds = Math.floor((total % 60000) / 1000);
    var millis = total % 1000;
    return String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0") + "." + String(millis).padStart(3, "0");
  }
  function tick() {
    var elapsed = document.getElementById("boot-elapsed");
    if (elapsed) elapsed.textContent = format(performance.now());
    var live = document.getElementById("boot-live-message");
    if (live) {
      var stage = live.dataset.stage || (document.readyState === "loading"
        ? ${JSON.stringify(bootCopy.parsing)}
        : ${JSON.stringify(bootCopy.reader)});
      live.textContent = stage;
    }
  }
  tick();
  window.__airiBootHeartbeat = window.setInterval(tick, ${PUBLIC_CONFIG.terminal.heartbeatMs});
  var version = document.getElementById("boot-version");
  if (version && version.dataset.releaseUrl) {
    window.__airiBootRelease = (${readReleaseVersion.toString()})(
      version.dataset.releaseUrl, version.dataset.releaseFallbackUrl
    ).then(function (value) {
      if (value) version.textContent = value;
      return value;
    });
  }
}());`;
