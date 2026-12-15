import { createHotContext } from "/@vite/client";
import { applyDevelopmentPage, applyDevelopmentUnits } from "/__compiler/dev-page-patch.mjs";

// Safe closed-unit updates retain the reader. Structural edits, active input
// and incompatible resources require an explicit generation transition.
const hot = createHotContext("/__compiler/client.mjs");
const failureText = (event) =>
  event.diagnostics?.length
    ? event.diagnostics
        .map((record) =>
          [
            `[${record.code}] ${record.message}`,
            record.file ? `${record.file}${record.line ? ":" + record.line : ""}` : null,
            record.hint,
          ]
            .filter(Boolean)
            .join("\n"),
        )
        .join("\n\n")
    : event.error;
let generation = document.querySelector('meta[name="compiler-dev-generation"]')?.content || null;
const unversioned = location.pathname.replace(/^[/]__compiler[/](?:g|d|s)[/][a-f0-9]{64}[/]/u, "/");
let searchDraft = location.pathname.match(/^[/]__compiler[/]d[/]([a-f0-9]{64})[/]/u)?.[1] ?? null;
let searchRequest = null;
function useDraftIndex(draft) {
  // A query can start synchronously in a reader event listener. Announce
  // the new index only after choosing the draft and retiring the old request.
  searchDraft = draft;
  searchRequest = null;
  window.dispatchEvent(new Event("compiler:search-changed"));
}
window.addEventListener("compiler:before-search", (event) => {
  if (!searchDraft) return;
  const own = searchDraft;
  searchRequest ??= fetch("/__compiler/search/" + own, { cache: "no-store" })
    .then(async (response) => {
      if (!response.ok) throw Error("search demand failed: " + response.status);
      const result = await response.json();
      if (searchRequest !== request) throw Error("search demand superseded");
      // Another collection's draft may have initiated this generation.
      // Resolve relative index paths from the reader's own page.
      return new URL("/__compiler/s/" + result.generation + unversioned, location.origin).href;
    })
    .catch((error) => {
      if (searchRequest === request) searchRequest = null;
      throw error;
    });
  const request = searchRequest;
  event.detail.waitUntil(request);
});
window.addEventListener("compiler:patch-committed", (event) => useDraftIndex(event.detail.to));
const autoReload = document.querySelector('meta[name="compiler-dev-auto-reload"]')?.content === "true";
let pointerActive = false,
  lastInteraction = 0,
  reloadTimer;
addEventListener(
  "pointerdown",
  () => {
    pointerActive = true;
    lastInteraction = performance.now();
  },
  true,
);
for (const type of ["pointerup", "pointercancel"])
  addEventListener(
    type,
    () => {
      pointerActive = false;
      lastInteraction = performance.now();
    },
    true,
  );
for (const type of ["keydown", "input", "wheel"])
  addEventListener(
    type,
    () => {
      lastInteraction = performance.now();
    },
    { capture: true, passive: true },
  );
const activeReader = () =>
  pointerActive ||
  performance.now() - lastInteraction < 500 ||
  !getSelection()?.isCollapsed ||
  document.activeElement?.matches(
    "iframe,input:not([readonly]):not([disabled]),textarea:not([readonly]):not([disabled]),select:not([disabled]),[contenteditable=true]",
  ) ||
  document.activeElement?.closest(".monaco-editor,.monaco-menu-container");
function reloadGeneration() {
  if (
    !window.dispatchEvent(
      new CustomEvent("compiler:before-reload", {
        cancelable: true,
        detail: { from: generation, to: pending },
      }),
    )
  )
    return;
  window.__airiWorkspace?.save();
  const target = new URL(pendingUrl ?? location.href);
  if (!pendingUrl) target.pathname = target.pathname.replace(/^\/__compiler\/(?:g|d|s)\/[a-f0-9]{64}\//, "/");
  location.replace(target.href);
}
function scheduleReload() {
  if (!autoReload) return;
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    if (!pending || pending === generation) return;
    if (activeReader()) {
      show("新版本已准备，当前操作结束后可载入。", true);
      scheduleReload();
      return;
    }
    reloadGeneration();
  }, 550);
}
let pending = null,
  pendingUrl = null,
  baselineHtml = null,
  nativeBaseline = false,
  revision = 0,
  updateController = null,
  banner;
