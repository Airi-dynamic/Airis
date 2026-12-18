import { prepareDocumentVisualLayouts } from "../layout/document-visual-layout";
import {
  rememberShardFolds,
  copyShardFolds,
  forgetShardFolds,
  settleShardFolds,
  isMountedFoldToggle,
} from "./shard-fold-state";
import { peekInlineContent, readInlineContent } from "./inline-content";
import { waitForDslLayout } from "../../dsl/dsl-lifecycle";
import { containsLayoutOwner } from "../layout/layout-participants";
import {
  measureVirtualBox,
  stableVirtualBox,
  virtualBoxIsMeasurable,
  seedVirtualChild,
  holdVirtualBox,
  applyVirtualBox,
  releaseVirtualBox,
} from "../../virtual/virtual-box";
import { applyPreparedReadingGeometry } from "../layout/reading-surface-layout";
import { primeHeadingContainment } from "../layout/heading-containment";
import { releaseEmptySection, reserveEmptySections } from "../layout/empty-section";
import { activeReadingSurface } from "../../reader/reader-surface";
import { createViewportIndex } from "../../virtual/viewport-index";
import { readerGeometry, readerLayoutChangesGeometry } from "../layout/reader-geometry";
import { bindDocumentEdgeNavigation } from "../../reader/navigation/reader-edge-navigation";
import { captureReadingAnchor, restoreReadingAnchor, retainReadingAnchor } from "../reading-anchor";
import { visibleViewportBounds } from "../layout/visible-viewport";
/**
 * 正文分片的客户端水合：把 render/content/prepare-content-shards.mjs 留下的占位符
 * 按可见性换进换出，让常驻 DOM 与视口成正比而不是与文档成正比。
 *
 * 已缓存载荷保持同步物化；尚未预取的目标通过 airi:materialize 的 waitUntil
 * 等待该分片，不能把一次暂时的缓存未命中当作整篇搜索种子失效。
 *
 * 不可变文本与 DOM 分离：已准备文本支持同步恢复，未读取目标通过 waitUntil
 * 按需获取。空闲预取只覆盖焦点附近的固定窗口，不随全文分片数量增长。
 */
import { peekShardContent, prepareShardContents, readShardContent } from "./shard-content";
import { payloadPackReference } from "../../../shared/wire/payload-pack.mjs";
import { PUBLIC_CONFIG } from "../../../shared/public-config";
import { placeShardContent } from "../../../shared/wire/shard-placement.mjs";
import { virtualEvictionQueue } from "../../virtual/virtual-eviction";
import {
  snapshotWindowVisibility,
  restoreWindowVisibility,
  forgetWindowVisibility,
} from "./shard-search-visibility";
import { shardOwns, forgetShardOwners } from "./shard-owners";
import { windowPrefetch } from "../../virtual/window-prefetch";
import {
  configureReaderNavigation,
  type PreparedReadingTarget,
  type ReadingTargetOptions,
} from "./section-folds";
import { LogicalAddresses } from "../../logical/logical-addresses";
import { logicalDocumentFromPage } from "../../logical/logical-document";
import type { ReaderFoldWorkspace } from "../../reader/reader-fold-workspace";
import {
  observeReadingExperience,
  visibleReadingPlaceholder,
  visibleReadingLayouts,
} from "../reading-experience";
import { configureDocumentScrub, documentScrollMaximum, documentScrollPosition } from "../document-scroll";

/** 与 review-windows.ts 同一组常数：搜索/锚点物化后短暂免疫卸载。 */
const PIN_MS = 5000;
/* Decoded text is prepared ahead of DOM. Keep the stationary DOM band small;
   scrolling extends its leading edge by the distance expected in 180ms. The
   separate eviction band preserves focus/selection and quick reversals. */
const MATERIALIZE_VIEWPORTS = 1.25;
const SCROLL_LOOKAHEAD_MS = 180;
const SCROLL_IDLE_MS = 120;
const MAX_LOOKAHEAD_VIEWPORTS = 3;
const EVICT_VIEWPORTS = 9;
const PREFETCH_CONCURRENCY = 4;
const PREFETCH_RADIUS = 8;
const BLOG_WARM_MAX_SHARDS = 32;
const BLOG_WARM_MAX_PACKS = 4;
/** 一次任务里最多花在物化上的毫秒数，剩下的分片下一帧接着换。
    取 8ms：留给同一帧里的样式重算与绘制约半个 60Hz 帧预算。 */
const DRAIN_BUDGET_MS = 8;
/** Speculate on immutable text immediately; this does not parse source DOM. */
const PREFETCH_DELAY_MS = 0;

const idle = (fn: () => void): (() => void) => {
  if (typeof requestIdleCallback === "function") {
    const id = requestIdleCallback(() => fn(), { timeout: 1000 });
    return () => cancelIdleCallback(id);
  }
  const id = setTimeout(fn, 0);
  return () => clearTimeout(id);
};

/**
 * 降级闸：全部物化并从此不再卸载。
 *
 * 搜索一旦丢弃种子索引（DomCorpus.discardSource），语料就改由 DomCorpus.collect()
 * 从 this.article 现场投影。此时未物化的分片根本不在 DOM 里，整篇会静默缩成
 * 「已物化的那几屏」——读者搜不到明明存在的词，而且没有任何报错。
 * 所以那条回退路径必须先把正文补齐；补齐后也不能再卸载，否则投影拿到的 Text
 * 节点会随卸载失去 isConnected，range() 只能返回 null。
 * 代价是内存回到分片之前的水位，但这条路径在分片之前本来就是那个水位，
 * 属于「退回旧行为」而不是新的退步。
 *
 * 这个「旧水位」只在中小页上成立：分片之后的常驻 DOM 与视口成正比，而补齐是
 * 与文档成正比，两者只在文档小到当初本来就不必分片时才重合。巨页上这条闸是
 * 不可逆的重伤，所以先过 contentShardsPinnable —— 判据是构建期自己的巨页门槛。
 */
let pinAll: (() => Promise<void>) | null = null;

/** 外置种子暂不可用时保留重试入口，避免为一次搜索常驻整篇正文。 */
export function contentShardsPinnable(
  seed: HTMLElement | null = document.getElementById("airi-page-search"),
): boolean {
  if (document.getElementById("content-wrap")?.querySelector("article")?.hasAttribute("data-logical-window"))
    return false;
  if (!seed) return true;
  if (seed.hasAttribute("data-seed-file")) return false;
  return Number(seed.getAttribute("data-bytes") ?? 0) <= PUBLIC_CONFIG.reader.search.warmMaxSeedBytes;
}

export const pinAllContentShards = (): Promise<void> => pinAll?.() ?? Promise.resolve();

export interface ContentShards {
  /** Actual source demand in the existing near reading band; never mirror work. */
  readingPending?(): boolean;
  /** A logical window owns positioning and prepares its visible geometry.
   * The shell must not repeat legacy hash scrolling after that commit. */
  readingWindow?: { ready(): boolean };
  foldWorkspace?: ReaderFoldWorkspace;
  prepareOwner?(
    id: string,
    signal: AbortSignal,
    options?: ReadingTargetOptions,
  ): Promise<PreparedReadingTarget | null>;
  /** 让某个 id 真正出现在 DOM 里；未分片的页面等价于 getElementById。 */
  revealOwner(id: string, signal?: AbortSignal): Promise<HTMLElement | null>;
  /**
   * 物化当前视口附近的分片。IntersectionObserver 的回调是异步投递的，而首批
   * 分片的字节还没到手，光靠观察器首帧只会画出一排空占位。首屏视觉提交之前
   * 传入目标时准备目的区域；未传入目标时准备当前视口。
   */
  warmViewport(target?: Element | null, signal?: AbortSignal, scope?: "visible" | "nearby"): Promise<void>;
  dispose(): void;
}

