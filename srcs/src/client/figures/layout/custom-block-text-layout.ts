import { observeDeferredVisualLayouts, partitionVisualLayouts } from "../../reading/layout/deferred-layout";
import { createDslTextMeasurement } from "../measurement/dsl-text-measurement";
import { createTreeTextLayout } from "./tree-text-layout";
import { createTemporalTextLayout } from "./temporal-text-layout";
import { createTabularTextLayout } from "./tabular-text-layout";
import { waitForLayoutFonts, observeLayoutTypography } from "../../reading/layout/layout-font-readiness";
import { nativeStructureLayoutSelector } from "../../../shared/logical/logical-structure-policy.mjs";
import { settleLayout } from "../../reader/presence";

/**
 * 需要真实字体尺寸的定制块文字布局。
 *
 * renderer 只决定语义列的顺序并提供无脚本首屏的保守宽度；本模块只处理
 * 时间轴等依赖共享坐标轴的布局。类型、结果、注释按语义顺序复用尾缀
 * 分配器；低频来源单独附着，不改变正文的对齐和换行。
 * 首次布局严格分成「只读测量 → 批量写入 → 一次几何提交」。不能按图块
 * 交替读写：在数十万 DOM 节点的长文档中，每次写入都会让下一次尺寸读取
 * 强制重算整列布局，复杂度会从一次全页 reflow 放大成图块数量倍。
 * 之后只在真实容器尺寸变化时复测当前图块。
 */

type LayoutMutation = () => void;
export const NATIVE_TEXT_COMPONENT_SELECTOR =
  ".callchain,.filetree,.ownership,.timeline,.swimlane,.matrix,.bytelayout";
type LayoutEntry = {
  block: HTMLElement;
  measure: (block: HTMLElement) => LayoutMutation;
  observe?: () => void;
};

/** A committed native mirror already owns its DOM and loaded fonts. Reflow its
 * text components in the current presentation transaction, using the very same
 * measurements as the reader. No observer, deferred queue or editor is started.
 * The caller supplies only the currently displayed roots. */
export function layoutNativeTextComponents(roots: HTMLElement[]): void {
  const blocks = [
    ...new Set(
      roots.flatMap((root) => [
        ...(root.matches(NATIVE_TEXT_COMPONENT_SELECTOR) ? [root] : []),
        ...root.querySelectorAll<HTMLElement>(NATIVE_TEXT_COMPONENT_SELECTOR),
      ]),
    ),
  ].filter(
    // The reader borrows the complete live FileTree. Its private reservation
    // has no tree fields, and must keep its measured exterior untouched.
    (block) => !block.matches(".filetree[data-virtual-box]") || block.querySelector(".xt-root"),
  );
  if (!blocks.length) return;
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return;
  const measurement = createDslTextMeasurement(context);
  const tree = createTreeTextLayout(measurement);
  const matrix = createTabularTextLayout(measurement);
  const { measureSwimlane, measureTimeline } = createTemporalTextLayout(measurement);
  const mutations = blocks.map((block) =>
    block.matches(".timeline")
      ? measureTimeline(block)
      : block.matches(".swimlane")
        ? measureSwimlane(block)
        : block.matches(".matrix,.bytelayout")
          ? matrix(block)
          : tree(block),
  );
  for (let i = 0; i < mutations.length; i++) {
    mutations[i]();
    blocks[i].dataset.dslLayoutReady = "true";
    settleLayout(blocks[i]);
    delete blocks[i].dataset.dslLayoutPending;
  }
}

