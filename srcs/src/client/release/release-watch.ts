/** Static delivery recovery is demand-driven; healthy readers do no polling. */
import { resources } from "../resources/resource-provider";
import { applyPageDelivery, pageDeliveryRequiresReload } from "../reading/page-application.mjs";

type Current = {
  version: 1;
  pageVersion?: string;
  delivery?: { file: string; digest: string };
  gone?: boolean;
  redirect?: string;
};
type Delivery = {
  version: 1;
  pageVersion: string;
  runtime?: string;
  snapshot: { file: string; digest: string };
  resources: Record<string, string>;
  fonts?: { file: string; digest: string };
};
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const resourceUrl = (file: string, base: string) => {
  const url = new URL(file, base);
  if (url.origin !== location.origin || !/^content-shards\/[a-f0-9]{64}\.bin$/u.test(file))
    throw Error("页面交付资源地址无效");
  return url.href;
};
const payloadUrl = (file: string, digest: string, base: string) => {
  const match =
    /^(?:(?:content-shards|toc-ranges|search-seeds|reading-map|demo-assets)\/|(?:\.\.\/)*(?:_assets|symbol-assets)\/)([a-f0-9]{64})\.(?:bin|css|js)$/u.exec(
      file,
    );
  if (!match || match[1] !== digest) throw Error("页面依赖资源地址无效");
  const url = new URL(file, base);
  if (url.origin !== location.origin) throw Error("页面依赖资源来源无效");
  return url.href;
};
async function prepareResources(next: Delivery, signal: AbortSignal): Promise<void> {
  if (!next.resources || typeof next.resources !== "object" || Array.isArray(next.resources))
    throw Error("页面依赖清单无效");
  const entries = Object.entries(next.resources);
  const fontEntries: [string, string][] = [];
  if (next.fonts) {
    if (
      !hash(next.fonts.digest) ||
      !/^(?:\.\.\/)*_assets\/[a-f0-9]{64}\.bin$/u.test(next.fonts.file) ||
      !next.fonts.file.endsWith("/" + next.fonts.digest + ".bin")
    )
      throw Error("页面字体清单地址无效");
    const url = new URL(next.fonts.file, location.href);
    if (url.origin !== location.origin) throw Error("页面字体清单来源无效");
    const bytes = await resources.read({ url: url.href, digest: next.fonts.digest }, signal);
    const fonts = JSON.parse(new TextDecoder().decode(bytes));
    if (
      fonts.version !== 1 ||
      !fonts.resources ||
      typeof fonts.resources !== "object" ||
      Array.isArray(fonts.resources)
    )
      throw Error("页面字体清单无效");
    for (const [file, digest] of Object.entries(fonts.resources)) {
      if (!hash(digest) || !/^[a-f0-9]{64}\.(?:woff2|bin)$/u.test(file) || !file.startsWith(digest + "."))
        throw Error("页面字体资源无效");
      fontEntries.push([new URL(file, url).href, digest]);
    }
  }
  const requested = [
    ...entries.map(([file, digest]) => ({
      file,
      digest,
      url: () => payloadUrl(file, digest, location.href),
    })),
    ...fontEntries.map(([url, digest]) => ({ file: undefined, digest, url: () => url })),
  ];
  // A recovery transaction must not replace the readable generation while a
  // required immutable dependency is still missing. Bound transport admission;
  // the shared provider owns authentication, caching and request coalescing.
  let cursor = 0;
  const transaction = new AbortController(),
    active = AbortSignal.any([signal, transaction.signal]);
  try {
    await Promise.all(
      Array.from({ length: Math.min(4, requested.length) }, async () => {
        for (;;) {
          active.throwIfAborted();
          const entry = requested[cursor++];
          if (!entry) return;
          const { file, digest } = entry;
          if (!hash(digest)) throw Error("页面依赖摘要无效");
          if (file === next.snapshot.file) {
            if (digest !== next.snapshot.digest) throw Error("页面快照依赖不一致");
            continue; // Already authenticated and decoded by this transaction.
          }
          await resources.read({ url: entry.url(), digest }, active);
        }
      }),
    );
  } finally {
    transaction.abort();
  }
}
export function initReleaseWatch(): void {
  if (!/^https?:$/u.test(location.protocol)) return;
  const element = document.documentElement,
    pointer = element.dataset.pageCurrent;
  if (!pointer || !hash(element.dataset.pageVersion)) return;
  let pending: Promise<void> | undefined,
    reloading = false,
    baseline: string | undefined,
    checked: string | undefined,
    retryOnline = false;
  const lifetime = new AbortController();
  const content = document.getElementById("content-wrap");
  if (!content) return;
  const root = document.createElement("aside");
  root.id = "page-delivery-status";
  root.className = "reader-page-recovery";
  root.dataset.searchIgnore = "";
  root.setAttribute("aria-label", "页面更新");
  const line = document.createElement("div");
  line.className = "reader-page-recovery-line";
  const actions = document.createElement("div");
  actions.className = "reader-page-recovery-actions";
  const heading = document.createElement("span");
  heading.setAttribute("role", "status");
  const detail = document.createElement("div");
  detail.id = "page-delivery-detail";
  detail.className = "reader-page-recovery-detail";
  heading.setAttribute("aria-describedby", detail.id);
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "search-tool-button";
  retry.textContent = "重新检查本页";
  retry.addEventListener("click", () => {
    if (pending || reloading) return;
    checked = undefined;
    retryOnline = false;
    request(true);
  });
  const link = document.createElement("a");
  link.className = "search-tool-button";
  link.textContent = "打开新位置";
  link.hidden = true;
  actions.append(retry, link);
  line.append(heading, actions);
  root.append(line, detail);
  const notice = (title: string, description: string, href?: string) => {
    // Keep the controls mounted across retries so keyboard focus stays put.
    if (heading.textContent !== title) heading.textContent = title;
    if (detail.textContent !== description) detail.textContent = description;
    link.hidden = !href;
    if (href) link.href = href;
    else link.removeAttribute("href");
    if (!root.isConnected) content.prepend(root);
  };
  const busy = (checking: boolean) => {
    retry.setAttribute("aria-disabled", String(checking));
    retry.textContent = checking ? "正在检查…" : "重新检查本页";
  };
  const text = async (file: string, digest: string) =>
    new TextDecoder().decode(
      await resources.read({ url: resourceUrl(file, location.href), digest }, lifetime.signal),
    );
  const check = async (manual: boolean) => {
    const opened = element.dataset.pageVersion!;
    if (checked === opened || reloading) return;
    checked = opened;
    try {
      const response = await fetch(new URL(pointer, location.href), {
        cache: "no-cache",
        signal: lifetime.signal,
      });
      if (!response.ok) throw Error("页面更新信息暂不可用");
      const current = (await response.json()) as Current;
      if (current.version !== 1) throw Error("页面更新信息版本不兼容");
      if (current.gone) {
        let destination: string | undefined;
        if (typeof current.redirect === "string" && current.redirect.trim()) {
          const url = new URL(current.redirect, location.href);
          if (url.origin === location.origin && /^https?:$/u.test(url.protocol)) destination = url.href;
        }
        notice(destination ? "文档已迁移" : "文档已移除", "本页已载入的内容仍可阅读。", destination);
        return;
      }
      if (!hash(current.pageVersion) || !current.delivery || !hash(current.delivery.digest))
        throw Error("页面更新信息无效");
      if (current.pageVersion === opened) {
        notice("页面版本未变化", "部分资源暂时无法读取，可以回到原处重试。");
        return;
      }
      // A CDN can serve the new pointer before the new HTML. Restoring the
      // failed read on that same old HTML must not trigger a reload loop.
      const transition = opened + "/" + current.pageVersion;
      if (!manual && history.state?.airiPageRecovery === transition) {
        notice("新版页面尚未载入", "服务器仍在提供旧版页面。可以继续阅读，稍后重新检查本页。");
        return;
      }
      const next = JSON.parse(await text(current.delivery.file, current.delivery.digest)) as Delivery;
      if (
        next.version !== 1 ||
        next.pageVersion !== current.pageVersion ||
        !hash(next.snapshot?.digest) ||
        next.snapshot.digest !== next.pageVersion
      )
        throw Error("页面交付身份不一致");
      const afterHtml = await text(next.snapshot.file, next.snapshot.digest);
      const matchingRuntime = !next.runtime || next.runtime === element.dataset.pageRuntime;
      // The old canonical snapshot is needed only on this exceptional path.
      // If it has aged out, retain the workspace and perform a complete load.
      if (matchingRuntime)
        try {
          baseline ??= await text("content-shards/" + opened + ".bin", opened);
        } catch {}
      if (lifetime.signal.aborted || element.dataset.pageVersion !== opened) return;
      if (baseline && matchingRuntime && !pageDeliveryRequiresReload(baseline, afterHtml)) {
        // Resident patches still prepare their complete required closure before
        // changing live DOM. A new logical generation or runtime already needs
        // an ordinary navigation: its normal boot authenticates just the roots
        // and active reading window instead of prefetching every future pack.
        await prepareResources(next, lifetime.signal);
        if (lifetime.signal.aborted || element.dataset.pageVersion !== opened) return;
        const result = await applyPageDelivery({
          beforeHtml: baseline,
          afterHtml,
          url: location.href,
          from: opened,
          to: next.pageVersion,
          sourceMetaName: element.dataset.sourceDigestMeta,
          signal: lifetime.signal,
          isCurrent: () => element.dataset.pageVersion === opened,
        });
        if (result.applied) {
          element.dataset.pageVersion = next.pageVersion;
          baseline = afterHtml;
          root.remove();
          return;
        }
        if (
          ["active-reader", "reader-veto", "superseded"].includes("reason" in result ? result.reason : "")
        ) {
          notice("新版已准备好", "当前操作结束后，可以重新检查本页。");
          return;
        }
      }
      try {
        history.replaceState({ ...history.state, airiPageRecovery: transition }, "");
      } catch {
        if (!manual) {
          notice("新版已准备好", "请重新检查本页以载入新版。");
          return;
        }
      }
      (window as Window & { __airiWorkspace?: { freeze(): void } }).__airiWorkspace?.freeze();
      reloading = true;
      location.reload();
    } catch (error) {
      if (lifetime.signal.aborted) return;
      // A failed network attempt can resume when connectivity returns, never a
      // periodic timer or a successful check of an unchanged page.
      retryOnline = true;
      console.warn("[page delivery]", error);
      if (!navigator.onLine) notice("当前处于离线状态", "已载入的内容仍可阅读。网络恢复后会再次检查。");
      else notice("暂时无法检查页面更新", "已载入的内容仍可阅读。可以重新检查，或回到原处重试。");
    }
  };
  const request = (manual = false) => {
    if (!pending) {
      if (root.isConnected) busy(true);
      pending = check(manual).finally(() => {
        pending = undefined;
        if (root.isConnected && !reloading) busy(false);
      });
    }
  };
  addEventListener("airi:resource-unavailable", () => request(), { signal: lifetime.signal });
  addEventListener(
    "online",
    () => {
      if (retryOnline) {
        retryOnline = false;
        checked = undefined;
        request();
      }
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "pagehide",
    (event) => {
      if (!event.persisted) lifetime.abort();
    },
    { signal: lifetime.signal },
  );
}