/** 未分片页面的空实现：调用方不需要区分两种产物。 */
const PASSTHROUGH: ContentShards = {
  revealOwner: (id) => Promise.resolve(document.getElementById(id)),
  warmViewport: () => Promise.resolve(),
  dispose: () => {},
};

function keyboardEntry(root: HTMLElement) {
  if (root.childNodes.length) return;
  root.dataset.shardKeyboardEntry = "1";
  root.tabIndex = 0;
  root.setAttribute("aria-label", "继续阅读，载入正文");
}

export function initContentShards(contentWrap: HTMLElement, packedArticle?: HTMLElement): ContentShards {
  const roots = [...contentWrap.querySelectorAll<HTMLElement>("[data-shard]")];
  // The first viewport read flushes style for the entire article. Install
  // keyboard stops and heading containment together before any geometry read.
  roots.forEach(keyboardEntry);
  if (packedArticle) {
    reserveEmptySections(packedArticle);
    primeHeadingContainment(packedArticle);
  }
  applyPreparedReadingGeometry(contentWrap);
  const trace = new URL(location.href).searchParams.has("reader-timing");
  if (!roots.length) {
    if (trace)
      observeReadingExperience({
        sample: () =>
          activeReadingSurface() === "document" && !document.documentElement.classList.contains("is-booting")
            ? { position: documentScrollPosition(), gaps: [], preparation: null }
            : null,
      });
    configureReaderNavigation(PASSTHROUGH);
    return PASSTHROUGH;
  }

  const pinned = new WeakMap<HTMLElement, number>();
  const held = new WeakSet<HTMLElement>();
  const reservations = new WeakMap<HTMLElement, number>();
  const offscreen = new WeakSet<HTMLElement>();
  const lifetime = new AbortController();
  let addressLifetime = new AbortController();
  lifetime.signal.addEventListener("abort", () => addressLifetime.abort(), { once: true });
  let ownerMarker = document.getElementById("airi-content-addresses");
  let logicalMarker = document.getElementById("airi-logical-document");
  let logicalDocument = logicalDocumentFromPage();
  if (logicalDocument && logicalDocument.manifest.shards !== roots.length)
    throw Error("逻辑文档分片与页面版本不一致");
  let ownerAddresses: LogicalAddresses | null = null;
  if (ownerMarker) {
    const wire = JSON.parse(ownerMarker.textContent ?? "{}");
    if (wire.version !== 1 || wire.shards !== roots.length) throw Error("正文地址目录与页面版本不一致");
    ownerAddresses = new LogicalAddresses(wire.index, ownerMarker.dataset.compilerBase ?? document.baseURI);
  }
  /** 分片在文档序里的位置，供预取从读者所在处向外扩散。 */
  const indexOf = new Map<HTMLElement, number>(roots.map((root, index) => [root, index]));
  /** 读者最近触到的分片序号，供几何扫描和有界预取复用。 */
  let focusIndex = 0;
  let trackMounted = (_root: HTMLElement) => {};
  let releaseMounted = (_root: HTMLElement) => {};
  let readingDemand = false;
  let updateReadingDemand = () => {};
  const viewportIndex = createViewportIndex(roots);
  // Demand is internal to the reader. Moving the viewport should not
  // invalidate a shard's element just to change its ownership.
  const demanded = new WeakSet<HTMLElement>();
  const pendingLayouts = new Map<HTMLElement, { controller: AbortController; release: () => void }>();
  const releaseLayout = (root: HTMLElement) => {
    const entry = pendingLayouts.get(root);
    if (entry) {
      entry.controller.abort();
      entry.release();
      pendingLayouts.delete(root);
      updateReadingDemand();
    }
  };
  lifetime.signal.addEventListener(
    "abort",
    () => {
      for (const root of pendingLayouts.keys()) releaseLayout(root);
    },
    { once: true },
  );
  const hasPreparedGeometry =
    !!document.getElementById("reading-layout-seed") ||
    (!!document.getElementById("reading-map-manifest") &&
      !document.getElementById("reading-map-manifest")?.dataset.nativeRender?.match(/^[123]$/u));
  // Observe only mounted shards. Keep the last laid-out size before native
  // content-visibility replaces descendants with their intrinsic fallback.
  const measuredObserver = hasPreparedGeometry
    ? new ResizeObserver((entries) => {
        if (lifetime.signal.aborted) return;
        for (const entry of entries) {
          const root = entry.target as HTMLElement;
          if (root.childNodes.length && virtualBoxIsMeasurable(root)) measureVirtualBox(root);
        }
      })
    : null;

  /* 折叠态只存在 DOM 里（section-folds.ts 直接读写 details.open 与折叠宿主的 hidden），
     清空分片等于把读者手动展开/收起的结果退回构建期状态。
     卸载前按文档序快照，物化后按同一顺序回放；节点数不一致就放弃回放，
     宁可回到构建态也不要错位套用。 */
  // Keyed by root: a development patch may renumber positional shard ids.
  /** 查看已解码的正文，保持检查读取优先级时不需要构造 HTML。 */
  const peekBody = (root: HTMLElement): string | null => {
    const inline = root.nextElementSibling;
    // CLI 单文件模式没有旁挂文件的落脚点，载荷是紧邻的 JSON script。
    if (inline?.matches("[data-window-content]")) return peekInlineContent(inline);
    const digest = root.dataset.shardDigest;
    return digest ? peekShardContent(digest) : null;
  };

  const materialize = (root: HTMLElement, pin: boolean, signal?: AbortSignal) => {
    if (lifetime.signal.aborted || signal?.aborted || !root.isConnected || !indexOf.has(root)) return;
    if (!pin && activeReadingSurface() !== "document") return;
    if (pin) pinned.set(root, performance.now() + PIN_MS);
    if (offscreen.has(root)) eviction.request(root);
    if (root.childNodes.length) return;
    const text = peekBody(root);
    if (text === null) {
      if (pin || signal || degraded) return fetchShard(root, pin, true, signal);
      return;
    }
    clearUnreachable(root);
    releaseEmptySection(root.parentElement);
    releaseVirtualBox(root);
    root.innerHTML = placeShardContent(text, root.dataset.shardPlacement);
    copyShardFolds(root);
    restoreWindowVisibility(root);
    settleShardFolds(root);
    if (hasPreparedGeometry) seedVirtualChild(root);
    // 估算高度必须让位给真实高度，否则占位值会把内容顶出一段空白。
    root.style.minHeight = "0";
    // Measured presentation seeds stay authoritative during asynchronous DSL
    // hydration; an intermediate empty chart must not shrink the document.
    const held =
      hasPreparedGeometry && containsLayoutOwner(root)
        ? { controller: new AbortController(), release: holdVirtualBox(root) }
        : null;
    if (held) pendingLayouts.set(root, held);
    trackMounted(root);
    contentWrap.dispatchEvent(new CustomEvent("airi:content-materialized", { detail: { root } }));
    if (held)
      void waitForDslLayout(root, 10000, { signal: held.controller.signal })
        .catch((error) => {
          if (!held.controller.signal.aborted) console.warn("[shard layout]", error);
        })
        .finally(() => {
          if (pendingLayouts.get(root) === held) releaseLayout(root);
        });
  };

  // Passive viewport visits do not repeatedly fetch a failed resource. Keep its
  // immutable URL so an explicit navigation or retry can recover without reload.
  const unreachable = new Map<HTMLElement, HTMLElement>();
  let retryOnSight = new WeakSet<HTMLElement>();
  const retrying = new Set<HTMLElement>();
  const retryBody = (root: HTMLElement) => {
    const button = unreachable.get(root)?.querySelector("button");
    if (!button || retrying.has(root)) return;
    retryOnSight.delete(root);
    retrying.add(root);
    button.setAttribute("aria-disabled", "true");
    void fetchShard(root, true).finally(() => {
      button.removeAttribute("aria-disabled");
      retrying.delete(root);
      queueViewport();
    });
  };
  let offlineNotice: HTMLElement | null = null;
  const clearUnreachable = (root: HTMLElement) => {
    delete root.dataset.shardUnreachable;
    delete root.dataset.shardError;
    const gap = unreachable.get(root);
    if (gap?.contains(document.activeElement)) {
      queueMicrotask(() => {
        if (document.activeElement === document.body && root.isConnected && root.childNodes.length)
          root.focus({ preventScroll: true });
      });
    }
    gap?.remove();
    retryOnSight.delete(root);
    unreachable.delete(root);
    if (!unreachable.size) {
      offlineNotice?.remove();
      offlineNotice = null;
    }
  };
  const explainUnreachable = (root: HTMLElement, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error ?? "正文资源读取失败");
    root.dataset.shardError = message;
    console.warn("[正文分片读取失败]", {
      id: root.id,
      file: root.dataset.shardFile,
      digest: root.dataset.shardDigest,
      message,
      error,
    });
    if (root.dataset.shardUnreachable) {
      const gap = unreachable.get(root);
      if (gap) gap.title = message;
      return;
    }
    releaseEmptySection(root.parentElement);
    root.dataset.shardUnreachable = "1";
    root.style.minHeight = "0";
    const gap = document.createElement("p");
    gap.className = "shard-unreachable";
    gap.title = message;
    gap.dataset.searchIgnore = "";
    gap.append("此段正文暂未载入。 ");
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "search-tool-button";
    retry.textContent = "重试正文";
    retry.onclick = () => retryBody(root);
    gap.append(retry);
    unreachable.set(root, gap);
    // Keep a single-file article's inline payload adjacent to its owner.
    const sibling = root.nextElementSibling;
    (sibling?.matches("[data-window-content]") ? sibling : root).after(gap);
    updateReadingDemand();
    if (offlineNotice) return;
    const notice = document.createElement("p");
    notice.className = "reader-notice content-shard-offline";
    notice.dataset.searchIgnore = "";
    notice.setAttribute("role", "status");
    notice.textContent =
      location.protocol === "file:"
        ? "部分正文暂时无法加载。请确认 HTML 同目录下的资源文件已完整复制，再点击对应段落的重试按钮。如果需要只复制一个 HTML 文件，请使用 CLI 导出单文件文档。"
        : "部分正文暂时无法加载。恢复连接后会重试可见段落。也可以点击段落旁的重试按钮。";
    offlineNotice = notice;
    roots[0].before(notice);
  };

  const fetchShard = (root: HTMLElement, pin: boolean, mount = true, requestSignal = lifetime.signal) => {
    const signal =
      requestSignal === lifetime.signal ? requestSignal : AbortSignal.any([requestSignal, lifetime.signal]);
    if (signal.aborted) return Promise.resolve();
    // A late failure from a previous viewport or idle prefetch must leave
    // its placeholder usable on the next visit. Explicit preparation waits
    // for a named target even when it lies outside the current viewport.
    const needsContent = () => pin || !mount || demanded.has(root);
    const inline = root.nextElementSibling;
    if (inline?.matches("[data-window-content]"))
      return readInlineContent(inline, signal)
        .then(() => {
          if (signal.aborted || !root.isConnected || root.nextElementSibling !== inline) return;
          if (mount) {
            clearUnreachable(root);
            if (pin || demanded.has(root)) installAvailable(root, pin);
          }
        })
        .catch((error) => {
          if (!signal.aborted && root.isConnected && root.nextElementSibling === inline && needsContent())
            explainUnreachable(root, error);
        });
    const file = root.dataset.shardFile,
      digest = root.dataset.shardDigest;
    if (!file || !digest) return Promise.resolve();
    if (peekShardContent(digest) !== null) {
      if (mount && needsContent()) installAvailable(root, pin);
      return Promise.resolve();
    }
    if (root.dataset.shardUnreachable && !pin) return Promise.resolve();
    // Immutable preparation already shares independent subscriptions. A
    // document-lifetime wrapper here would keep a cancelled navigation alive.
    const url = new URL(file, location.href).href;
    const job = readShardContent(url, digest, signal).then(
      () => null,
      (error) => ({ error }),
    );
    return job.then((failure) => {
      if (signal.aborted || !root.isConnected || root.dataset.shardDigest !== digest) return;
      if (peekShardContent(digest) !== null) {
        if (mount) {
          clearUnreachable(root);
          if (pin || demanded.has(root)) installAvailable(root, pin);
        }
      } else if (needsContent())
        explainUnreachable(root, failure?.error ?? Error("正文载荷尚未准备完成，请重试"));
    });
  };

  configureDocumentScrub((position, signal) => {
    const { top, content } = readerGeometry();
    const band = (target: number) =>
      viewportIndex.range(target - scrollY + top, target - scrollY + content.bottom);
    const leading = band(position).find(
      ({ top: start, bottom }) => start <= position + top && bottom > position + top,
    );
    const fraction = leading ? (position + top - leading.top) / leading.height : 0;
    const attempted = new Set<HTMLElement>();
    const prepare = (target: number): number | Promise<number> => {
      signal.throwIfAborted();
      const missing = band(target)
        .filter(({ width, height }) => width > 0 && height > 0)
        .map(({ element }) => element)
        .filter((root) => !root.childNodes.length && !attempted.has(root))
        .slice(0, PREFETCH_CONCURRENCY);
      if (!missing.length) return target;
      for (const root of missing) attempted.add(root);
      const install = () => {
        signal.throwIfAborted();
        for (const root of missing) materialize(root, false);
        viewportIndex.invalidate();
        if (!leading?.element.isConnected) return prepare(target);
        const box = leading.element.getBoundingClientRect();
        return prepare(scrollY + box.top + fraction * box.height - top);
      };
      const cold = missing.filter((root) => peekBody(root) === null);
      return cold.length
        ? Promise.all(cold.map((root) => fetchShard(root, false, false, signal))).then(install)
        : install();
    };
    return prepare(position);
  }, lifetime.signal);

  // A viewport subscriber leaves with its reading band. Explicit navigation,
  // retries and bounded prefetch can keep the same shared immutable read alive.
  const viewportReads = new Map<HTMLElement, AbortController>();
  const fetchViewportShard = (root: HTMLElement) => {
    if (viewportReads.has(root) || root.dataset.shardUnreachable) return;
    if (
      !(root.dataset.shardFile && root.dataset.shardDigest) &&
      !root.nextElementSibling?.matches("[data-window-content]")
    )
      return;
    const controller = new AbortController();
    viewportReads.set(root, controller);
    const finish = () => {
      if (viewportReads.get(root) !== controller) return;
      viewportReads.delete(root);
      queueViewport();
    };
    void fetchShard(root, false, true, controller.signal).then(finish, finish);
  };
  const retireViewportRead = (root: HTMLElement) => {
    const read = viewportReads.get(root);
    if (!read) return;
    viewportReads.delete(root);
    demanded.delete(root);
    read.abort();
  };

  /* A development patch may insert, remove, reorder or renumber roots. Adopt
     the committed document order before pinning the replaced roots. */
  const adoptPatch = (detail: { roots: HTMLElement[]; updated?: HTMLElement[] }) => {
    for (const body of contentWrap.querySelectorAll<HTMLElement>("[data-reader-reserved-size]"))
      releaseEmptySection(body);
    // Editor patches currently carry their own live ownership attributes.
    // A previous immutable generation must never route into the new ordering.
    addressLifetime.abort();
    addressLifetime = new AbortController();
    const nextLogicalMarker = document.getElementById("airi-logical-document"),
      nextOwnerMarker = document.getElementById("airi-content-addresses");
    // A replaced marker belongs to the accepted new generation. A retained
    // marker on an older unit patch cannot certify its new shard ordering.
    logicalDocument =
      nextLogicalMarker && nextLogicalMarker !== logicalMarker ? logicalDocumentFromPage() : null;
    logicalMarker = nextLogicalMarker;
    ownerAddresses = null;
    const next = [...contentWrap.querySelectorAll<HTMLElement>("[data-shard]")];
    if (logicalDocument && logicalDocument.manifest.shards !== next.length)
      throw Error("逻辑文档分片与提交版本不一致");
    if (nextOwnerMarker && nextOwnerMarker !== ownerMarker) {
      const wire = JSON.parse(nextOwnerMarker.textContent ?? "{}");
      if (wire.version !== 1 || wire.shards !== next.length) throw Error("正文地址目录与提交版本不一致");
      ownerAddresses = new LogicalAddresses(
        wire.index,
        nextOwnerMarker.dataset.compilerBase ?? document.baseURI,
      );
    }
    ownerMarker = nextOwnerMarker;
    const live = new Set(next);
    for (const root of roots)
      if (!live.has(root)) {
        nearObserver.unobserve(root);
        observedNear.delete(root);
        retireViewportRead(root);
        releaseMounted(root);
        eviction.forget(root);
        clearUnreachable(root);
      }
    const fresh = next.filter((root) => !indexOf.has(root));
    roots.splice(0, roots.length, ...next);
    indexOf.clear();
    roots.forEach((root, index) => indexOf.set(root, index));
    for (const root of [...detail.roots, ...(detail.updated ?? [])]) {
      retireViewportRead(root);
      forgetShardOwners(root);
      forgetWindowVisibility(root);
    }
    fresh.forEach(adopt);
    viewportIndex.invalidate(true);
    queueViewport();
    prefetch.stop();
    prefetch = createPrefetch();
    if (prefetchStarted) prefetch.start();
    focus(Math.min(focusIndex, roots.length - 1));
  };
  addEventListener(
    "compiler:patch-committed",
    (event) => {
      const detail = (event as CustomEvent<{ roots: HTMLElement[]; updated?: HTMLElement[] }>).detail;
      adoptPatch(detail);
      for (const root of detail.roots) {
        if (!indexOf.has(root)) continue;
        forgetShardFolds(root);
        clearUnreachable(root);
        pinned.set(root, performance.now() + PIN_MS);
      }
    },
    { signal: lifetime.signal },
  );

  let prefetchStarted = false;
  const createPrefetch = () =>
    windowPrefetch({
      size: roots.length,
      radius: PREFETCH_RADIUS,
      concurrency: PREFETCH_CONCURRENCY,
      available: (index) => {
        const inline = roots[index].nextElementSibling;
        if (inline?.matches("[data-window-content]"))
          return viewportIndex.isHidden(roots[index]) || peekInlineContent(inline) !== null;
        const digest = roots[index].dataset.shardDigest;
        return viewportIndex.isHidden(roots[index]) || !digest || peekShardContent(digest) !== null;
      },
      load: (index, signal) => fetchShard(roots[index], false, true, signal),
      schedule: idle,
    });
  let prefetch = createPrefetch();
  const focus = (index: number) => {
    focusIndex = index;
    prefetch.focus(index);
  };

  /** 降级后为 true：正文必须保持完整，卸载一律停止（见 pinAllContentShards）。 */
  let degraded = false;
  const eviction = virtualEvictionQueue({
    eligible: (root) => {
      if (activeReadingSurface() !== "document" || degraded || !offscreen.has(root) || demanded.has(root))
        return false;
      // An observer entry describes an earlier frame. An explicit jump can
      // bring a queued shard into the reading band before eviction runs.
      const rect = root.getBoundingClientRect(),
        margin = innerHeight * EVICT_VIEWPORTS;
      return (!rect.width && !rect.height) || rect.bottom < -margin || rect.top > innerHeight + margin;
    },
    pinnedUntil: (root) =>
      held.has(root) || reservations.has(root) ? Number.POSITIVE_INFINITY : (pinned.get(root) ?? 0),
    evict: (roots) => {
      // Batch all geometry reads before DOM writes to avoid repeated layout.
      const boxes = hasPreparedGeometry ? roots.map(stableVirtualBox) : null;
      const heights = boxes
        ? boxes.map((box) => box.height)
        : roots.map((root) => root.getBoundingClientRect().height);
      roots.forEach((root, index) => {
        contentWrap.dispatchEvent(new CustomEvent("airi:content-evicting", { detail: { root } }));
        snapshotWindowVisibility(root);
        rememberShardFolds(root);
        releaseLayout(root);
        if (boxes) applyVirtualBox(root, boxes[index]);
        else root.style.minHeight = `${heights[index]}px`;
        root.replaceChildren();
        releaseMounted(root);
        contentWrap.dispatchEvent(new CustomEvent("airi:content-evicted", { detail: { root } }));
      });
    },
  });

  /* 待物化 / 待卸载队列。分开攒是为了让卸载能「先整批量高度、再整批清空」：
     原先在同一个循环里对每个分片交替 getBoundingClientRect() 与 replaceChildren()，
     读写互相打断，每个元素各触发一次强制同步布局。 */
  const wanted: HTMLElement[] = [];
  const queued = new Set<HTMLElement>();
  const enqueue = (root: HTMLElement) => {
    if (queued.has(root)) return;
    queued.add(root);
    wanted.push(root);
  };
  const visibleRoots = new Set<HTMLElement>();
  function installAvailable(root: HTMLElement, pin: boolean) {
    if (root.childNodes.length && !pin) return;
    // A shared range response can release several neighboring payloads in
    // one microtask. Only the visible text bypasses the frame budget.
    if (pin || (visibleRoots.has(root) && !root.closest("[data-context-body]"))) materialize(root, pin);
    else {
      enqueue(root);
      schedule();
    }
  }
  /* rAF 与 setTimeout 的 id 是两套互不相干的编号，存一个数字再对它同时调两种取消
     函数会误伤别处的同号句柄，所以直接记下取消动作本身。 */
  let cancelDrain: (() => void) | null = null;

  /* 一次任务里做多少就停手，剩下的下一帧接着做。
     隐藏的标签页不投递 IntersectionObserver 回调，浏览器把整段隐藏期间累积的
     entries 在恢复瞬间一次交回来。原先这个回调对一批 entries 没有任何上限：几百个
     分片的同步 gunzip + innerHTML 解析挤在一个任务里，主线程整段堵死 —— 这就是
     读者说的「先是几乎完全动不了」。物化不允许 await（见文件头的搜索约束），
     所以只能限量 + 跨帧续做，而不是改成异步。 */
  const drain = () => {
    cancelDrain = null;
    if (activeReadingSurface() !== "document") return;
    const deadline = performance.now() + DRAIN_BUDGET_MS;
    while (wanted.length && performance.now() < deadline) {
      const root = wanted.shift()!;
      queued.delete(root);
      // 排队期间可能已经滚出视口（或被 pinAll 补齐过），此时不必再物化。
      if (demanded.has(root) && !viewportIndex.isHidden(root)) materialize(root, false);
    }
    if (wanted.length) schedule();
  };
  const schedule = () => {
    if (cancelDrain || activeReadingSurface() !== "document") return;
    // 隐藏时 rAF 不投递，落到定时器上，免得队列一直攒到恢复那一刻才开始清。
    if (document.visibilityState === "hidden") {
      const id = window.setTimeout(drain, 32);
      cancelDrain = () => clearTimeout(id);
    } else {
      const id = requestAnimationFrame(drain);
      cancelDrain = () => cancelAnimationFrame(id);
    }
  };

  /* 近边界：决定「该有内容」。读者眼前的分片不进队列、不等下一帧 —— 那点延迟正是
     「滚到的位置还是空占位」的来源。排队与限量只用于提前量里的储备分片，以及隐藏
     标签页恢复瞬间成批交回来的那堆积压（那才是限量真正要挡的东西）。 */
  const observedNear = new Set<HTMLElement>();
  const nearObserver = new IntersectionObserver(
    (entries) => {
      if (lifetime.signal.aborted || activeReadingSurface() !== "document") return;
      for (const entry of entries) {
        const root = entry.target as HTMLElement;
        if (!observedNear.has(root)) continue;
        if (!entry.isIntersecting || (!entry.boundingClientRect.width && !entry.boundingClientRect.height)) {
          demanded.delete(root);
          continue;
        }
        demanded.add(root);
        installAvailable(root, false);
      }
      updateReadingDemand();
    },
    { rootMargin: `${Math.round(innerHeight * (MATERIALIZE_VIEWPORTS + MAX_LOOKAHEAD_VIEWPORTS))}px 0px` },
  );

  /* 远边界：只决定「可以卸载」。保留 9 屏滞回，视口边缘的分片才不会
     在「进入即物化、退出即卸载」之间反复抖动 —— 每次抖动都是一次 gunzip 加一次
     innerHTML 解析，实测正是浏览期卡顿与「557 个分片只有 2 个是物化的」的原因。 */
  const farObserver = new IntersectionObserver(
    (entries) => {
      if (lifetime.signal.aborted) return;
      for (const entry of entries) {
        const root = entry.target as HTMLElement;
        // 卸载否决条件与 review-windows.ts 的 pinnedUntil 一致：正在编辑/选中/
        // 被 pin 的内容一旦清掉，光标与选区会静默丢失。判据推迟到 drain 里复核，
        // 因为排队期间焦点与选区都可能变。
        if (entry.isIntersecting) {
          offscreen.delete(root);
          eviction.forget(root);
        } else {
          offscreen.add(root);
          if (!degraded && root.childNodes.length) eviction.request(root);
        }
      }
    },
    { rootMargin: `${Math.round(innerHeight * EVICT_VIEWPORTS)}px 0px` },
  );

  trackMounted = (root) => {
    if (root.dataset.shardKeyboardEntry) {
      delete root.dataset.shardKeyboardEntry;
      root.tabIndex = -1;
      root.removeAttribute("aria-label");
    }
    farObserver.observe(root);
    measuredObserver?.observe(root);
  };
  releaseMounted = (root) => {
    farObserver.unobserve(root);
    measuredObserver?.unobserve(root);
    offscreen.delete(root);
    keyboardEntry(root);
  };
  let viewportFrame = 0,
    scrollIdleTimer = 0,
    previousCenterTimer = 0,
    scrollVelocity = 0,
    lastScrollY = scrollY,
    lastScrollAt = performance.now(),
    pendingScrollAt: number | undefined;
  const booting = () =>
    document.documentElement.classList.contains("is-booting") &&
    document.documentElement.dataset.initialVisualReady !== "true";
  let readingCenter: HTMLElement | undefined, previousCenterRead: HTMLElement | undefined;
  const forgetPreviousCenter = () => {
    clearTimeout(previousCenterTimer);
    previousCenterRead = undefined;
  };
  const refreshViewport = () => {
    if (activeReadingSurface() !== "document") {
      viewportFrame = 0;
      return;
    }
    viewportFrame = 0;
    if (lifetime.signal.aborted) return;
    // The index stores document positions, but its search bounds are relative
    // to the layout viewport. Pinch panning can move the visible band inside it.
    const viewport = visibleViewportBounds(),
      scroll = scrollY,
      viewportHeight = viewport.bottom - viewport.top,
      viewportTop = scroll + viewport.top,
      viewportBottom = scroll + viewport.bottom;
    const scrolled = pendingScrollAt !== undefined;
    if (pendingScrollAt !== undefined) {
      const elapsed = Math.max(8, pendingScrollAt - lastScrollAt);
      scrollVelocity = elapsed < 160 ? (scroll - lastScrollY) / elapsed : 0;
      lastScrollY = scroll;
      lastScrollAt = pendingScrollAt;
      pendingScrollAt = undefined;
      clearTimeout(scrollIdleTimer);
    }
    const age = performance.now() - lastScrollAt;
    const predictedTravel = Math.abs(scrollVelocity) * SCROLL_LOOKAHEAD_MS;
    const lookAheadLimit = viewportHeight * MAX_LOOKAHEAD_VIEWPORTS;
    const rapidlyScrolling = age < SCROLL_IDLE_MS && predictedTravel >= lookAheadLimit;
    if (scrolled && rapidlyScrolling)
      scrollIdleTimer = window.setTimeout(queueViewport, SCROLL_IDLE_MS - age);
    if (booting()) {
      // Optional boot work does not own the reader's scrolling viewport.
      // Short fallback estimates can put hundreds of roots in that viewport;
      // demand one bounded wave, then reconsider after its native expansion.
      for (const { element: root } of viewportIndex
        .range(viewport.top, viewport.bottom + viewportHeight * MATERIALIZE_VIEWPORTS)
        .slice(0, PREFETCH_CONCURRENCY)) {
        visibleRoots.add(root);
        if (root.childNodes.length) continue;
        demanded.add(root);
        if (peekBody(root) === null) fetchViewportShard(root);
        else materialize(root, false);
      }
      return;
    }
    const margin = viewportHeight * MATERIALIZE_VIEWPORTS;
    const lookAhead = age < SCROLL_IDLE_MS ? Math.min(lookAheadLimit, predictedTravel) : 0;
    const next = new Set<HTMLElement>(),
      urgent: { root: HTMLElement; distance: number }[] = [];
    let nearest: HTMLElement | undefined,
      distance = Infinity;
    const center = viewportTop + viewportHeight / 2;
    visibleRoots.clear();
    for (const rect of viewportIndex.range(
      viewport.top - margin - (scrollVelocity < 0 ? lookAhead : 0),
      viewport.bottom + margin + (scrollVelocity > 0 ? lookAhead : 0),
    )) {
      // A failed shard has zero height. Its retry control occupies the flow
      // until the immutable text is ready, including during reconnection.
      if (retrying.size < PREFETCH_CONCURRENCY && retryOnSight.has(rect.element)) {
        const gap = unreachable.get(rect.element)?.getBoundingClientRect();
        if (gap && gap.height > 0 && gap.bottom > viewport.top && gap.top < viewport.bottom)
          retryBody(rect.element);
      }
      if (rect.width <= 0 || rect.height <= 0) continue;
      const root = rect.element;
      const delta = Math.max(rect.top - center, center - rect.bottom, 0);
      next.add(root);
      if (rect.bottom > viewportTop && rect.top < viewportBottom) {
        visibleRoots.add(root);
        if (!root.childNodes.length) urgent.push({ root, distance: delta });
      }
      if (delta < distance) {
        distance = delta;
        nearest = root;
      }
    }
    for (const root of observedNear)
      if (!next.has(root)) {
        nearObserver.unobserve(root);
        observedNear.delete(root);
        demanded.delete(root);
      }
    for (const root of next)
      if (!observedNear.has(root)) {
        observedNear.add(root);
        nearObserver.observe(root);
      }
    if (nearest !== readingCenter) {
      forgetPreviousCenter();
      // A quick reversal can reuse the last center's transport. Retain only
      // that already-requested shard, and never mount it outside the band.
      if (
        rapidlyScrolling &&
        readingCenter &&
        !visibleRoots.has(readingCenter) &&
        viewportReads.has(readingCenter)
      ) {
        previousCenterRead = readingCenter;
        previousCenterTimer = window.setTimeout(() => {
          forgetPreviousCenter();
          queueViewport();
        }, SCROLL_LOOKAHEAD_MS);
      }
      readingCenter = nearest;
    }
    if (nearest) focus(indexOf.get(nearest)!);
    // IO is delivered after rendering. Ready visible text must enter this
    // frame, including a reversal or a large cached jump between IO callbacks.
    urgent.sort((first, second) => first.distance - second.distance);
    for (const { root } of urgent) {
      demanded.add(root);
      if (peekBody(root) === null) fetchViewportShard(root);
      else installAvailable(root, false);
    }
    // Attach visible requests before releasing speculation so a promoted
    // shard can keep the same in-flight read. Refill the surrounding band
    // in bounded waves once the reader's visible text is available.
    const waitingForVisibleText = urgent.some(({ root }) => viewportReads.has(root));
    const holdReadAhead = rapidlyScrolling || waitingForVisibleText;
    for (const root of viewportReads.keys()) {
      if (next.has(root) && (!holdReadAhead || visibleRoots.has(root))) continue;
      if (root === previousCenterRead) demanded.delete(root);
      else retireViewportRead(root);
    }
    for (const root of next)
      if (!root.childNodes.length && !visibleRoots.has(root)) {
        if (!demanded.has(root)) {
          demanded.add(root);
          enqueue(root);
        }
        if (!holdReadAhead && viewportReads.size < PREFETCH_CONCURRENCY && peekBody(root) === null)
          fetchViewportShard(root);
      }
    if (holdReadAhead || viewportReads.size) prefetch.pause();
    else prefetch.resume();
    if (wanted.length) schedule();
    updateReadingDemand();
  };
  const queueViewport = () => {
    if (activeReadingSurface() === "document" && !viewportFrame && !lifetime.signal.aborted)
      viewportFrame = requestAnimationFrame(refreshViewport);
  };
  const foldsChanged = () => {
    viewportIndex.invalidate(true);
    updateReadingDemand();
    queueViewport();
  };
  const geometryChanged = () => {
    viewportIndex.invalidate();
    updateReadingDemand();
    queueViewport();
  };
  addEventListener(
    "airi:reader-surface",
    () => {
      if (activeReadingSurface() !== "document") {
        prefetch.pause();
        readingCenter = undefined;
        forgetPreviousCenter();
        for (const root of viewportReads.keys()) retireViewportRead(root);
        cancelDrain?.();
        cancelDrain = null;
        if (viewportFrame) cancelAnimationFrame(viewportFrame);
        viewportFrame = 0;
      } else {
        viewportIndex.invalidate();
        queueViewport();
        if (wanted.length) schedule();
      }
      updateReadingDemand();
    },
    { signal: lifetime.signal },
  );
  addEventListener("airi:reader-resume", queueViewport, { signal: lifetime.signal });
  if (location.protocol !== "file:")
    addEventListener(
      "online",
      () => {
        // One new attempt per failed owner and network transition. Scrolling
        // must not keep retrying a permanently unavailable version.
        retryOnSight = new WeakSet(unreachable.keys());
        queueViewport();
      },
      { signal: lifetime.signal },
    );
  addEventListener(
    "scroll",
    () => {
      // Sample geometry once in the viewport's read phase, after scroll listeners have returned.
      pendingScrollAt = performance.now();
      queueViewport();
    },
    { passive: true, signal: lifetime.signal },
  );
  addEventListener("resize", geometryChanged, { passive: true, signal: lifetime.signal });
  for (const type of ["resize", "scroll"])
    window.visualViewport?.addEventListener(type, queueViewport, { passive: true, signal: lifetime.signal });
  contentWrap.addEventListener(
    "toggle",
    (event) => {
      if (!isMountedFoldToggle(event)) foldsChanged();
    },
    { capture: true, signal: lifetime.signal },
  );
  contentWrap.addEventListener("beforematch", foldsChanged, { capture: true, signal: lifetime.signal });
  for (const type of [
    "airi:section-visibility",
    "airi:context-visibility",
    "airi:dsl-source-visibility-changed",
  ])
    addEventListener(type, foldsChanged, { signal: lifetime.signal });
  addEventListener(
    "airi:reader-layout",
    (event) => {
      if (readerLayoutChangesGeometry(event)) geometryChanged();
    },
    { signal: lifetime.signal },
  );
  for (const type of ["airi:content-materialized", "airi:content-evicted"])
    contentWrap.addEventListener(type, geometryChanged, { signal: lifetime.signal });
  // Text owners can finish a later invalidation with the same outer size.
  // Their existing non-bubbling ready event still reaches this source capture.
  contentWrap.addEventListener("airi:dsl-layout-ready", () => updateReadingDemand(), {
    capture: true,
    signal: lifetime.signal,
  });
  addEventListener(
    "airi:presentation-commit",
    (event) => {
      const root = (event as CustomEvent).detail?.root;
      if (root instanceof Node && contentWrap.contains(root)) updateReadingDemand();
    },
    { signal: lifetime.signal },
  );
  // A touch jump to the end can reveal intrinsic image sizes after placement.
  // Keep that edge through layout changes only until the next reading input.
  const bottom = { screenY: 0, resolveY: () => documentScrollMaximum() - scrollY };
  let bottomIntent: AbortSignal | undefined;
  const sizeObserver = new ResizeObserver(() => {
    if (bottomIntent && !bottomIntent.aborted) restoreReadingAnchor(bottom);
    geometryChanged();
  });
  sizeObserver.observe(contentWrap);
  // A short blog can prepare its folded text from a few immutable packs.
  // This avoids paying one network round trip per visible paragraph on open.
  let blogWarmQueued = false;
  const warmBlog = () => {
    if (
      blogWarmQueued ||
      roots.length > BLOG_WARM_MAX_SHARDS ||
      !contentWrap.getElementsByClassName("docs-blog-post").length
    )
      return;
    const requests = roots.flatMap(({ dataset: { shardFile, shardDigest } }) =>
      shardFile && shardDigest ? [{ url: new URL(shardFile, location.href).href, digest: shardDigest }] : [],
    );
    const packs = new Set(requests.map(({ url }) => payloadPackReference(url)?.file ?? url));
    if (packs.size > BLOG_WARM_MAX_PACKS) return;
    blogWarmQueued = true;
    const signal = addressLifetime.signal;
    const cancel = idle(() => {
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) return;
      void prepareShardContents(requests, signal, undefined, "parallel", true)
        .then(queueViewport)
        .catch(() => {}); // Visible demand still owns retry and error presentation.
    });
    signal.addEventListener("abort", cancel, { once: true });
  };
  const startPrefetch = () => {
    prefetchStarted = true;
    prefetch.start();
    warmBlog();
  };
  const prefetchAt = performance.now() + PREFETCH_DELAY_MS;
  const bootObserver = new MutationObserver(() => {
    if (!booting()) {
      bootObserver.disconnect();
      queueViewport();
      if (performance.now() >= prefetchAt) startPrefetch();
    }
  });
  if (booting())
    bootObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-initial-visual-ready"],
    });
  queueViewport();
  lifetime.signal.addEventListener(
    "abort",
    () => {
      if (viewportFrame) cancelAnimationFrame(viewportFrame);
      clearTimeout(scrollIdleTimer);
      forgetPreviousCenter();
      nearObserver.disconnect();
      farObserver.disconnect();
      sizeObserver.disconnect();
      measuredObserver?.disconnect();
      bootObserver.disconnect();
    },
    { once: true },
  );

  // A virtual window owns content, not a pair of permanent listeners on every
  // root in the article. Capture also reaches the existing non-bubbling demand
  // events; one document lifetime serves current and future mounted windows.
  const eventRoot = (event: Event) => {
    const root = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-shard]") : null;
    return root && indexOf.has(root) ? root : null;
  };
  contentWrap.addEventListener(
    "airi:content-hold",
    (event) => {
      const root = eventRoot(event);
      if (!root) return;
      const heldNow = (event as CustomEvent<{ held: boolean }>).detail?.held;
      if (heldNow) held.add(root);
      else {
        held.delete(root);
        if (offscreen.has(root)) eviction.request(root);
      }
    },
    { capture: true, signal: lifetime.signal },
  );
  contentWrap.addEventListener(
    "airi:materialize",
    (event) => {
      const root = eventRoot(event);
      if (!root) return;
      const detail = (
        event as CustomEvent<{
          pin?: boolean;
          signal?: AbortSignal;
          waitUntil?: (job: Promise<void>) => void;
        }>
      ).detail;
      if (detail?.signal?.aborted) return;
      const ready = materialize(root, !!detail?.pin, detail?.signal ?? lifetime.signal);
      if (ready) detail?.waitUntil?.(ready);
    },
    { capture: true, signal: lifetime.signal },
  );
  const adopt = (root: HTMLElement) => {
    if (root.childNodes.length) trackMounted(root);
    else keyboardEntry(root);
  };
  for (const root of roots) if (root.childNodes.length) trackMounted(root);
  let reverseTab = false;
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Tab") reverseTab = event.shiftKey;
    },
    { capture: true, signal: lifetime.signal },
  );
  document.addEventListener(
    "keyup",
    (event) => {
      if (event.key === "Tab") reverseTab = false;
    },
    { capture: true, signal: lifetime.signal },
  );
  document.addEventListener(
    "pointerdown",
    () => {
      reverseTab = false;
    },
    { capture: true, passive: true, signal: lifetime.signal },
  );
  contentWrap.addEventListener(
    "focusin",
    (event) => {
      const root = event.target;
      if (
        !(root instanceof HTMLElement) ||
        !root.dataset.shardKeyboardEntry ||
        activeReadingSurface() !== "document"
      )
        return;
      const reverse = reverseTab;
      materialize(root, true);
      void fetchShard(root, true).then(() => {
        materialize(root, true);
        if (lifetime.signal.aborted || document.activeElement !== root) return;
        const controls = [
          ...root.querySelectorAll<HTMLElement>("a[href],button,input,select,textarea,summary,[tabindex]"),
        ].filter(
          (n) =>
            n.tabIndex >= 0 &&
            !n.matches(":disabled,[aria-disabled=true]") &&
            !n.closest("[hidden],[inert]") &&
            n.checkVisibility({ checkVisibilityCSS: true }),
        );
        (reverse ? controls.at(-1) : controls[0])?.focus();
      });
    },
    { signal: lifetime.signal },
  );

  // Heading anchors live outside their body shards. Locate the adjacent text
  // in document order so it can be read while heading metadata is in flight.
  const focusTarget = (target: Element) => {
    let lo = 0;
    let hi = roots.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const root = roots[mid];
      if (root === target || root.contains(target)) {
        lo = mid;
        break;
      }
      if (root.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) lo = mid + 1;
      else hi = mid;
    }
    focus(Math.min(lo, roots.length - 1));
  };
  const startTargetPrefetch = () => {
    if (booting() && !prefetchStarted) {
      prefetchStarted = true;
      prefetch.start();
    }
  };

  /** Native pages resolve owners through the authenticated logical directory.
   * Earlier standalone exports and development patches retain their adapter. */
  const revealOwner = async (id: string, requestSignal = lifetime.signal): Promise<HTMLElement | null> => {
    for (;;) {
      const addressing = addressLifetime;
      const signal = AbortSignal.any([lifetime.signal, addressing.signal, requestSignal]);
      signal.throwIfAborted();
      const live = document.getElementById(id);
      // A placeholder may already own the id before its body is ready.
      const enclosing = live?.closest<HTMLElement>("[data-shard]");
      if (live && !enclosing) {
        if (contentWrap.contains(live)) {
          focusTarget(live);
          startTargetPrefetch();
        }
        return live;
      }
      // Mounted ownership already proves the target's current generation.
      let root = enclosing && indexOf.has(enclosing) ? enclosing : undefined;
      if (!root) {
        let ordinal: number | null;
        try {
          ordinal = logicalDocument
            ? await logicalDocument.shardForOwner(id, signal)
            : ownerAddresses
              ? await ownerAddresses.get(id, signal)
              : null;
        } catch (error) {
          if (!requestSignal.aborted && addressing !== addressLifetime) continue;
          throw error;
        }
        if (addressing !== addressLifetime) continue;
        if (ordinal !== null && ordinal >= roots.length) throw Error("正文地址位置超出当前版本");
        root =
          logicalDocument || ownerAddresses
            ? ordinal === null
              ? undefined
              : roots[ordinal]
            : roots.find((candidate) => candidate.id === id || shardOwns(candidate, id));
      }
      if (!root) return live;
      focus(indexOf.get(root) ?? focusIndex);
      startTargetPrefetch();
      const ready = materialize(root, true, signal);
      if (ready) await ready;
      requestSignal.throwIfAborted();
      if (addressing !== addressLifetime) continue;
      return document.getElementById(id);
    }
  };
  // Demand navigation already awaits its own payload; speculation must not
  // download every shard merely to preserve a formerly synchronous search API.
  const prefetchTimer = setTimeout(() => {
    if (!booting()) startPrefetch();
  }, PREFETCH_DELAY_MS);

  let releaseNavigation = () => {};
  const dispose = () => {
    if (lifetime.signal.aborted) return;
    clearTimeout(prefetchTimer);
    prefetch.stop();
    lifetime.abort();
    viewportReads.clear();
    readingDemand = false;
    eviction.dispose();
    viewportIndex.dispose();
    cancelDrain?.();
    cancelDrain = null;
    wanted.length = 0;
    for (const root of roots) {
      clearUnreachable(root);
      demanded.delete(root);
    }
    roots.length = 0;
    indexOf.clear();
    observedNear.clear();
    logicalDocument = null;
    ownerAddresses = null;
    if (pinAll === pinAllCurrent) pinAll = null;
    releaseNavigation();
  };
  addEventListener(
    "pagehide",
    (event) => {
      // A back-forward cached page resumes this same reader instance.
      if (event.persisted) return;
      dispose();
    },
    { signal: lifetime.signal },
  );

  /* 搜索丢弃种子后要靠现场投影重建语料，正文必须先补齐（见 pinAllContentShards
     的说明）。逐批抓取而不是一次并发 557 个请求，避免把网络打满。 */
  let pinAllJob: Promise<void> | null = null;
  const pinAllCurrent = () =>
    (pinAllJob ??= (async () => {
      degraded = true;
      for (let i = 0; i < roots.length; i += PREFETCH_CONCURRENCY) {
        const batch = roots.slice(i, i + PREFETCH_CONCURRENCY);
        await Promise.allSettled(batch.map((root) => fetchShard(root, false, false)));
        for (const root of batch) materialize(root, false);
      }
    })());
  pinAll = pinAllCurrent;

  /* 首屏必须自己抓一次，不能等观察器：IO 回调异步投递，回调到达时字节还没到手，
     首帧只会画出一排空占位。用几何直接筛，与 partitionVisualLayouts 同一判据。 */
  const warmViewport = async (
    target?: Element | null,
    signal?: AbortSignal,
    scope: "visible" | "nearby" = "nearby",
  ) => {
    lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();
    const margin = scope === "visible" ? 0 : innerHeight * MATERIALIZE_VIEWPORTS;
    if (target?.isConnected) focusTarget(target);
    viewportIndex.invalidate(true);
    const attempted = new Set<HTMLElement>();
    const prepared = new Set<HTMLElement>();
    const reserved = new Set<HTMLElement>();
    const retain = (root: HTMLElement) => {
      if (reserved.has(root)) return;
      reserved.add(root);
      reservations.set(root, (reservations.get(root) ?? 0) + 1);
    };
    const releaseReservations = () => {
      for (const root of reserved) {
        const count = (reservations.get(root) ?? 1) - 1;
        if (count) reservations.set(root, count);
        else {
          reservations.delete(root);
          if (offscreen.has(root) && root.childNodes.length) eviction.request(root);
        }
      }
      reserved.clear();
    };
    // A shared component layout may still be finishing. Cancellation must not
    // keep its old offscreen band protected until that unrelated wait settles.
    signal?.addEventListener("abort", releaseReservations, { once: true });
    // Compact code artifacts make byte-based placeholders much shorter than
    // the resulting code surface. Expand one bounded wave, then reconsider
    // the band; waiting for every initially intersecting placeholder delays
    // first paint and materializes content already pushed out of the window.
    try {
      while (!lifetime.signal.aborted) {
        signal?.throwIfAborted();
        // While recovering a saved position, a diagram above the viewport
        // can still move that line. A diagram below it cannot. Leave the
        // latter to the normal scroll observer instead of blocking startup.
        const viewport = scope === "visible" || booting() ? readerGeometry().content : null;
        const top = viewport?.top ?? (target?.isConnected ? target.getBoundingClientRect().top : 0);
        const bottom = viewport?.bottom ?? top + innerHeight;
        const band = viewportIndex.range(top - margin, viewport ? bottom : bottom + margin);
        const near: HTMLElement[] = [];
        for (const rect of band) {
          const root = rect.element;
          if (!root.childNodes.length && !attempted.has(root) && (rect.width || rect.height)) near.push(root);
          if (near.length >= PREFETCH_CONCURRENCY) break;
        }
        const pending = band
          .map((rect) => rect.element)
          .filter((root) => root.childNodes.length && !prepared.has(root));
        if (!near.length && !pending.length) break;
        for (const root of [...near, ...pending]) retain(root);
        near.forEach((root) => attempted.add(root));
        await Promise.allSettled(near.map((root) => fetchShard(root, false, false, signal)));
        signal?.throwIfAborted();
        for (const root of near) materialize(root, false);
        // Inserting a diagram's DOM is not its final flow geometry. A pending
        // diagram immediately before a heading can still shrink after navigation
        // reports "settled". Prepare only this bounded viewport wave, including
        // already-mounted neighbors, before reconsidering the destination band.
        const mounted = [...new Set([...pending, ...near])].filter((root) => root.childNodes.length);
        await Promise.all(
          mounted.map(async (root) => {
            prepared.add(root);
            await prepareDocumentVisualLayouts(root, { signal });
            signal?.throwIfAborted();
            await waitForDslLayout(root, 10000, { signal });
          }),
        );
        viewportIndex.invalidate();
      }
    } finally {
      signal?.removeEventListener("abort", releaseReservations);
      releaseReservations();
      queueViewport();
    }
  };

  bindDocumentEdgeNavigation(lifetime.signal, async (end, signal) => {
    const attempted = new Set<HTMLElement>();
    for (;;) {
      signal.throwIfAborted();
      viewportIndex.invalidate();
      const destination = end ? Math.max(0, document.documentElement.scrollHeight - innerHeight) : 0,
        margin = innerHeight * MATERIALIZE_VIEWPORTS;
      const near = viewportIndex
        .range(destination - scrollY - margin, destination - scrollY + innerHeight + margin)
        .map((box) => box.element)
        .filter((root) => !attempted.has(root))
        .slice(0, PREFETCH_CONCURRENCY);
      if (!near.length) break;
      near.forEach((root) => attempted.add(root));
      await Promise.all(
        near.filter((root) => !root.childNodes.length).map((root) => fetchShard(root, true, false, signal)),
      );
      signal.throwIfAborted();
      const anchor = captureReadingAnchor(contentWrap, innerWidth / 2, innerHeight / 2);
      for (const root of near) materialize(root, true);
      restoreReadingAnchor(anchor);
      await Promise.all(near.map((root) => prepareDocumentVisualLayouts(root, { signal })));
      signal.throwIfAborted();
      await Promise.all(near.map((root) => waitForDslLayout(root, 10000, { signal })));
      await Promise.all(
        near.flatMap((root) =>
          [...root.querySelectorAll<HTMLImageElement>("img")].map((image) => {
            image.loading = "eager";
            return image.decode().catch(() => {});
          }),
        ),
      );
      signal.throwIfAborted();
      restoreReadingAnchor(anchor);
    }
    // Normal End includes the reader's trailing blank viewport. On failure
    // keep the last screen of text and its retry controls in reach instead.
    if (end && unreachable.size) {
      const { content } = readerGeometry();
      const maximum = document.documentElement.scrollHeight - innerHeight;
      const lastScreen = Math.max(0, maximum - (content.bottom - content.top));
      if (
        viewportIndex
          .range(lastScreen - scrollY, maximum + content.top - scrollY)
          .some(({ element }) => unreachable.has(element))
      )
        return lastScreen;
    }
    if (end && document.documentElement.hasAttribute("data-reader-touch"))
      bottomIntent = retainReadingAnchor(bottom, AbortSignal.any([lifetime.signal, signal]));
  });
  // Prepare immutable opening text while directory/DSL boot continues. No DOM
  // is created for these offscreen roots until the viewport actually needs it.
  for (const { element: root } of viewportIndex.range(0, innerHeight * 3).slice(0, PREFETCH_CONCURRENCY))
    void fetchShard(root, false);
  if (trace)
    observeReadingExperience({
      signal: lifetime.signal,
      sample: () => {
        if (
          activeReadingSurface() !== "document" ||
          document.documentElement.classList.contains("is-booting")
        )
          return null;
        const dimensions = readerGeometry(),
          gaps = [],
          layouts = [];
        // The existing viewport index owns this finite native band. Loaded
        // rows are content; only visibly empty shard boxes are reader blanks.
        for (const { element: root } of viewportIndex.range(
          dimensions.content.top,
          dimensions.content.bottom,
        )) {
          if (root.childNodes.length) {
            layouts.push(...visibleReadingLayouts(root, dimensions.content));
            continue;
          }
          const visible = visibleReadingPlaceholder(root, dimensions.content);
          if (visible) {
            const from = indexOf.get(root)!;
            gaps.push({ from, to: from + 1, ...visible });
          }
        }
        return {
          position: documentScrollPosition(),
          gaps,
          layouts,
          preparation: wanted.length ? "mounting" : pendingLayouts.size ? "layout" : null,
        };
      },
    });
  releaseNavigation = configureReaderNavigation({ revealOwner, warmViewport });
  updateReadingDemand = () => {
    const pending = () => {
      if (lifetime.signal.aborted || activeReadingSurface() !== "document") return false;
      // Source viewport refresh already owns membership and geometry for this
      // finite band, including its existing directional look-ahead. Optional
      // map paints/preparations must never probe that geometry a second time.
      for (const root of observedNear) {
        if (!root.isConnected || viewportIndex.isHidden(root) || unreachable.has(root)) continue;
        if (!root.childNodes.length) return true;
        // Initial preparation is owned by pendingLayouts. These existing marks
        // also cover admitted source controllers invalidated after mounting.
        // Inspect only this finite band; no descendant geometry or mirror state.
        const pending = root.querySelectorAll<HTMLElement>(
          "[data-dsl-layout-pending],[data-visual-layout-pending],[data-diagram].is-layout-pending",
        );
        for (const owner of pending) {
          if (
            owner.dataset.visualLayoutDeferred !== "true" &&
            owner.dataset.visualLayoutFailed !== "true" &&
            !owner.classList.contains("has-runtime-error") &&
            !viewportIndex.isHidden(owner)
          )
            return true;
        }
        // The source hold also covers fonts and the first controller mount,
        // before a component has published its own pending mark. A hold whose
        // marked work is entirely folded/deferred is not current reading demand.
        if (pendingLayouts.has(root) && !pending.length) return true;
      }
      return false;
    };
    const next = pending(),
      prepared = readingDemand && !next;
    readingDemand = next;
    // A source transition can settle without changing native dimensions.
    if (prepared && !lifetime.signal.aborted)
      contentWrap.dispatchEvent(new Event("airi:reading-prepared", { bubbles: true }));
  };
  return { readingPending: () => readingDemand, revealOwner, warmViewport, dispose };
}