export async function initCustomBlockTextLayout(
  contentWrap: HTMLElement,
  options: { once?: boolean; roots?: HTMLElement[] } = {},
): Promise<void> {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const initialLayouts: LayoutEntry[] = [];
  const lifetime = new AbortController();
  const visibleLayouts = new Set<HTMLElement>();
  let typographyRevision = 0;
  const measuredTypography = new WeakMap<HTMLElement, number>();
  const fontVisibility =
    !options.once && typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const block = entry.target as HTMLElement;
              if (entry.isIntersecting) {
                visibleLayouts.add(block);
                const measure = measureByBlock.get(block);
                if (measure && (measuredTypography.get(block) ?? 0) < typographyRevision)
                  enqueueLayoutBatch([{ block, measure }]);
              } else visibleLayouts.delete(block);
            }
          },
          { rootMargin: "160px" },
        )
      : null;
  const resizeObservers: ResizeObserver[] = [];
  const registeredLayouts = new WeakSet<HTMLElement>();
  const blockByScroller = new WeakMap<HTMLElement, HTMLElement>();
  const measureByBlock = new WeakMap<HTMLElement, (block: HTMLElement) => LayoutMutation>();
  const scrollerSizes = new WeakMap<HTMLElement, string>();
  let applyLayoutBatch: (entries: LayoutEntry[]) => Promise<void> = async () => {};
  let layoutQueue = Promise.resolve();
  const queued = new Map<HTMLElement, LayoutEntry>();
  let scheduled = false;
  const versions = new WeakMap<HTMLElement, number>();
  const committedVersions = new WeakMap<HTMLElement, number>();

  const enqueueLayoutBatch = (entries: LayoutEntry[]) => {
    if (!entries.length) return;
    for (const entry of entries) {
      entry.block.dataset.dslLayoutPending = "true";
      versions.set(entry.block, (versions.get(entry.block) ?? 0) + 1);
      queued.set(entry.block, entry);
    }
    if (scheduled) return;
    scheduled = true;
    layoutQueue = layoutQueue.then(async () => {
      await nextFrame();
      const batch = [...queued.values()].filter(({ block }) => block.isConnected);
      queued.clear();
      scheduled = false;
      try {
        await applyLayoutBatch(batch);
      } catch (error) {
        failLayoutBatch(batch, error);
      }
    });
  };

  /* All measured DSLs share one observer and one serialized read/write queue.
     This matters for content shards: a late materialization must enter exactly
     the same pipeline as the boot-time DOM, not create a second observer or a
     slightly different layout implementation. */
  const resizeObserver =
    options.once || typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver((entries) => {
          const changed = new Set<HTMLElement>();
          for (const entry of entries) {
            const scroller = entry.target as HTMLElement;
            const block = blockByScroller.get(scroller);
            if (!block || !block.isConnected) continue;
            const next = String(Math.round(entry.contentRect.width));
            const previous = scrollerSizes.get(scroller);
            scrollerSizes.set(scroller, next);
            if (previous === undefined || next === previous) continue;
            changed.add(block);
          }
          enqueueLayoutBatch(
            [...changed].flatMap((block) => {
              const measure = measureByBlock.get(block);
              return measure ? [{ block, measure }] : [];
            }),
          );
        });
  if (resizeObserver) resizeObservers.push(resizeObserver);

  const nextFrame = (): Promise<void> =>
    new Promise((resolve) => {
      let frame = 0,
        settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cancelAnimationFrame(frame);
        resolve();
      };
      const timer = window.setTimeout(done, document.hidden ? 0 : 250);
      frame = requestAnimationFrame(done);
    });
  const failLayoutBatch = (entries: LayoutEntry[], error: unknown) => {
    console.error("[DSL text layout]", error);
    for (const { block } of entries) {
      block.dataset.visualLayoutFailed = "true";
      delete block.dataset.dslLayoutPending;
    }
  };
  const hasCurrentLayout = (block: HTMLElement) =>
    committedVersions.get(block) === (versions.get(block) ?? 0) &&
    measuredTypography.get(block) === typographyRevision &&
    block.dataset.dslLayoutReady === "true";

  const measurement = createDslTextMeasurement(ctx);
  const measureTreeComments = createTreeTextLayout(measurement);
  const measureMatrix = createTabularTextLayout(measurement);
  const { measureSwimlane, measureTimeline } = createTemporalTextLayout(measurement);
  /* 这里曾有 `measureTreeBranchMutations`：父行折成多行后，从首行中线到子列表
     顶部的那段接缝要补齐，此前按父行实测高度减首行中线算出长度，写进
     `--xt-parent-bridge`，且因为依赖上一批列宽写入后的折行结果，必须单独排一个
     第二读写批次。

     现在这段桥改由 `summary::after` 从 `top: 首行中线` 画到 `bottom: 0` —— 那正是
     同一个量，但由布局引擎在每次重排时自己得出。于是不只省掉一轮读写：列宽、
     字号、折叠状态任何一项变化后，接缝都不会再有一帧（或永久）的过期值，而
     过期接缝恰恰是脚本路径最容易留下的失效形态。 */
  const observeLayouts = (
    blocks: HTMLElement[],
    scrollerSelector: string,
    measure: (block: HTMLElement) => LayoutMutation,
  ): void => {
    if (!blocks.length) return;
    for (const block of blocks) {
      if (
        !options.once &&
        block.matches(nativeStructureLayoutSelector) &&
        block.closest("article[data-logical-window]")
      )
        continue;
      if (registeredLayouts.has(block)) continue;
      registeredLayouts.add(block);
      fontVisibility?.observe(block);
      measureByBlock.set(block, measure);
      const scroller = block.querySelector<HTMLElement>(scrollerSelector);
      if (scroller) blockByScroller.set(scroller, block);
      initialLayouts.push({
        block,
        measure,
        observe: scroller && resizeObserver ? () => resizeObserver.observe(scroller) : undefined,
      });
    }
  };

  const blocksWithin = (root: HTMLElement, selector: string): HTMLElement[] => [
    ...(root.matches(selector) ? [root] : []),
    ...root.querySelectorAll<HTMLElement>(selector),
  ];
  // Static capture batches insert several disjoint roots. Measure that batch
  // together without reinitializing all previously committed visible blocks.
  const initialBlocks = (selector: string) => [
    ...new Set(
      (options.once && options.roots ? options.roots : [contentWrap]).flatMap((root) =>
        blocksWithin(root, selector),
      ),
    ),
  ];
  /* 与源码行尾注释格式化器共用对齐内核，各尾缀层只读取前一层的占用。
     画布按完整阅读宽度展开，长行只影响自身。来源切换不重新排列正文。 */
  const treeBlocks = initialBlocks(
    ".custom-block.callchain, .custom-block.filetree, .custom-block.ownership",
  );
  observeLayouts(treeBlocks, ":scope .xt-scroll", measureTreeComments);

  observeLayouts(initialBlocks(".custom-block.swimlane"), ":scope .sw-scroll", measureSwimlane);

  const timelineBlocks = initialBlocks(".custom-block.timeline");
  observeLayouts(timelineBlocks, ":scope .tl-scroll", measureTimeline);
  observeLayouts(
    initialBlocks(".custom-block.matrix,.custom-block.bytelayout"),
    ":scope .mx-scroll,:scope .bl-layout-scroll",
    measureMatrix,
  );

  const runLayoutBatch = async (entries: LayoutEntry[]): Promise<void> => {
    if (!entries.length) return;
    // Deferred blocks may introduce new Unicode subsets only when entering view.
    // A cached CSS font descriptor can otherwise retain fallback glyph widths.
    await waitForLayoutFonts(entries.map(({ block }) => block));
    measurement.clearFontMeasurements();
    const typography = typographyRevision;
    const generations = new Map(entries.map(({ block }) => [block, versions.get(block) ?? 0]));
    entries.forEach(({ block }) => {
      block.dataset.dslLayoutPending = "true";
    });
    /* 测量阶段只读 DOM，可以分帧让加载终端或正文持续刷新。
       一旦开始写入就必须在同一批完成，否则浏览器会在帧间对已修改的
       数十万节点正文重复布局。 */
    const mutations: LayoutMutation[] = [];
    let batchStarted = performance.now();
    for (const entry of entries) {
      mutations.push(entry.measure(entry.block));
      if (performance.now() - batchStarted < 12) continue;
      await nextFrame();
      batchStarted = performance.now();
    }
    // A control transaction can supersede measurements while this deferred
    // batch yields. Never publish those old measurements over its new layout.
    const current = entries.filter(({ block }, i) => {
      if (typography !== typographyRevision || generations.get(block) !== (versions.get(block) ?? 0))
        return false;
      mutations[i]();
      return true;
    });
    current.forEach(({ block }) => {
      block.dataset.dslLayoutReady = "true";
      settleLayout(block);
      measuredTypography.set(block, typography);
      committedVersions.set(block, generations.get(block)!);
    });
    /* 这一帧保留，但已不是为了补树枝接缝（那段现由 CSS 自己得出）：`observe?.()`
       要在本轮写入的列宽生效后再给 ResizeObserver 记基线尺寸，否则它记下的是写入
       前的旧尺寸，下一轮立刻判定「尺寸变了」而白重测一整页。 */
    // A one-shot preview owns its commit and installs no resize observer.
    // Its caller reads native geometry after this promise; no display frame
    // is needed merely to record an observer baseline.
    if (!options.once) await nextFrame();
    current.forEach(({ block, observe }) => {
      observe?.();
      if (generations.get(block) === (versions.get(block) ?? 0) && typography === typographyRevision) {
        delete block.dataset.dslLayoutPending;
        block.dispatchEvent(new CustomEvent("airi:dsl-layout-ready"));
      }
    });
    // Font/style changes can invalidate a batch while it yields even when its
    // owners are still ahead of the visibility observer. Such owners must get
    // another real measurement; leaving pending without a queued job strands
    // destination warming forever. A newer committed/queued version wins.
    enqueueLayoutBatch(
      entries.filter(
        ({ block }) =>
          block.isConnected && registeredLayouts.has(block) && !hasCurrentLayout(block) && !queued.has(block),
      ),
    );
  };
  applyLayoutBatch = runLayoutBatch;
  const runSerializedBatch = (entries: LayoutEntry[]): Promise<void> => {
    const job = layoutQueue.then(() => runLayoutBatch(entries));
    layoutQueue = job.catch((error) => failLayoutBatch(entries, error));
    return job;
  };

  if (!options.once)
    observeLayoutTypography((transaction) => {
      typographyRevision++;
      measurement.clearFontMeasurements();
      const entries = [...visibleLayouts].flatMap((block) => {
        const measure = measureByBlock.get(block);
        return block.isConnected && measure ? [{ block, measure }] : [];
      });
      if (!transaction) {
        enqueueLayoutBatch(entries);
        return;
      }
      // Visible owners already have their fonts and native DOM. Read the batch
      // before writing it, then let the caller restore the reading anchor once.
      const mutations = entries.map(({ block, measure }) => measure(block));
      entries.forEach(({ block }, i) => {
        versions.set(block, (versions.get(block) ?? 0) + 1);
        queued.delete(block);
        mutations[i]();
        measuredTypography.set(block, typographyRevision);
        committedVersions.set(block, versions.get(block)!);
        block.dataset.dslLayoutReady = "true";
        delete block.dataset.dslLayoutPending;
        block.dispatchEvent(new CustomEvent("airi:dsl-layout-ready"));
      });
    }, lifetime.signal);

  const { initial, deferred } = partitionVisualLayouts(initialLayouts, ({ block }) => block);
  initialLayouts.length = 0;
  await runSerializedBatch(initial);
  if (options.once) {
    await runSerializedBatch(deferred);
    resizeObservers.forEach((observer) => observer.disconnect());
    return;
  }
  observeDeferredVisualLayouts(deferred, ({ block }) => block, runSerializedBatch);

  contentWrap.addEventListener("airi:content-materialized", (event) => {
    const root = (event as CustomEvent<{ root?: HTMLElement }>).detail?.root;
    if (!root) return;
    const start = initialLayouts.length;
    observeLayouts(
      blocksWithin(root, ".custom-block.callchain, .custom-block.filetree, .custom-block.ownership"),
      ":scope .xt-scroll",
      measureTreeComments,
    );
    observeLayouts(blocksWithin(root, ".custom-block.timeline"), ":scope .tl-scroll", measureTimeline);
    observeLayouts(blocksWithin(root, ".custom-block.swimlane"), ":scope .sw-scroll", measureSwimlane);
    observeLayouts(
      blocksWithin(root, ".custom-block.matrix,.custom-block.bytelayout"),
      ":scope .mx-scroll,:scope .bl-layout-scroll",
      measureMatrix,
    );
    const added = initialLayouts.splice(start);
    enqueueLayoutBatch(added);
  });
  contentWrap.addEventListener("airi:dsl-source-visibility-changed", (event) => {
    const block = event.target;
    if (!(block instanceof HTMLElement)) return;
    const measure = measureByBlock.get(block);
    if (measure) enqueueLayoutBatch([{ block, measure }]);
  });
  /* IntersectionObserver may materialize a shard while the initial deferred
     batch is yielding between frames, before the listener above is installed.
     One idempotent catch-up scan closes that narrow window; the WeakSet keeps
     already registered blocks out of the batch. */
  const catchUpStart = initialLayouts.length;
  observeLayouts(
    blocksWithin(contentWrap, ".custom-block.callchain, .custom-block.filetree, .custom-block.ownership"),
    ":scope .xt-scroll",
    measureTreeComments,
  );
  observeLayouts(blocksWithin(contentWrap, ".custom-block.timeline"), ":scope .tl-scroll", measureTimeline);
  observeLayouts(blocksWithin(contentWrap, ".custom-block.swimlane"), ":scope .sw-scroll", measureSwimlane);
  observeLayouts(
    blocksWithin(contentWrap, ".custom-block.matrix,.custom-block.bytelayout"),
    ":scope .mx-scroll,:scope .bl-layout-scroll",
    measureMatrix,
  );
  enqueueLayoutBatch(initialLayouts.splice(catchUpStart));
  contentWrap.addEventListener("airi:content-evicting", (event) => {
    const root = (event as CustomEvent<{ root?: HTMLElement }>).detail?.root;
    if (!root) return;
    for (const block of blocksWithin(root, ".custom-block")) {
      const scroller = block.querySelector<HTMLElement>(
        ".xt-scroll,.tl-scroll,.sw-scroll,.mx-scroll,.bl-layout-scroll",
      );
      if (scroller) {
        resizeObserver?.unobserve(scroller);
        blockByScroller.delete(scroller);
        scrollerSizes.delete(scroller);
      }
      fontVisibility?.unobserve(block);
      visibleLayouts.delete(block);
      registeredLayouts.delete(block);
      measureByBlock.delete(block);
      queued.delete(block);
      delete block.dataset.dslLayoutPending;
    }
  });

  addEventListener(
    "pagehide",
    (event) => {
      if (event.persisted) return;
      lifetime.abort();
      fontVisibility?.disconnect();
      visibleLayouts.clear();
      resizeObservers.forEach((observer) => observer.disconnect());
    },
    { signal: lifetime.signal },
  );
}
