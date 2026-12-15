import { bootCopy } from "../shared/reader/boot-copy";
/**
 * 首屏超时的终止诊断。站点外壳（DocLayout.astro）与单文件外壳（render-doc.tsx）
 * 消费同一份 DOM，必须给出同一份判定，否则同一个慢文档会在两条产物里得到不同结论
 * —— 单文件产物曾把「合法地慢」报成「客户端初始化失败」。因此脚本只有这一份。
 *
 * 只在 HTML 已收齐且客户端从未接管时判定故障；其余情况记录慢载事件，继续显示阶段遥测。
 */
import { PUBLIC_CONFIG } from "../shared/public-config";
export const BOOT_TIMEOUT_SCRIPT = String.raw`(function () {
var checkingEntry = true;
function report(exhausted) {
  var root = document.documentElement;
  if (!root.classList.contains("is-booting") || root.classList.contains("boot-failed")) return;
  var boot = document.getElementById("boot-screen");
  if (boot && boot.hasAttribute("data-boot-presenting")) return;
  var output = document.getElementById("boot-output");
  var anchor = document.getElementById("boot-progress-line") || document.getElementById("boot-cursor-line");
  var live = document.getElementById("boot-live-message");
  var clientAttached = live && live.dataset.runtime === "client";
  var parserActive = document.readyState === "loading";
  var failed = !clientAttached && !parserActive && !checkingEntry;
  if (failed) {
    root.classList.add("boot-failed");
    root.classList.remove("has-region-scrollbars");
    root.dataset.initialVisualReady = "failed";
    if (window.__airiBootHeartbeat) window.clearInterval(window.__airiBootHeartbeat);
    delete window.__airiBootHeartbeat;
    if (live) { live.dataset.stage = ${JSON.stringify(bootCopy.clientFailed)}; live.textContent = ${JSON.stringify(bootCopy.clientFailed)}; }
    var progress = document.getElementById("boot-progress-stage");
    if (progress) progress.textContent = ${JSON.stringify(bootCopy.failed)};
    var bar = document.getElementById("boot-progress-bar");
    if (bar) bar.textContent = "—";
  }
  var lines = failed
    ? [exhausted ? ${JSON.stringify(bootCopy.clientFailed)} : ${JSON.stringify(bootCopy.timeout.replace("{s}", (PUBLIC_CONFIG.terminal.bootTimeoutMs / 1000).toFixed(1)))},
       live && live.dataset.errorResource ? ${JSON.stringify(bootCopy.resource)} + live.dataset.errorResource : ${JSON.stringify(bootCopy.unavailable)},
       ${JSON.stringify(bootCopy.timeoutRetry)}]
    : [${JSON.stringify(bootCopy.slow.replace("{s}", (PUBLIC_CONFIG.terminal.bootTimeoutMs / 1000).toFixed(1)))}];
  lines.forEach(function (text) {
    if (!output || !anchor) return;
    var line = document.createElement("code");
    line.className = "boot-output-line boot-output-detail";
    line.textContent = text;
    output.insertBefore(line, anchor);
  });
}
window.setTimeout(report, ${PUBLIC_CONFIG.terminal.bootTimeoutMs});
// A blocking script can fail *after* the timeout while the parser is still
// waiting for it. Give even a deferred reader's DOMContentLoaded handler its
// turn, then retry only the missing shared entry, including its companions.
document.addEventListener("DOMContentLoaded", function () {
  var live = document.getElementById("boot-live-message");
  if (live && live.dataset.runtime === "client") return;
  window.setTimeout(function () {
    checkingEntry = false;
    if (!live || live.dataset.runtime === "client") return;
    var link = document.head.querySelector("link[data-reader-entry-preload]");
    if (!link) return;
    var entry = Array.from(document.scripts).find(function (s) { return s.src === link.href; });
    if (!entry || !/^https?:$/.test(location.protocol)) return report(true);
    var url = new URL(entry.src);
    url.searchParams.set("reader-retry", "1");
    var script = document.createElement("script");
    Object.assign(script.dataset, entry.dataset);
    script.src = url.href;
    checkingEntry = true;
    script.onload = script.onerror = function () {
      checkingEntry = false;
      if (live.dataset.runtime === "client") return;
      live.dataset.errorResource = entry.src;
      report(true);
    };
    entry.replaceWith(script);
  }, 0);
}, { once: true });
})();`;