const show = (message, reload = false) => {
  banner ??= Object.assign(document.createElement("aside"), { id: "compiler-dev-notice" });
  banner.style.cssText =
    "position:fixed;z-index:2147483647;bottom:12px;right:12px;max-width:40rem;background:#18202b;color:white;padding:10px 14px;border:1px solid #8398ae;border-radius:8px;font:13px system-ui;white-space:pre-wrap;max-height:50vh;overflow:auto";
  banner.replaceChildren(document.createTextNode(message + " "));
  banner.setAttribute("role", "status");
  if (reload) {
    const button = Object.assign(document.createElement("button"), { textContent: "载入新版本" });
    button.addEventListener("click", reloadGeneration);
    banner.append(button);
  }
  document.body.append(banner);
};
async function receiveDraft(event) {
  // The server admits the decoded file name. Keep the original URL for
  // navigation, including encoded punctuation, the query and the reading anchor.
  const file = decodeURIComponent(unversioned);
  const draft = event.drafts.find((value) => file.endsWith("/" + value.relative));
  if (!draft || draft.generation === generation) {
    // The displayed page can be unchanged while another page contributing
    // to the collection or site index was edited.
    if (draft || event.base === generation) useDraftIndex(draft?.generation ?? event.drafts[0]?.generation);
    return;
  }
  const target = new URL(location.href);
  target.pathname = "/__compiler/d/" + draft.generation + unversioned;
  const url = target.href;
  const current = ++revision;
  updateController?.abort();
  updateController = new AbortController();
  const signal = updateController.signal;
  pending = draft.generation;
  pendingUrl = url;
  show("正在按需生成当前页面的变化单元；其他页面保持待生产。");
  try {
    const unitsResponse = await fetch("/__compiler/units/" + draft.generation + "?from=" + generation, {
      signal,
      cache: "no-store",
    });
    if (!unitsResponse.ok) throw Error("变化单元生成失败：" + unitsResponse.status);
    const unitPatch = await unitsResponse.json();
    if (unitPatch.eligible) {
      const applied = await applyDevelopmentUnits({
        patch: unitPatch,
        signal,
        isCurrent: () => current === revision,
      });
      if (current !== revision) return;
      if (applied.applied) {
        nativeBaseline = true;
        baselineHtml = null;
        generation = draft.generation;
        banner?.remove();
        show("变化单元已直接更新；搜索与阅读地图按需更新。");
        return;
      }
      if (
        applied.reason === "active-reader" ||
        applied.reason === "reader-veto" ||
        applied.reason.includes("superseded")
      ) {
        show("新内容已准备，当前操作期间保持原文（" + applied.reason + "）。", true);
        return;
      }
    }
    if (nativeBaseline) {
      show("当前编辑需要更新较大的结构范围，请载入新版本。", true);
      return;
    }
    baselineHtml ??= await (await fetch(location.href, { signal, cache: "no-store" })).text();
    const response = await fetch(url, { signal, cache: "no-store" });
    if (!response.ok) throw Error("页面生成失败：" + response.status);
    const afterHtml = await response.text();
    const result = await applyDevelopmentPage({
      beforeHtml: baselineHtml,
      afterHtml,
      url,
      from: generation,
      to: draft.generation,
      isCurrent: () => current === revision,
      signal,
    });
    if (current !== revision) return;
    if (result.applied) {
      baselineHtml = afterHtml;
      generation = draft.generation;
      banner?.remove();
      show("当前页面已局部更新；跨文档搜索将在使用时生成当前代际索引。");
    } else
      show("新页面已准备。结构变化或当前操作不适合自动替换（" + result.reason + "），请载入新版本。", true);
  } catch (error) {
    if (!signal.aborted) show("按需生产失败，保留上一有效页面：" + error.message, true);
  }
}
hot.on("compiler:update", (event) => {
  if (event.type === "draft") {
    void receiveDraft(event);
    return;
  }
  if (event.type === "failure" || event.type === "watch-error")
    return show("编译失败，仍显示已提交版本：\n" + failureText(event));
  if (event.type !== "commit") return;
  revision++;
  updateController?.abort();
  pendingUrl = null;
  if (event.to === generation) {
    banner?.remove();
    return;
  }
  pending = event.to;
  if (event.from !== generation) {
    show("编译版本基线已变化，新版本已就绪。当前页面与编辑状态保持不变。", true);
    scheduleReload();
    return;
  }
  show("新版本已编译。当前搜索、滚动及未保存编辑保持不变。", true);
  scheduleReload();
});
hot.on("vite:ws:disconnect", () => show("开发连接已断开，当前页面保持可用。"));
hot.on("vite:ws:connect", () => {
  void fetch("/__compiler/status", { cache: "no-store" })
    .then((response) => response.json())
    .then((status) => {
      if (status.error) show("编译失败，仍显示已提交版本：\n" + failureText(status));
      else if (status.drafts?.length) {
        if (status.drafts.some((draft) => draft.generation === generation)) banner?.remove();
        void receiveDraft({ drafts: status.drafts, base: status.generation });
      } else if (status.generation && status.generation !== generation) {
        pending = status.generation;
        show("检测到不同编译代次，请显式载入新版本。", true);
        scheduleReload();
      } else banner?.remove();
    })
    .catch(() => show("无法核对编译代次，当前页面保持可用。"));
});
