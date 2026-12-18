import { layoutExplorerTrack } from "../reader/outline/reader-explorer-track";
import {
  subscribeReadingSurface,
  refreshReadingSurface,
  focusedReadingSurface,
  focusedContextOutline,
  activeReadingSurface,
} from "../reader/reader-surface";
import { readerTouchMedia } from "../reader/reader-layout-media";
import { rightResultSurface, type RightResultSurface } from "../reader/right-result-surface";
import { presentation } from "../../shared/reader/reader-presentation";
import { createSourceSubflows } from "../source/source-subflows";
import { emptySectionBoxes } from "../reading/layout/empty-section";
import { ASYNC_LAYOUT_SELECTOR, containsLayoutOwner } from "../reading/layout/layout-participants";
import { scrollTargetId } from "../reading/layout/scroll-target-id";
import { navigateDocumentEdge } from "../reader/navigation/reader-edge-navigation";
import { measureMinimapSubflows, paintMinimapSubflows, releaseMinimapSubflows } from "./minimap-subflows";
import {
  copyMinimapEnvironment,
  minimapAuthorEnvironment,
  minimapAuthorInlineStyle,
  minimapEnvironmentAttribute,
  minimapAuthorClasses,
  minimapReaderChrome,
} from "./capture/minimap-environment";
import {
  contextOutlineSurface,
  openContextOutlineSelector,
  type ContextOutlineKind,
} from "../reader/outline/context-outline-layout";
import { readerFoldDiffersFromDefault } from "../reader/reader-fold-workspace";
import { layoutNativeTextComponents } from "../figures/layout/custom-block-text-layout";
import { selectMinimapProfile } from "./tiles/minimap-profile-selection.mjs";
import { preparedSidebar, sidebarContentWidth } from "./minimap-prepared-sidebar";
import { logicalSidebarMinimap } from "./minimap-logical-sidebar";
import { copyShardFolds } from "../reading/windows/shard-fold-state";
import type { ReadingSurfaceSnapshot } from "./minimap-interaction";
import { MinimapLayoutIndex } from "./tiles/minimap-layout-index.mjs";
import { NativeMinimapLayout, projectMinimapPosition } from "./minimap-native-layout";
import {
  minimapFlowRoots,
  minimapAncestorInputs,
  residentMinimapText,
  preparedMinimapFlowRoots,
  minimapFragment,
  prefetchMinimapFragment,
} from "./capture/minimap-fragments";
import {
  captureMinimapFigureProjection,
  hasCustomMinimapView,
  minimapViewSelector,
} from "./minimap-figure-view";
import {
  createReadingFragmentTree,
  mountReadingFragment,
  reflowPreparedFragment,
  type ReadingLiveFragment,
} from "../reading/windows/reading-render-fragment";
import { intersectViewport } from "../reading/layout/visible-viewport";
import { readerGeometry } from "../reading/layout/reader-geometry";
import {
  cancelDocumentScrub,
  documentPositionFromWindow,
  documentScrollMaximum,
  documentScrollPosition,
  finishDocumentScrub,
  scrubDocumentTo,
} from "../reading/document-scroll";
import { cancelReaderNavigation, navigateToReadingTarget } from "../reading/windows/section-folds";
import { readingComponentScales } from "../reading/layout/reading-presentation";
import {
  readingLiveCss,
  readingFontSignature,
  readingFontEnvironment,
  readingStylesheetIdentity,
} from "../reading/windows/reading-render-native";
import { observeMinimapCssEnvironment } from "./capture/minimap-css-environment";
import {
  readLiveProfiles,
  readPreparedFragment,
  restorePreparedFragment,
  restoreBootstrapFragment,
  invalidateBootstrapFragment,
} from "./minimap-prepared";
import { minimapPlacementIdentity } from "../../shared/minimap/minimap-placement.mjs";
import { placeOverview } from "./tiles/minimap-overview-placement.mjs";
import { layoutCodeProjections, CODE_PROJECTION_CSS } from "../code/code-projection.mjs";
import { sidebarFragment } from "./capture/minimap-sidebar-fragment";
import { mirrorReadingCss } from "./capture/minimap-css";
import { applyPreparedReadingGeometry } from "../reading/layout/reading-surface-layout";
import { captureReadingAnchor, restoreReadingAnchor } from "../reading/reading-anchor";
import { prepareVirtualFlow, unchangedVirtualFlow } from "../virtual/virtual-flow";
import { waitForLayoutFonts } from "../reading/layout/layout-font-readiness";
import {
  commitVirtualBox,
  measureVirtualBox,
  seedVirtualComponents,
  reserveVirtualHeading,
  virtualHeadingInset,
  virtualBoxIsMeasurable,
} from "../virtual/virtual-box";
import { logicalMinimapSource } from "../logical/map/logical-minimap-source";
import { logicalReadingMap } from "../logical/map/logical-reading-map";
import { registerReadingProjectionParticipant } from "../reading/windows/reading-projection";
import { ownPointer } from "../overlay/pointer-ownership";
import { MinimapTileDirectory } from "./tiles/minimap-tile-directory";
import { loadMinimapFragmentPayload } from "./capture/minimap-fragment-payload";
import { resources } from "../resources/resource-provider";
import { decodeBase64 } from "../resources/base64";

import type { Row, LiveProvider, MinimapRuntimeHost } from "./minimap-runtime-contract";
export type { Row, LiveProvider } from "./minimap-runtime-contract";

/** The painter is optional; these capabilities retain the reader's actual
 * service instances. Creating the value performs no native preparation. */
export function createMinimapHost(
  readingPending?: () => boolean,
  article: HTMLElement | null = document.querySelector(".content"),
): MinimapRuntimeHost {
  const touchLayout = presentation.touchMapSurface === "active" ? readerTouchMedia() : null;
  const mapSurface = () => (touchLayout?.matches ? activeReadingSurface() : focusedReadingSurface());
  return {
    readingPending,
    providers({ signal, stage, invalidate, syncEnvironment, documentAvailable }) {
      const providers = new Map<string, LiveProvider>();
      if (documentAvailable && article)
        providers.set(
          "document",
          article.hasAttribute("data-logical-window")
            ? logicalMinimapSource(signal, invalidate, stage)
            : documentSource(article, signal, invalidate, stage, syncEnvironment),
        );
      for (const id of ["outline", "explorer", "context", "right", "bookmarks"])
        providers.set(id, sidebarSource(id, signal, stage, invalidate));
      return providers;
    },
    surface: {
      current: mapSurface,
      refresh: refreshReadingSurface,
      subscribe(listener, signal) {
        const update = () => listener(mapSurface());
        if (touchLayout) touchLayout.addEventListener("change", update, { signal });
        return subscribeReadingSurface(update, signal);
      },
      cancelNavigation: cancelReaderNavigation,
    },
    pointer: { own: ownPointer },
    projection: {
      subscribe(provider, discard, ready, signal, camera) {
        const source = provider?.invalidateProjection ? logicalReadingMap() : undefined;
        if (!source) return;
        const identity = () => {
          const state = source.snapshot();
          return JSON.stringify([
            state.profile,
            state.projection,
            state.layoutConfigKey,
            state.appearanceRevision,
          ]);
        };
        let committed = identity(),
          committedGeometry = source.snapshot().geometry;
        const publish = () => {
          const next = identity(),
            geometry = source.snapshot().geometry;
          if (next === committed && geometry === committedGeometry) return;
          // Measurement changes placement, not the authored native drawing
          // inputs. Keep its completed pixels and finite preparation owners.
          discard(next === committed);
          committed = next;
          committedGeometry = geometry;
        };
        if (provider?.prepareTransition)
          source.onPrepareTransition(async (next, lifetime) => {
            const view = camera();
            if (!view) return null;
            const prepared = await provider.prepareTransition!(next, view, lifetime);
            if (!prepared) return null;
            return {
              validate: () => prepared.validate(),
              commit() {
                prepared.commit();
                publish();
                ready();
              },
              release: () => prepared.release(),
            };
          }, signal);
        registerReadingProjectionParticipant(async (next, lifetime) => {
          const profile = source.snapshot().profile;
          if (next.source.manifest.root !== source.geometry().source.manifest.root)
            throw Error("地图投影与正文属于不同文档");
          return {
            validate() {
              lifetime.throwIfAborted();
              if (logicalReadingMap() !== source || source.snapshot().profile !== profile)
                throw new DOMException("地图配置已经改变", "AbortError");
            },
            commit: publish,
            notify: ready,
            release() {},
          };
        }, signal);
        addEventListener(
          "airi:logical-state-committed",
          () => {
            if (identity() !== committed || source.snapshot().geometry !== committedGeometry) {
              publish();
              ready();
            }
          },
          { signal },
        );
      },
    },
    mirror: {
      css: () => mirrorReadingCss(readingLiveCss(), "[data-minimap-root]") + "\n" + CODE_PROJECTION_CSS,
      environment(root, body) {
        copyMinimapEnvironment(document.documentElement, root, {
          position: "relative",
          width: "100%",
          height: "100%",
          overflow: "visible",
          background: "transparent",
        });
        copyMinimapEnvironment(document.body, body, {
          margin: "0",
          width: "100%",
          height: "100%",
          overflow: "visible",
          background: "transparent",
          "--topbar-h": minimapReaderChrome(),
        });
      },
      syncView(row, fragment) {
        fragment.syncView = captureMinimapFigureProjection(row.root)(fragment.element, () => {
          fragment.viewFlowChanged = true;
        });
      },
      paintSubflows: (fragment, from, to) =>
        paintMinimapSubflows(fragment.element, fragment.subflows, from, to),
    },
    tiles: {
      directory: (signal, ready) => new MinimapTileDirectory(signal, ready),
      read(tile, signal) {
        const inline = document.getElementById("reading-live-" + tile.digest);
        return inline
          ? resources.read(
              {
                url: location.href + "#reading-live-" + tile.digest,
                digest: tile.digest,
                encoding: "payload-script",
                source: decodeBase64(inline.textContent ?? ""),
              },
              signal,
            )
          : loadMinimapFragmentPayload(tile, signal);
      },
    },
  };
}

function documentSource(
  article: HTMLElement,
  signal: AbortSignal,
  invalidate: () => void,
  stage: HTMLElement,
  syncEnvironment: () => void,
): LiveProvider {
  const resident = article.hasAttribute("data-blog-view");
  const sourceSubflows = createSourceSubflows();
  const index = new MinimapLayoutIndex([]);
  const nativeLayout = new NativeMinimapLayout();
  const mapIndex = () => (preparedProfile ? index : nativeLayout.index);
  let visibleFlows: Row[] = [];
  let initialSourceStyle = resident ? null : document.querySelector("[data-reader-source-geometry]");
  let roots: HTMLElement[] = [],
    width = 0,
    measuredArticleHeight = 0,
    layout = "",
    revision = 0,
    fontStamp = "",
    fontEnvironment = "",
    authorStamp = "",
    authorChrome: string | undefined;
  let prepared =
    resident || document.getElementById("reading-map-manifest")?.dataset.compilerGeneration
      ? []
      : readLiveProfiles();
  let preparedProfile: any = null,
    preparedRows = new Map<string, any>(),
    preparedReusable = (_row: any) => false,
    preparedReusableCount = 0;
  let geometrySerial = 0;
  const changedRoots = new Map<string, number>();
  const viewRoots = new Set<string>();
  let pixelRevision = 0;
  const changedRoot = (id: string, force = false) => {
    if (force || !changedRoots.has(id)) {
      changedRoots.set(id, ++pixelRevision);
      const row = index.rows[index.byId.get(id) ?? -1];
      if (!preparedProfile && row) nativeLayout.forget(row);
    }
  };
  const setViewRoot = (id: string, custom: boolean) => {
    if (viewRoots.has(id) === custom) return;
    if (custom) viewRoots.add(id);
    else viewRoots.delete(id);
    pixelRevision++;
  };
  let placedOverview: any = null,
    placedRevision = -1,
    placedPixels = -1,
    placedProfile: unknown = null;
  let incompatibleRows: string[] = [];
  let rootIds = new WeakMap<Element, string>();
  const rowOwner = (target: Element) => {
    let owner: Element | null = target;
    while (owner && owner !== article && !rootIds.has(owner)) owner = owner.parentElement;
    return owner && rootIds.get(owner);
  };
  const evictedContextOutlines = new Map<HTMLElement, readonly ContextOutlineKind[]>();
  const alteredFolds = (root: HTMLElement) =>
    [...root.querySelectorAll<HTMLElement>("details,[data-context-body]")].filter(
      (node) =>
        readerFoldDiffersFromDefault(node) || (node.hasAttribute("data-context-body") && !node.hidden),
    );
  const evictedViewShards = new Set<HTMLElement>();
  const hasEvictedView = (root: HTMLElement) => {
    for (const shard of evictedViewShards) if (root.contains(shard)) return true;
    return false;
  };
  const hasCustomView = (root: HTMLElement) =>
    hasCustomMinimapView(root) ||
    [...root.querySelectorAll<HTMLElement>(minimapViewSelector)].some(hasCustomMinimapView);
  const updateRowView = (id: string, root: HTMLElement) =>
    setViewRoot(id, hasCustomView(root) || hasEvictedView(root));
  let readingRoot: HTMLElement | null = null;
  let scrollOrigin: { top: number; maximum: number } | undefined;
  let fallbackRows: Map<string, any> | undefined;
  const fallbackRow = (id: string) => {
    fallbackRows ??= new Map((prepared[0]?.rows ?? []).map((row: any) => [row.id, row]));
    return fallbackRows.get(id);
  };
  let topology = true,
    preparedTopology = true,
    geometryDirty = true,
    gestureIndex: MinimapLayoutIndex | null = null,
    gestureMap: MinimapLayoutIndex | null = null,
    geometryProfile = "",
    geometrySelection = "",
    structureRevision = 0,
    presentationScanPending = true;
  let flowProfile = "",
    flowViewport = "",
    activeFlows = new Set<string>(),
    flowRoots = new Set<HTMLElement>(),
    sourceFrame = 0,
    sourceScrolled = false,
    printing = false;
  // Consume local binding changes with the next source-flow transaction,
  // including offscreen owners whose previous reservations need retirement.
  const flowBindings = new Set<string>(),
    retiredFlowRoots = new Set<HTMLElement>();
  const placementRows = (affected: Map<number, number | null>, i: number, height: number | null) => {
    affected.set(i, height);
    // The next visible row's gap is relative to this row's bottom.
    for (let next = i + 1; next < index.rows.length; next++)
      if (index.rows[next].height > 0) {
        if (!affected.has(next)) affected.set(next, index.rows[next].height);
        break;
      }
  };
  const measurePlacements = (affected: Map<number, number | null>) => {
    const boxes = new Map<number, DOMRect>();
    const box = (i: number) => {
      const cached = boxes.get(i);
      if (cached) return cached;
      const rect = index.rows[i].root.getBoundingClientRect();
      boxes.set(i, rect);
      return rect;
    };
    let changed = false;
    for (const [i, height] of affected) {
      const row = index.rows[i],
        rect = box(i);
      if (!rect.height) continue;
      let previous = i - 1;
      while (previous >= 0 && (!index.rows[previous].height || !box(previous).height)) previous--;
      const end = previous < 0 ? article.getBoundingClientRect().top : box(previous).bottom;
      // Viewport-relative edges lose subpixel precision on long pages.
      // ResizeObserver supplies the size directly. A fragment commit can
      // measure the new box synchronously, and its neighbor only needs a gap.
      if (index.update(row.id, height ?? rect.height, rect.top - end)) {
        if (!preparedProfile) nativeLayout.update(row);
        flowBindings.add(row.id);
        changed = true;
      }
    }
    return changed;
  };
  const measured = new ResizeObserver((entries) => {
    const affected = new Map<number, number | null>();
    for (const entry of entries) {
      const root = entry.target as HTMLElement;
      if (root === article) {
        if (!preparedProfile && root.getBoundingClientRect().height !== measuredArticleHeight) invalidate();
        continue;
      }
      if (!root.isConnected) continue;
      const probe = root.firstElementChild as HTMLElement | null;
      // Empty evicted shards retain an explicit measured virtual box. Other
      // empty shells have no newly laid-out content to publish.
      if (
        (!root.childNodes.length && !root.hasAttribute("data-virtual-box")) ||
        (probe?.checkVisibility && !probe.checkVisibility({ contentVisibilityAuto: true })) ||
        !virtualBoxIsMeasurable(root)
      )
        continue;
      const id = root.id || root.dataset.minimapFlowId!;
      const i = index.byId.get(id);
      if (i !== undefined && index.rows[i].root === root && !index.rows[i].hidden)
        placementRows(affected, i, entry.borderBoxSize?.[0]?.blockSize ?? null);
    }
    if (measurePlacements(affected)) {
      revision++;
      flowViewport = "";
      invalidate();
      scheduleSource();
    }
  });
  signal.addEventListener("abort", () => measured.disconnect(), { once: true });
  const scheduleSource = () => {
    if (!sourceFrame)
      sourceFrame = requestAnimationFrame(() => {
        sourceFrame = 0;
        if ((sourceScrolled || geometryDirty || !flowViewport) && !signal.aborted) syncSourceLayout();
      });
  };
  const remeasure = () => {
    geometryDirty = true;
    invalidate();
    scheduleSource();
  };
  const dirty = () => {
    fontStamp = "";
    fontEnvironment = "";
    authorStamp = "";
    remeasure();
  };
  signal.addEventListener("abort", () => cancelAnimationFrame(sourceFrame), { once: true });
  document.fonts.addEventListener("loadingdone", dirty, { signal });
  void document.fonts.ready.then(() => {
    if (!signal.aborted) dirty();
  });
  const deferredCards = new WeakSet<HTMLDetailsElement>();
  const rebuild = () => {
    measured.disconnect();
    if (!preparedProfile) measured.observe(article, { box: "border-box" });
    const exact =
      preparedTopology &&
      preparedProfile &&
      preparedReusableCount === preparedProfile.rows.length &&
      !changedRoots.size;
    roots =
      (exact && preparedMinimapFlowRoots(article, preparedProfile.rows)) ||
      minimapFlowRoots(article, prepared.length ? undefined : deferredCards);
    rootIds = new WeakMap();
    if (readingRoot && !roots.includes(readingRoot)) readingRoot = null;
    roots.forEach((root) => {
      rootIds.set(root, root.id || root.dataset.minimapFlowId!);
      measured.observe(root, { box: "border-box" });
    });
    // A reader can change a graph before the map is mounted. Its explicit
    // current view is then already different from the immutable native pixels.
    const observedViews = new Set<string>();
    for (const node of article.querySelectorAll<HTMLElement>(minimapViewSelector)) {
      const id = rowOwner(node);
      if (id && hasCustomMinimapView(node)) observedViews.add(id);
    }
    for (const shard of evictedViewShards) {
      if (!article.contains(shard)) evictedViewShards.delete(shard);
      else {
        const id = rowOwner(shard);
        if (id) observedViews.add(id);
      }
    }
    for (const id of viewRoots) if (!observedViews.has(id)) setViewRoot(id, false);
    for (const id of observedViews) setViewRoot(id, true);
    // Workspace restoration may run before the optional map mounts or before
    // a shard publishes its first toggle. Keep those rows on the native path.
    if (presentationScanPending)
      for (const body of alteredFolds(article)) {
        const id = rowOwner(body);
        if (id) changedRoot(id);
      }
    topology = false;
    measure();
    presentationScanPending = false;
  };
  let ancestorBatch: Map<HTMLElement, string> | undefined;
  // Generated headings and plain text can use the same synchronous layout
  // pass. Rich headings, figures and unopened shards retain their own loader.
  const residentText = (root: HTMLElement) =>
    !root.querySelector(
      ":not(p,ul,ol,li,blockquote,em,strong,i,b,u,s,del,mark,a,code,kbd,sub,sup,small,span,br,wbr,h1,h2,h3,h4,h5,h6,button[data-section-toggle])",
    ) &&
    !root.querySelector(
      "[data-shard],[data-rich-heading],[data-rich-heading-placeholder],[data-section-body],.custom-block,.source-context",
    );
  function measure() {
    const articleBox = article.getBoundingClientRect();
    width = articleBox.width;
    measuredArticleHeight = articleBox.height;
    // Sibling flows share most ancestors. Resolve hidden/folded ownership once
    // in this read pass, without retaining visibility across DOM transactions.
    const visibility = new Map<Element, boolean>(),
      summaries = new Map<HTMLDetailsElement, Element | null>();
    const isHidden = (node: Element): boolean => {
      const known = visibility.get(node);
      if (known !== undefined) return known;
      const parent = node.parentElement;
      let folded = false;
      if (
        parent instanceof HTMLDetailsElement &&
        !parent.open &&
        parent !== article &&
        article.contains(parent)
      ) {
        let summary = summaries.get(parent);
        if (summary === undefined) {
          summary = parent.querySelector(":scope>summary");
          summaries.set(parent, summary);
        }
        folded = !summary?.contains(node);
      }
      const hidden = node.hasAttribute("hidden") || folded || (!!parent && isHidden(parent));
      visibility.set(node, hidden);
      return hidden;
    };
    const nativeBox = emptySectionBoxes();
    let previousBottom = articleBox.top,
      sourceEnd = 0,
      boundaryDirty = false;
    const rows = roots.map((root) => {
      const id = root.id || root.dataset.minimapFlowId!,
        old = index.rows[index.byId.get(id) ?? -1],
        saved = preparedRows.get(id),
        reusable = saved && preparedReusable(saved) && !changedRoots.has(id),
        estimate = old?.height ? old : reusable ? saved : fallbackRow(id),
        previousHeight = old?.height || old?.visibleHeight;
      const hidden = isHidden(root);
      // A live-only map follows the displayed article. Opening a card changes
      // the gap before the next summary even when that summary keeps its size.
      // A prepared map can reuse its delivered boxes without laying out
      // offscreen content. Only a locally changed row needs measurement.
      const box = !preparedProfile && !hidden ? nativeBox(root) : null;
      const actualHeight =
        preparedProfile && !hidden && changedRoots.has(id) && virtualBoxIsMeasurable(root)
          ? root.getBoundingClientRect().height
          : 0;
      const estimatedHeight =
        actualHeight ||
        (reusable && saved.height) ||
        previousHeight ||
        estimate?.height ||
        parseFloat(root.style.minHeight) ||
        (root.matches(".section-head")
          ? 160 +
            [...root.querySelectorAll<HTMLElement>("[data-shard]")].reduce(
              (sum, node) => sum + (parseFloat(node.style.minHeight) || 0),
              0,
            )
          : 96);
      const visibleHeight = box?.height ?? estimatedHeight;
      const height = hidden ? 0 : visibleHeight;
      let gap = 0;
      if (height && box) {
        gap = box.top - previousBottom;
        previousBottom = box.bottom;
      } else if (height) {
        gap =
          saved && saved.visible !== false
            ? saved.top - sourceEnd
            : (estimate?.gap ?? saved?.box?.before ?? 16);
      }
      if (saved?.visible !== false && saved) sourceEnd = saved.top + saved.height;
      const exact = !!reusable && !boundaryDirty && saved?.visible !== false;
      boundaryDirty = !height || changedRoots.has(id) || !reusable;
      return {
        id,
        address: saved?.address ?? estimate?.address,
        hidden,
        root,
        bootstrapReady:
          !preparedProfile && root.matches("p,ul,ol,blockquote,header.section-head")
            ? () => residentText(root)
            : undefined,
        height,
        visibleHeight,
        gap,
        exact,
        kind: root.matches(".section-head")
          ? "section"
          : root.matches("h1,h2,h3,h4,h5,h6,[data-rich-heading]")
            ? "heading"
            : root.matches("pre,.source-region")
              ? "code"
              : "content",
        slot: reusable ? saved.slot : undefined,
        subflows: reusable ? saved.subflows : undefined,
      };
    });
    const changed = index.reconcile(rows);
    if (!preparedProfile) nativeLayout.reconcile(index);
    visibleFlows = index.rows.filter((row: Row) => row.height > 0);
    if (changed.geometryChanged || changed.bindingIds.length || changed.addressesChanged) revision++;
    if (changed.topologyChanged) flowProfile = "";
    else {
      for (const id of changed.bindingIds) {
        flowBindings.add(id);
        sourceSubflows.invalidate(index.rows[index.byId.get(id)!].root);
      }
      for (const root of changed.retiredRoots) retiredFlowRoots.add(root);
    }
    geometryDirty = false;
  }
  function prepareSourceFlows(full = false): (() => void)[] {
    if (printing) return [];
    const g = readerGeometry(),
      rect = article.getBoundingClientRect(),
      height = g.content.bottom - g.top;
    const key = [layout, revision, rect.top, g.top, height].join("/");
    if (!full && key === flowViewport && !flowBindings.size && !retiredFlowRoots.size) return [];
    const next = new Set<string>(
      index
        .range(g.top - rect.top - height * 3, g.content.bottom - rect.top + height * 3)
        .map((row: Row) => row.id),
    );
    const same = next.size === activeFlows.size && [...next].every((id) => activeFlows.has(id));
    flowViewport = key;
    const rows: Row[] = full
      ? index.rows
      : [...new Set([...activeFlows, ...next, ...flowBindings])].flatMap((id) => {
          const row = index.rows[index.byId.get(id) ?? -1];
          return row ? [row] : [];
        });
    const operations = rows
      .filter((row) => full || !same || flowBindings.has(row.id))
      .map((row) =>
        prepareVirtualFlow(
          row.root,
          row.height,
          !!row.exact,
          // Losing exact geometry also releases an old offscreen reservation.
          next.has(row.id) || (flowBindings.has(row.id) && !row.exact),
          row.slot,
        ),
      );
    if (full) {
      const current = new Set(roots);
      operations.push(...sourceSubflows.prune(current));
      for (const old of flowRoots) if (!current.has(old)) retiredFlowRoots.add(old);
      flowRoots = current;
      flowProfile = layout;
    } else if (retiredFlowRoots.size) {
      for (const old of retiredFlowRoots) flowRoots.delete(old);
      for (const row of rows) if (flowBindings.has(row.id)) flowRoots.add(row.root);
      operations.push(...sourceSubflows.prune(flowRoots));
    }
    for (const old of retiredFlowRoots)
      if (!flowRoots.has(old)) operations.push(prepareVirtualFlow(old, 1, false, true));
    const phaseRows: Row[] = full
      ? index.rows
      : [...new Set([...next, ...flowBindings])].flatMap((id) => {
          const row = index.rows[index.byId.get(id) ?? -1];
          return row ? [row] : [];
        });
    for (const row of phaseRows) {
      const top = index.top(index.byId.get(row.id)!),
        from = g.top - rect.top - top - height,
        to = g.content.bottom - rect.top - top + height;
      operations.push(...sourceSubflows.prepare(row.root, row.subflows, !!row.exact, from, to));
    }
    activeFlows = next;
    flowBindings.clear();
    retiredFlowRoots.clear();
    return operations.filter((apply) => apply !== unchangedVirtualFlow);
  }
  const readingAnchor = () => {
    if (gestureIndex) return null;
    const g = readerGeometry();
    return captureReadingAnchor(
      document.getElementById("content-wrap")!,
      (g.content.left + g.content.right) / 2,
      (g.top + g.content.bottom) / 2,
    );
  };
  addEventListener(
    "scroll",
    (event) => {
      if (event.target !== document || !index.rows.length) return;
      sourceScrolled = true;
      scheduleSource();
    },
    { signal, passive: true },
  );
  for (const event of ["beforematch", "focusin", "pointerdown", "airi:materialize"])
    article.addEventListener(
      event,
      (event) => {
        for (
          let node = (event.target as Element | null)?.closest<HTMLElement>(
            ".section-head,.source-context,.custom-block,.ctx-phase",
          );
          node && article.contains(node);
          node =
            node.parentElement?.closest<HTMLElement>(
              ".section-head,.source-context,.custom-block,.ctx-phase",
            ) ?? null
        ) {
          prepareVirtualFlow(node, 1, false, true)();
          const id = rootIds.get(node);
          if (id && !activeFlows.has(id)) {
            activeFlows.add(id);
            flowViewport = "";
          }
        }
      },
      { signal, capture: true },
    );
  addEventListener(
    "airi:typography-commit",
    () => {
      if (geometryDirty) syncSourceLayout();
    },
    { signal },
  );
  addEventListener(
    "beforeprint",
    () => {
      printing = true;
      document.documentElement.removeAttribute("data-reader-initial-flow");
      initialSourceStyle?.remove();
      initialSourceStyle = null;
      for (const apply of sourceSubflows.release()) apply();
      for (const root of flowRoots) prepareVirtualFlow(root, 1, false, true)();
    },
    { signal },
  );
  addEventListener(
    "afterprint",
    () => {
      printing = false;
      flowProfile = "";
      flowViewport = "";
      dirty();
    },
    { signal },
  );
  const font = () =>
    parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--font-scale")) || 1;
  let profile = {
    width: 0,
    fontScale: 1,
    theme: "dark" as "dark" | "light",
    codeFontScale: 1,
    dslFontScale: 1,
  };
  function flowAtViewportY(y: number) {
    let low = 0,
      high = visibleFlows.length,
      nearest: { row: Row; box: DOMRect; distance: number } | undefined;
    while (low < high) {
      const middle = (low + high) >>> 1,
        row = visibleFlows[middle],
        box = row.root.getBoundingClientRect();
      if (!box.width) return;
      if (y >= box.top && y < box.bottom) return { row, box };
      // A collapsed shard with a real flow coordinate still divides the
      // search, even though it cannot itself supply a reading fraction.
      const distance = y < box.top ? box.top - y : y - box.bottom;
      if (box.height && (!nearest || distance < nearest.distance)) nearest = { row, box, distance };
      if (y < box.top) high = middle;
      else low = middle + 1;
    }
    return nearest;
  }
  function addressAt(g: ReturnType<typeof readerGeometry>, y: number) {
    const x = (g.content.left + g.content.right) / 2;
    let box = readingRoot?.isConnected ? readingRoot.getBoundingClientRect() : null;
    // Most scrolling/typography frames stay in the same native flow block.
    // Re-hit-testing the entire document also traverses/raster-prepares the
    // mirror being replaced. Keep this actual DOM owner while it covers the
    // reading point, then resolve a new owner only at a real block boundary.
    let id = readingRoot && rootIds.get(readingRoot),
      row = id ? index.rows[index.byId.get(id) ?? -1] : undefined;
    let sample = y;
    if (!box || !box.width || y < box.top || y >= box.bottom || row?.root !== readingRoot) {
      const distance = (g.content.bottom - g.top) / 4;
      row = undefined;
      for (const point of [y, y - distance, y + distance]) {
        let owner: Element | null = document.elementFromPoint(x, point);
        while (owner && owner !== article && !rootIds.has(owner)) owner = owner.parentElement;
        id = owner && rootIds.get(owner);
        if (!id) continue;
        row = index.rows[index.byId.get(id) ?? -1];
        if (!row?.height) continue;
        sample = point;
        break;
      }
      readingRoot = row?.root ?? null;
      box = readingRoot?.getBoundingClientRect() ?? null;
      if (!row?.height || !box?.height) {
        // An evicted or waiting source can leave only a structural shell under
        // the pointer. Continue in the same source coordinates using its DOM
        // slot, so loading the row cannot move the camera onto a different band.
        const slot = flowAtViewportY(y);
        if (slot) {
          row = slot.row;
          box = slot.box;
          readingRoot = row.root;
          sample = Math.max(box.top, Math.min(y, box.bottom));
        }
      }
    }
    if (!row?.height || !box?.height) return y - article.getBoundingClientRect().top;
    const position = index.position({
      id: row.id,
      fraction: Math.max(0, Math.min(1, (sample - box.top) / box.height)),
    });
    return position === null ? y - article.getBoundingClientRect().top : position + y - sample;
  }
  for (const event of ["resize", "airi:reading-render-styles", "airi:typography-style-change"])
    addEventListener(event, dirty, { signal });
  const cssEnvironment = observeMinimapCssEnvironment(
    readingLiveCss,
    () => {
      syncEnvironment();
      dirty();
    },
    signal,
  );
  const overlayLayoutReasons = new Set([
    "settings",
    "guide-place",
    "guide-close",
    "info-preview",
    "info-close",
    "cv-hover",
    "cv-hover-bounds",
    "dsl-detail",
    "dsl-detail-close",
    "section-related-open",
    "section-related-close",
  ]);
  addEventListener(
    "airi:reader-layout",
    (event) => {
      const reasons = (event as CustomEvent).detail?.reasons ?? [];
      if (
        reasons.every(
          (reason: string) =>
            overlayLayoutReasons.has(reason) ||
            /materialized|evicted|heading-mount|heading-unmount|bounds|overlay|topbar/.test(reason),
        )
      )
        return;
      remeasure();
    },
    { signal },
  );
  const detailStates = new WeakMap<HTMLDetailsElement, boolean>();
  const rememberDetails = (root: HTMLElement) => {
    for (const node of root.querySelectorAll("details")) detailStates.set(node, node.open);
  };
  rememberDetails(article);
  const structureChanged = (event?: Event) => {
    // An enclosing section fold only removes intervals. An internal component
    // fold changes its owning block and must not reuse that block's old pixels.
    const detail = (event as CustomEvent<{ body?: Element; bodies?: Element[] }>)?.detail,
      targets = detail?.bodies ?? [detail?.body ?? event?.target],
      affected = new Set<string>();
    for (const target of targets) {
      if (!(target instanceof Element)) continue;
      const id = rowOwner(target);
      if (id) affected.add(id);
      if (target.hasAttribute("data-section-body")) {
        const heading = document.getElementById(target.getAttribute("data-section-body")!);
        const head = heading?.closest(".section-head") ?? heading,
          headId = head && rootIds.get(head);
        if (headId) affected.add(headId);
      }
    }
    for (const id of affected) changedRoot(id, true);
    if (event?.type === "compiler:patch-committed") {
      if (!resident && (event as CustomEvent).detail?.preparedDelivery) {
        prepared = readLiveProfiles();
        preparedTopology = true;
        preparedProfile = null;
        geometryProfile = "";
        flowViewport = "";
        if (changedRoots.size) pixelRevision++;
        changedRoots.clear();
        presentationScanPending = true;
        fallbackRows = undefined;
      } else {
        preparedTopology = false;
        for (const row of roots) changedRoot(rootIds.get(row)!, true);
      }
      structureRevision++;
      topology = true;
      dirty();
    } else {
      // Folded descendants keep their source addresses and any existing
      // pixels. Only the disclosure's own row has new content to paint.
      remeasure();
    }
  };
  for (const event of [
    "airi:section-visibility",
    "airi:context-visibility",
    "airi:dsl-source-visibility-changed",
    "compiler:patch-committed",
  ])
    addEventListener(event, structureChanged, { signal });
  article.addEventListener(
    "toggle",
    (event) => {
      const node = event.target;
      if (!(node instanceof HTMLDetailsElement) || detailStates.get(node) === node.open) return;
      detailStates.set(node, node.open);
      // Discover the body's rows on first expansion. Subsequent toggles can
      // reuse those rows until another layout rebuilds the closed card.
      if (node.open && deferredCards.delete(node)) topology = true;
      structureChanged(event);
    },
    { capture: true, signal },
  );
  // Materialization only renews DOM bindings here. The existing observer
  // publishes laid-out border boxes after the browser batches these writes.
  const refine = (event: Event) => {
    const root = (event as CustomEvent).detail?.root as HTMLElement | undefined;
    if (!root) return;
    rememberDetails(root);
    if (event.type === "airi:content-materialized") {
      evictedContextOutlines.delete(root);
      evictedViewShards.delete(root);
      const id = rowOwner(root);
      const row = id && index.rows[index.byId.get(id) ?? -1];
      if (row) updateRowView(row.id, row.root);
      if (id && !changedRoots.has(id) && alteredFolds(root).length) {
        changedRoot(id);
        geometryDirty = true;
      }
    }
    let owner: Element | null = root;
    while (owner && owner !== article && !rootIds.has(owner)) owner = owner.parentElement;
    if (owner instanceof HTMLElement) {
      sourceSubflows.invalidate(owner);
      flowViewport = "";
      invalidate();
      scheduleSource();
    }
  };
  const contentWrap = document.getElementById("content-wrap") ?? article;
  const documentScrollTarget = scrollTargetId(contentWrap);
  for (const event of ["airi:content-materialized", "airi:content-evicted"])
    contentWrap.addEventListener(event, refine, { signal });
  contentWrap.addEventListener(
    "airi:content-evicting",
    (event) => {
      const root = (event as CustomEvent<{ root: HTMLElement }>).detail.root;
      if ([...root.querySelectorAll<HTMLElement>("[data-code-scroll-left]")].some(hasCustomMinimapView))
        evictedViewShards.add(root);
      const kinds = (["source", "section"] as const).filter((kind) =>
        root.querySelector(openContextOutlineSelector(kind)),
      );
      if (kinds.length) evictedContextOutlines.set(root, kinds);
    },
    { signal },
  );
  addEventListener(
    "airi:context-outline-layout",
    (event) => {
      const kinds = (event as CustomEvent<readonly ContextOutlineKind[]>).detail;
      if (!kinds.length) return;
      const affected = new Set<string>();
      const noteOwner = (target: Element) => {
        const id = rowOwner(target);
        if (id) affected.add(id);
      };
      for (const body of article.querySelectorAll(kinds.map(openContextOutlineSelector).join(",")))
        noteOwner(body);
      for (const [root, dependencies] of evictedContextOutlines) {
        if (!article.contains(root)) evictedContextOutlines.delete(root);
        else if (dependencies.some((kind) => kinds.includes(kind))) noteOwner(root);
      }
      if (!affected.size) return;
      // The mirror inherits the current columns. Only rows which actually
      // contain those columns need new pixels; subsequent rows move in the index.
      for (const id of affected) changedRoot(id, true);
      remeasure();
    },
    { signal },
  );
  const typography = new MutationObserver((records) => {
    if (
      records.some((record) => {
        if (record.attributeName === "class")
          return (
            minimapAuthorClasses(record.oldValue ?? "") !==
            minimapAuthorClasses((record.target as HTMLElement).className)
          );
        if (record.attributeName === "style")
          return (
            minimapAuthorInlineStyle(record.oldValue ?? "", false).cssText !==
            minimapAuthorInlineStyle((record.target as HTMLElement).style.cssText, false).cssText
          );
        return (
          record.attributeName === "data-theme" || minimapEnvironmentAttribute(record.attributeName!, false)
        );
      })
    )
      dirty();
  });
  typography.observe(document.documentElement, { attributes: true, attributeOldValue: true });
  typography.observe(document.body, { attributes: true, attributeOldValue: true });
  signal.addEventListener("abort", () => typography.disconnect(), { once: true });
  function syncSourceLayout(): boolean {
    // A map frame can already have consumed the source scroll. The separate
    // source frame only needs to cover a hidden map or another active pane.
    sourceScrolled = false;
    // The source editor hides this article. Its font events may mark drawing
    // inputs dirty, but zero-width layout cannot replace the retained document
    // profile or its geometry. Returning to the document performs the read.
    if (activeReadingSurface() !== "document") return false;
    const rect = article.getBoundingClientRect();
    const scales = readingComponentScales(),
      theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    fontStamp ||= readingFontSignature(article);
    fontEnvironment ||= readingFontEnvironment(article);
    const chrome = minimapReaderChrome(article);
    if (chrome !== authorChrome) {
      authorChrome = chrome;
      authorStamp = "";
    }
    // Context column preferences reach both native trees through inheritance.
    // Only open Context rows need fresh geometry and pixels for those changes.
    const authorEnvironment = (authorStamp ||= minimapAuthorEnvironment(false)),
      cssStamp = cssEnvironment(),
      stylesheet = readingStylesheetIdentity();
    // Native mirrors reflow with the layout viewport. A pinch crops those
    // same rows; only delivered profiles use the visual size for selection.
    const viewport = prepared.length ? window.visualViewport : null;
    const next = [
      authorEnvironment,
      cssStamp,
      stylesheet,
      rect.width,
      font(),
      scales.codeFontScale,
      scales.dslFontScale,
      theme,
      innerWidth,
      innerHeight,
      viewport?.width,
      viewport?.height,
      devicePixelRatio,
      fontStamp,
      structureRevision,
    ].join("/");
    if (layout !== next) {
      layout = next;
      nativeLayout.reset();
      topology = true;
      geometryDirty = true;
      profile = { width: rect.width, fontScale: font(), theme, ...scales };
      const targetProfile = {
        ...profile,
        dpr: devicePixelRatio || 1,
        viewportWidth: innerWidth,
        viewportHeight: innerHeight,
        viewportCssWidth: viewport?.width ?? innerWidth,
        viewportCssHeight: viewport?.height ?? innerHeight,
        fontSignature: fontStamp,
        fontEnvironment,
        authorEnvironment,
        cssEnvironment: cssStamp,
        stylesheet,
      };
      const selected = selectMinimapProfile(prepared, targetProfile);
      preparedProfile = selected.prepared;
      preparedReusable = selected.reusable;
      preparedReusableCount = selected.reusableCount;
      preparedRows = new Map((preparedProfile?.rows ?? []).map((row: any) => [row.id, row]));
      const incompatible = (preparedProfile?.rows ?? [])
        .filter((row: { id: string }) => !preparedReusable(row))
        .map((row: { id: string }) => row.id);
      if (
        incompatible.length !== incompatibleRows.length ||
        incompatible.some((id: string, index: number) => id !== incompatibleRows[index])
      )
        pixelRevision++;
      incompatibleRows = incompatible;
      if (
        preparedTopology &&
        !presentationScanPending &&
        !changedRoots.size &&
        preparedProfile &&
        preparedReusableCount === preparedProfile.rows.length &&
        roots.length === preparedProfile.rows.length &&
        roots.every((root, i) => (root.id || root.dataset.minimapFlowId) === preparedProfile.rows[i].id)
      )
        topology = false;
    }
    // A newly delivered native profile must see existing interactive views
    // before it can reserve source boxes or reuse their default pixels.
    if (presentationScanPending) rebuild();
    let geometryAnchor: ReturnType<typeof captureReadingAnchor> | null = null;
    if (preparedProfile && geometrySelection !== layout) {
      geometrySelection = layout;
      const rows = preparedProfile.rows.filter(
        (row: any) => preparedReusable(row) && !changedRoots.has(row.id),
      );
      // Color-specific fragments can share exactly the same native boxes. A
      // theme commit must not rewrite every reader placeholder or restore its
      // anchor when the selected boxes have not changed. Include the actual
      // geometry, rather than assuming author themes always use equal metrics.
      const nextGeometry = JSON.stringify([
        rect.width,
        profile.fontScale,
        profile.codeFontScale,
        profile.dslFontScale,
        rows.map((row: any) => [row.id, row.box ?? row.height, row.headings, row.shards, row.components]),
      ]);
      if (geometryProfile !== nextGeometry) {
        geometryAnchor = readingAnchor();
        applyPreparedReadingGeometry(article, [
          {
            key: "live-" + ++geometrySerial,
            profile: { ...preparedProfile.profile, ...profile, fontSignature: fontStamp, fontEnvironment },
            shards: [
              ...rows
                .filter((row: any) => row.id.startsWith("airi-shard-"))
                .map((row: any) => [row.id, row.box ?? row.height]),
              ...rows.flatMap((row: any) => (row.shards ?? []).map(([id, box]: any) => [id, box])),
            ],
            headings: rows.flatMap((row: any) => row.headings ?? []),
            components: [
              ...rows
                .filter((row: any) => row.components?.length)
                .map((row: any) => [row.id, row.components]),
              ...rows.flatMap((row: any) =>
                (row.shards ?? []).map(([id, , components]: any) => [id, components]),
              ),
            ],
            residents: [],
          },
        ]);
        geometryProfile = nextGeometry;
      }
    }
    if (topology) rebuild();
    // Mounting a cold shard can move later cards without resizing those cards.
    // Reconcile their native positions when the article extent actually changes.
    else if (geometryDirty || (!preparedProfile && rect.height !== measuredArticleHeight)) measure();
    const initialFlows = document.documentElement.hasAttribute("data-reader-initial-flow");
    const flows = prepareSourceFlows(flowProfile !== layout);
    if (flows.length || initialFlows || initialSourceStyle) {
      geometryAnchor ??= readingAnchor();
      document.documentElement.removeAttribute("data-reader-initial-flow");
      initialSourceStyle?.remove();
      initialSourceStyle = null;
      for (const apply of flows) apply();
    }
    if (geometryAnchor) restoreReadingAnchor(geometryAnchor);
    return true;
  }
  function snapshot(mapWidth: number, mapHeight: number): ReadingSurfaceSnapshot | null {
    if (!syncSourceLayout()) return null;
    const g = readerGeometry(),
      { top: visibleTop, bottom: visibleBottom } = intersectViewport(g.content),
      height = Math.max(1, visibleBottom - visibleTop);
    const nativeBox = !preparedProfile ? article.getBoundingClientRect() : null;
    // Trailing space (e.g. a wallpaper reveal) is scrollable at the same
    // scale as the article. It has no mirror rows of its own.
    const end = nativeBox
      ? Math.max(nativeBox.bottom, contentWrap.getBoundingClientRect().bottom) - nativeBox.top
      : 0;
    const top = nativeBox
      ? projectMinimapPosition(index, nativeLayout.index, visibleTop - nativeBox.top)
      : addressAt(g, visibleTop + height / 2) - height / 2;
    return {
      provider: "document",
      scrollTargetId: documentScrollTarget,
      sourceIdentity: article,
      profile: layout,
      revision,
      total: Math.max(1, nativeBox ? projectMinimapPosition(index, nativeLayout.index, end) : index.total),
      viewportTop: Math.max(0, top),
      viewportHeight: height,
      documentProgress: document.documentElement.hasAttribute("data-reader-touch")
        ? { position: documentScrollPosition(), maximum: documentScrollMaximum() }
        : undefined,
      sourceWidth: width,
      nativeOnly: !preparedProfile,
      width: mapWidth,
      height: mapHeight,
    };
  }
  return {
    id: "document",
    snapshot,
    rowRevision: (id) => changedRoots.get(id),
    presentationRow(target) {
      if (!article.contains(target)) return;
      if (topology) rebuild();
      const id = rowOwner(target),
        row = id ? index.rows[index.byId.get(id) ?? -1] : undefined;
      if (row && target instanceof HTMLElement) {
        if (hasCustomMinimapView(target)) setViewRoot(row.id, true);
        else if (viewRoots.has(row.id)) updateRowView(row.id, row.root);
      }
      return row;
    },
    invalidatePresentation(target) {
      if (!article.contains(target)) return;
      if (topology) rebuild();
      let owner: Element | null = target;
      while (owner && owner !== article && !rootIds.has(owner)) owner = owner.parentElement;
      const id = owner && rootIds.get(owner);
      if (!id) return;
      let geometryChanged = !changedRoots.has(id);
      changedRoot(id, true);
      const row = index.rows[index.byId.get(id) ?? -1];
      if (row) {
        prepareVirtualFlow(row.root, 1, false, true)();
        if (row.exact || row.slot !== undefined || row.subflows !== undefined) flowBindings.add(id);
        row.exact = false;
        row.slot = undefined;
        row.subflows = undefined;
        if (virtualBoxIsMeasurable(row.root)) {
          const height = row.root.getBoundingClientRect().height;
          if (height > 0 && index.update(id, height)) {
            if (!preparedProfile) nativeLayout.update(row);
            flowBindings.add(id);
            geometryChanged = true;
          }
        }
      }
      if (geometryChanged) {
        flowViewport = "";
        revision++;
      }
      invalidate();
      return id;
    },
    range: (from, to) => mapIndex().range(from, to),
    overview: () => {
      if (!preparedProfile) return null;
      // A measurement notification or fresh DOM binding does not change atlas
      // placement. Actual boxes, compatible pixels and explicit captures do.
      if (
        placedProfile !== preparedProfile ||
        placedRevision !== index.revision ||
        placedPixels !== pixelRevision
      ) {
        placedOverview = placeOverview(
          index,
          preparedProfile,
          new Set([...changedRoots.keys(), ...viewRoots, ...incompatibleRows]),
        );
        placedProfile = preparedProfile;
        placedRevision = index.revision;
        placedPixels = pixelRevision;
      }
      return placedOverview;
    },
    position: (id) => mapIndex().top(index.byId.get(id) ?? 0),
    row: (id) => mapIndex().rows[index.byId.get(id) ?? -1],
    commit(entries) {
      if (!preparedProfile) {
        let changed = false;
        for (const { row, fragment } of entries)
          if (nativeLayout.measure(row, fragment.height)) changed = true;
        if (changed) revision++;
        return changed;
      }
      entries = entries.filter(
        ({ row, fragment }) => !row.exact || Math.abs(row.height - fragment.height) > 1 / 64,
      );
      // Exact build geometry was already installed in the shared reader skeleton.
      // A newly decoded mirror does not need to touch that skeleton again.
      if (!entries.length) return false;
      let anchor: ReturnType<typeof readingAnchor> | undefined;
      const beforeLayoutChange = () => {
        if (anchor === undefined) anchor = readingAnchor();
      };
      const affected = new Map<number, number | null>();
      const flows = entries.map(({ row, fragment }) =>
        prepareVirtualFlow(row.root, fragment.height, true, activeFlows.has(row.id), row.slot),
      );
      for (const apply of flows) {
        if (apply === unchangedVirtualFlow) continue;
        beforeLayoutChange();
        apply();
      }
      for (const { row, fragment } of entries) {
        const i = index.byId.get(row.id);
        const committed = i === undefined ? undefined : index.rows[i];
        if (committed) {
          if (!committed.exact || committed.subflows !== fragment.subflows) flowBindings.add(row.id);
          committed.subflows = fragment.subflows;
          committed.exact = true;
          sourceSubflows.invalidate(row.root);
          flowViewport = "";
        }
        seedVirtualComponents(row.root, fragment.components, beforeLayoutChange);
        for (const [id, height, inset] of fragment.headings ?? []) {
          const heading = document.getElementById(id);
          if (heading && heading.dataset.richHeadingReady !== "1")
            reserveVirtualHeading(heading, height, inset, beforeLayoutChange);
        }
        for (const [id, box, components] of fragment.shards ?? []) {
          const source = document.getElementById(id);
          if (source) {
            seedVirtualComponents(source, components, beforeLayoutChange);
            commitVirtualBox(source, box, beforeLayoutChange);
          }
        }
        if (row.root.matches("[data-shard]") && fragment.box)
          commitVirtualBox(row.root, fragment.box, beforeLayoutChange);
        if (i !== undefined) placementRows(affected, i, null);
      }
      measurePlacements(affected);
      if (anchor) restoreReadingAnchor(anchor);
      revision++;
      return true;
    },
    begin: () => {
      cancelDocumentScrub();
      // Freeze both coordinates for this gesture. Cold rows can finish
      // preparing while the finger stays at the same address.
      gestureIndex = new MinimapLayoutIndex(index.rows);
      gestureMap = preparedProfile ? gestureIndex : new MinimapLayoutIndex(nativeLayout.index.rows);
      const maximum = documentScrollMaximum();
      scrollOrigin = { top: Math.max(0, Math.min(maximum, documentScrollPosition())), maximum };
    },
    end: (cancelled) => {
      gestureMap = gestureIndex = null;
      scrollOrigin = undefined;
      if (cancelled) cancelDocumentScrub();
      else finishDocumentScrub();
    },
    layout(fragments) {
      for (const fragment of fragments) {
        invalidateBootstrapFragment(fragment);
        releaseMinimapSubflows(fragment.element);
        fragment.element.style.removeProperty("content-visibility");
        fragment.element.style.width = profile.width + "px";
        for (const name of ["--font-scale", "--code-font-scale", "--dsl-font-scale"])
          fragment.element.style.removeProperty(name);
        const id = fragment.element.dataset.minimapAddress,
          sourceRoot = id ? index.rows[index.byId.get(id) ?? -1]?.root : undefined;
        if (sourceRoot && fragment.content) copyShardFolds(sourceRoot, fragment.content);
        if (sourceRoot)
          for (const button of fragment.element.querySelectorAll<HTMLElement>("[data-section-toggle]")) {
            const source = sourceRoot.querySelector(
              '[data-section-toggle="' + CSS.escape(button.dataset.sectionToggle!) + '"]',
            );
            if (source)
              for (const name of ["aria-expanded", "aria-label"]) {
                const value = source.getAttribute(name);
                if (value !== null) button.setAttribute(name, value);
              }
          }
        for (const clone of fragment.element.querySelectorAll<HTMLElement>("[data-minimap-origin-id]")) {
          const source = document.getElementById(clone.dataset.minimapOriginId!);
          if (!source) continue;
          if (source instanceof HTMLDetailsElement && clone instanceof HTMLDetailsElement)
            clone.open = source.open;
          if (source.matches("[data-section-body],[data-context-body]")) clone.hidden = source.hidden;
        }
      }
      // All width/fold writes precede typography reads, then one layout serves
      // every fragment measurement. Per-fragment write/read loops forced a full
      // shared shadow layout repeatedly during the first size change.
      const elements = fragments.map((fragment) => fragment.element);
      const transforms = new Map<HTMLElement, string>();
      for (const { parentElement } of elements) {
        if (!parentElement?.style.transform || transforms.has(parentElement)) continue;
        transforms.set(parentElement, parentElement.style.transform);
        parentElement.style.transform = "scale(1)";
      }
      try {
        // Text ranges report painted coordinates. Keep the camera out of
        // these synchronous measurements, which write widths in layout pixels.
        layoutCodeProjections(elements);
        layoutNativeTextComponents(elements);
      } finally {
        for (const [parent, transform] of transforms) parent.style.transform = transform;
      }
      for (const fragment of fragments) {
        if (fragment.content && fragment.element.parentElement) {
          const transform = getComputedStyle(fragment.element.parentElement).transform,
            scale = transform === "none" ? 1 : new DOMMatrix(transform).m22;
          const box = fragment.content.getBoundingClientRect(),
            host = fragment.element.getBoundingClientRect();
          if (scale > 0) {
            fragment.subflows = measureMinimapSubflows(fragment.element, fragment.content, scale);
            fragment.headings = [
              ...fragment.element.querySelectorAll<HTMLElement>(
                "[data-rich-heading][data-minimap-origin-id]",
              ),
            ].map((node) => [
              node.dataset.minimapOriginId!,
              node.getBoundingClientRect().height / scale,
              virtualHeadingInset(node),
            ]);
            fragment.shards = [
              ...fragment.element.querySelectorAll<HTMLElement>("[data-minimap-shard-address]"),
            ].map((node) => [
              node.dataset.minimapShardAddress!,
              { ...measureVirtualBox(node), height: node.getBoundingClientRect().height / scale },
              [...node.querySelectorAll(".custom-block,.source-context")].map(
                (child) => child.getBoundingClientRect().height / scale,
              ),
            ]);
            fragment.components = [...fragment.content.querySelectorAll(".custom-block,.source-context")].map(
              (node) => node.getBoundingClientRect().height / scale,
            );
            fragment.height = box.height / scale;
            fragment.origin = (box.top - host.top) / scale;
            fragment.box = { ...measureVirtualBox(fragment.content), height: fragment.height };
          }
        }
      }
    },
    preparedIdentity: (row) =>
      preparedReusable(preparedRows.get(row.id)) && !changedRoots.has(row.id)
        ? minimapPlacementIdentity(preparedRows.get(row.id))
        : undefined,
    bootstrap(row, existing) {
      if (!preparedProfile && row.bootstrapReady?.()) {
        if (!ancestorBatch) {
          ancestorBatch = new Map();
          queueMicrotask(() => {
            ancestorBatch = undefined;
          });
        }
        // Keep the same disclosure shells, namespace and inert markup as the
        // full native mirror. These rows need no resource or component mount.
        const { host, firstElement } = createReadingFragmentTree(
          {
            version: 1,
            html: residentMinimapText(row.root),
            ancestors: minimapAncestorInputs(row.root, article, ancestorBatch),
            articleAttributes: [...article.attributes].map(({ name, value }) => [name, value]),
            palette: [],
          },
          profile,
        );
        Object.assign(host.style, { position: "absolute", left: "0", zIndex: "", height: "auto" });
        host.dataset.minimapNeedsLayout = "";
        return {
          element: host,
          content: firstElement as HTMLElement,
          height: row.height,
          origin: 0,
          dispose: () => host.remove(),
        };
      }
      if (changedRoots.has(row.id) || hasEvictedView(row.root)) return null;
      if (preparedReusable(preparedRows.get(row.id))) {
        const fragment = restoreBootstrapFragment(preparedRows.get(row.id), existing);
        if (fragment && fragment !== existing)
          fragment.syncView = captureMinimapFigureProjection(row.root)(fragment.element, () => {
            fragment.viewFlowChanged = true;
          });
        fragment?.syncView?.();
        return fragment;
      }

      // Cached markup is also a pure native layout input. An unseen width/font
      // can reflow the necessary plain-content band without decoding any payload.
      // Procedural coordinates require their component's actual layout pass.
      const candidate = fallbackRow(row.id),
        fragment = candidate && restoreBootstrapFragment(candidate);
      if (!fragment) return null;
      if (containsLayoutOwner(fragment.element, ASYNC_LAYOUT_SELECTOR)) {
        fragment.dispose();
        return null;
      }
      fragment.syncView = captureMinimapFigureProjection(row.root)(fragment.element, () => {
        fragment.viewFlowChanged = true;
      });
      fragment.element.dataset.minimapNeedsLayout = "";
      return fragment;
    },
    async prefetchSource(row, lifetime) {
      const reusable = !changedRoots.has(row.id) && !hasEvictedView(row.root);
      if (reusable && (preparedReusable(preparedRows.get(row.id)) || fallbackRow(row.id))) return;
      await prefetchMinimapFragment(row.root, lifetime);
    },
    async prepare(row, lifetime) {
      const bindView = captureMinimapFigureProjection(row.root);
      const attach = (fragment: ReadingLiveFragment) => {
        fragment.syncView = bindView(fragment.element, () => {
          fragment.viewFlowChanged = true;
        });
        return fragment;
      };
      const reusable = !changedRoots.has(row.id) && !hasEvictedView(row.root);
      const saved = reusable && preparedReusable(preparedRows.get(row.id)) && preparedRows.get(row.id);

      if (saved)
        return attach({
          ...restorePreparedFragment(await readPreparedFragment(saved, lifetime), saved.placement),
          preparedIdentity: minimapPlacementIdentity(saved),
        });
      if (reusable) {
        const value = fallbackRow(row.id),
          fragment = value && restoreBootstrapFragment(value);
        if (fragment) {
          invalidateBootstrapFragment(fragment);
          if (fragment.content) copyShardFolds(row.root, fragment.content);
          return attach(await reflowPreparedFragment(fragment, profile, lifetime, stage));
        }
      }
      // Keep embedded images outside the markup byte budget. Large covers
      // and screenshots should not prevent the rest of the band from drawing.
      const inlineImages = new Map<string, number>();
      const resource = await minimapFragment(row.root, article, lifetime, undefined, undefined, inlineImages),
        folds = new Map<string, boolean>();
      if (inlineImages.size) resource.inlineImages = [...inlineImages.keys()];
      for (const node of row.root.querySelectorAll<HTMLElement>(
        "details[id],[data-section-body][id],[data-context-body][id]",
      ))
        folds.set(node.id, node instanceof HTMLDetailsElement ? node.open : !node.hidden);
      return attach(await mountReadingFragment(resource, profile, lifetime, folds, undefined, stage));
    },
    navigateEdge(end) {
      cancelDocumentScrub();
      navigateDocumentEdge(end);
    },
    navigate(center, final, surface, touchDrag) {
      if (touchDrag && scrollOrigin) {
        // A folded card or a newly mounted shard can have a different height
        // from its mirror. Map a drag from the native scroll position where
        // the finger landed to the native end in that direction.
        const viewport = Math.min(surface.viewportHeight, surface.total);
        const maximum = surface.total - viewport;
        let requested = center - viewport / 2;
        if (touchDrag === "track") {
          // The rail spans the native document, including newly measured
          // shards. Only the picture uses the frozen row coordinates below.
          const fraction = maximum > 0 ? Math.max(0, Math.min(1, requested / maximum)) : 0;
          if (final && (fraction === 0 || fraction === 1)) {
            cancelDocumentScrub();
            navigateDocumentEdge(fraction === 1);
          } else scrubDocumentTo(fraction * documentScrollMaximum());
          return;
        }
        let origin = Math.max(0, Math.min(surface.viewportTop, maximum));
        if (surface.nativeOnly && gestureMap && gestureIndex) {
          requested = projectMinimapPosition(gestureMap, gestureIndex, requested);
          origin = projectMinimapPosition(gestureMap, gestureIndex, origin);
        }
        const delta = requested - origin;
        if (surface.nativeOnly) {
          let target = scrollOrigin.top + delta;
          const address =
            gestureIndex && requested < gestureIndex.total ? gestureIndex.locate(requested) : null;
          if (gestureIndex && address) {
            const row = gestureIndex.rows[address.index];
            const box = row.root?.isConnected ? row.root.getBoundingClientRect() : null;
            // Mounting a shard can move this address without moving the finger.
            if (box?.height)
              target +=
                box.top -
                article.getBoundingClientRect().top -
                gestureIndex.top(address.index) +
                address.fraction * (box.height - row.height);
          }
          scrubDocumentTo(target);
          return;
        }
        const remaining = delta >= 0 ? maximum - origin : origin;
        if (!remaining || !delta) {
          scrubDocumentTo(scrollOrigin.top);
          return;
        }
        const distance = delta > 0 ? Math.max(0, scrollOrigin.maximum - scrollOrigin.top) : scrollOrigin.top;
        scrubDocumentTo(scrollOrigin.top + (delta / remaining) * distance);
        return;
      }
      const navigationIndex = gestureMap ?? mapIndex(),
        address = navigationIndex.locate(center);
      if (!address) return;
      const root = navigationIndex.rows[address.index].root as HTMLElement;
      if (final) {
        cancelDocumentScrub();
        void navigateToReadingTarget(root, {
          fraction: address.fraction,
          offset: -surface.viewportHeight / 2 + 12,
        });
        return;
      }
      prepareVirtualFlow(root, 1, false, true)();
      activeFlows.add(navigationIndex.rows[address.index].id);
      flowViewport = "";
      const rect = root.getBoundingClientRect();
      scrubDocumentTo(
        documentPositionFromWindow(
          scrollY +
            rect.top +
            address.fraction * rect.height -
            intersectViewport(readerGeometry().content).top -
            surface.viewportHeight / 2,
        ),
      );
    },
  };
}
function sidebarSource(
  id: string,
  signal: AbortSignal,
  stage: HTMLElement,
  invalidate: () => void,
): LiveProvider {
  let revision = 0,
    presentationRevision = 0,
    measuring = false,
    gesture = false,
    measurement: AbortController | undefined,
    fontSignature = "";
  const measurements = new Map<string, number>();
  for (const event of [
    id === "right" ? "airi:right-results-layout" : "airi:sidebar-layout",
    "resize",
    "airi:typography-commit",
    "airi:reading-render-styles",
    "compiler:patch-committed",
  ])
    addEventListener(
      event,
      (event) => {
        const detail = (event as CustomEvent).detail;
        if (event.type === "airi:sidebar-layout" && detail?.surface !== id) return;
        revision++;
        if (event.type === "resize") {
          // A taller camera can keep the same native rows. The snapshot
          // compares the sidebar's actual content width and typography.
          fontSignature = "";
          return;
        }
        if (detail?.appearance || (!measuring && !detail?.geometry)) {
          measurement?.abort();
          measurements.clear();
        }
        if (!measuring && !detail?.geometry) {
          if (id !== "bookmarks" || event.type !== "airi:sidebar-layout") presentationRevision++;
          fontSignature = "";
          invalidate();
        }
      },
      { signal },
    );
  let sourceRevision = -1,
    currentSource: any;
  const bookmarkRevisions = new Map<string, { appearance?: string; revision: number }>();
  let observedList: HTMLElement | null = null;
  const listObserver =
    id === "bookmarks"
      ? new MutationObserver(() => {
          // The committed stack is authoritative, including drag placeholders and
          // deletions. Its pixels cannot depend only on a separate layout event.
          revision++;
          invalidate();
        })
      : null;
  signal.addEventListener("abort", () => listObserver?.disconnect(), { once: true });
  const provider = () => {
    const outline = id === "context" ? focusedContextOutline() : null;
    if (id === "context" && outline !== (currentSource?.element ?? null)) {
      revision++;
      presentationRevision++;
      fontSignature = "";
      measurements.clear();
      pendingMeasurements.clear();
    }
    if (sourceRevision !== revision) {
      sourceRevision = revision;
      currentSource =
        id === "context"
          ? contextOutlineSurface(outline)
          : id === "right"
            ? rightResultSurface()
            : (window as any).__airiSidebar?.surface(id);
      if (id === "bookmarks" && currentSource) {
        const rows: { key: string; appearance?: string }[] = currentSource.range(-Infinity, Infinity),
          visible = new Set(rows.map(({ key }) => key));
        for (const key of bookmarkRevisions.keys()) if (!visible.has(key)) bookmarkRevisions.delete(key);
        for (const { key, appearance } of rows) {
          const previous = bookmarkRevisions.get(key);
          if (!previous || previous.appearance !== appearance)
            bookmarkRevisions.set(key, { appearance, revision });
        }
      }
    }
    if (listObserver && currentSource?.element !== observedList) {
      listObserver.disconnect();
      observedList = currentSource?.element ?? null;
      if (observedList)
        listObserver.observe(observedList, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ["data-bookmark-id"],
        });
    }
    return currentSource;
  };
  document.fonts.addEventListener(
    "loadingdone",
    () => {
      const element = provider()?.element;
      if (!element || !fontSignature) return;
      const next = readingFontSignature(element);
      if (next !== fontSignature) {
        fontSignature = next;
        presentationRevision++;
        revision++;
        measurement?.abort();
        measurements.clear();
        invalidate();
      }
    },
    { signal },
  );
  let current: ReadingSurfaceSnapshot | null = null,
    prepared: any = null,
    placed: any = null,
    placedRevision = -1;
  let logicalOwner: unknown,
    logical: ReturnType<typeof logicalSidebarMinimap> | undefined,
    logicalLifetime: AbortController | undefined,
    logicalNavigation: AbortController | undefined;
  const commitLogicalMeasurements = () => {
    if (!logical || !measurements.size || gesture) return;
    measurement?.abort();
    const task = new AbortController(),
      lifetime = AbortSignal.any([signal, task.signal, logicalLifetime!.signal]),
      values = [...measurements].map(([id, height]) => ({ id, height }));
    measurement = task;
    void logical
      .measure(values, lifetime)
      .catch((error) => {
        if (!lifetime.aborted && error?.name !== "AbortError") console.error("侧栏地图局部测量未完成", error);
      })
      .finally(() => {
        if (measurement === task) {
          measurements.clear();
          measurement = undefined;
        }
      });
  };
  signal.addEventListener(
    "abort",
    () => {
      logicalLifetime?.abort();
      logicalNavigation?.abort();
      measurement?.abort();
    },
    { once: true },
  );
  const sourceOwners = new WeakMap<ReadingLiveFragment, RightResultSurface>();
  const refreshed = new WeakMap<ReadingLiveFragment, number>();
  const pendingMeasurements = new Map<RightResultSurface, Map<string, number>>();
  const commitMeasurements = (groups: Map<RightResultSurface, { key: string; height: number }[]>) => {
    measuring = true;
    try {
      let changed = false;
      for (const [source, measurements] of groups) changed = source.measure!(measurements) || changed;
      return changed;
    } finally {
      measuring = false;
    }
  };
  function wrap(
    node: HTMLElement | SVGSVGElement,
    height: number,
    rail = false,
    source = provider(),
  ): ReadingLiveFragment {
    const p = source,
      element = p.element as HTMLElement,
      pane =
        id === "context"
          ? element.closest<HTMLElement>(".context-host")
          : document.getElementById(id === "right" ? "pane-right" : "pane-left");
    if (!pane) throw new DOMException("目录已离开阅读窗口", "AbortError");
    const fragment = sidebarFragment(pane, element, node, current!.sourceWidth, height, rail);
    sourceOwners.set(fragment, p);
    if (!rail && p.measure) fragment.element.dataset.minimapNeedsLayout = "";
    return fragment;
  }
  const measure = (values: ReadingLiveFragment[]) => {
    values = values.filter((fragment) => sourceOwners.get(fragment)?.measure);
    if (!values.length) return;
    if (values.some((fragment) => fragment.element.parentElement !== stage)) {
      const batch = document.createDocumentFragment();
      for (const fragment of values) batch.append(fragment.element);
      stage.append(batch);
    }
    const heights = values.map(
      (fragment) => (fragment.content ?? fragment.element).getBoundingClientRect().height,
    );
    values.forEach((fragment, i) => {
      if (heights[i] > 0) {
        fragment.height = heights[i];
        const content = fragment.content ?? fragment.element;
        if (content.classList.contains("reader-tree-section")) layoutExplorerTrack(content, heights[i]);
      }
      fragment.element.removeAttribute("data-minimap-needs-layout");
      fragment.element.remove();
    });
  };

  return {
    id,
    rowRevision:
      id === "bookmarks"
        ? (key) => {
            provider();
            return bookmarkRevisions.get(key)?.revision;
          }
        : undefined,
    rowVisible(key) {
      const source = provider();
      return logical || !source?.position ? true : !!source.position(key);
    },
    reuseLayout: false,
    nativeCount: () => {
      const source = provider();
      return source?.logicalMap?.geometry().root.count ?? source?.count?.() ?? Infinity;
    },
    begin() {
      gesture = true;
      if (id === "context") provider()?.cancelFollowing();
      const pending = measurement;
      measurement = undefined;
      pending?.abort();
    },
    end() {
      gesture = false;
      const groups = new Map<RightResultSurface, { key: string; height: number }[]>();
      for (const [source, rows] of pendingMeasurements)
        groups.set(
          source,
          [...rows].map(([key, height]) => ({ key, height })),
        );
      pendingMeasurements.clear();
      commitMeasurements(groups);
      commitLogicalMeasurements();
    },
    snapshot(width, height) {
      const p = provider(),
        el = p?.element as HTMLElement | undefined;
      if (!el || el.hidden || !el.clientWidth || !el.clientHeight) return null;
      const targetId = scrollTargetId(el);
      const sourceWidth = sidebarContentWidth(el);
      if (current && current.sourceWidth !== sourceWidth) {
        measurement?.abort();
        measurements.clear();
        pendingMeasurements.clear();
      }
      const candidate =
        id === "right" || id === "bookmarks" || id === "context" ? null : preparedSidebar(id, el);
      if (p.logicalMap !== logicalOwner) {
        logicalLifetime?.abort();
        logicalOwner = p.logicalMap;
        logicalLifetime = new AbortController();
        logical = p.logicalMap
          ? logicalSidebarMinimap(p.logicalMap, AbortSignal.any([signal, logicalLifetime.signal]), invalidate)
          : undefined;
      }
      const logicalSnapshot = logical?.snapshot(candidate);
      if (candidate !== prepared) placedRevision = -1;
      prepared = candidate;
      const total =
        logicalSnapshot?.total ??
        (id === "right" || id === "bookmarks"
          ? Math.max(el.scrollHeight, (height * sourceWidth) / Math.max(1, width))
          : el.scrollHeight);
      // A short directory must not stretch vertically to fill a tall screen. Its
      // full-fit near picture keeps the same native scale on both axes.
      const displayHeight =
        id === "right" || id === "bookmarks"
          ? height
          : Math.min(height, (total * width) / Math.max(1, sourceWidth));
      const profile = [
        id,
        targetId,
        id === "bookmarks"
          ? [...el.classList].filter((name) => name !== "is-reordering").join(" ")
          : el.className,
        sourceWidth,
        document.documentElement.dataset.theme,
        (fontSignature ||= readingFontSignature(el)),
        presentationRevision,
        logicalSnapshot?.revision,
      ].join("/");
      const background =
        current?.profile === profile
          ? current.background
          : id === "context"
            ? getComputedStyle(el).getPropertyValue("--reader-outline-background").trim()
            : getComputedStyle(id === "right" ? document.getElementById("pane-right")! : el).background;
      return (current = {
        provider: id,
        scrollTargetId: targetId,
        sourceIdentity: p.logicalMap ?? el,
        profile,
        revision,
        total,
        viewportTop: logicalSnapshot?.viewportTop ?? el.scrollTop,
        viewportHeight: el.clientHeight,
        sourceWidth,
        width,
        height: displayHeight,
        background,
      });
    },
    range(from, to, required) {
      const source = provider();
      if (logical)
        return logical
          .range(from, to, required)
          .map((row, index) => ({ gap: 4, ...row, key: row.id, index, source }));
      if (id === "right" && (source?.count?.() ?? Infinity) > 256 && to - from > 20000) {
        from = Math.max(from, (current?.viewportTop ?? from) - 10000);
        to = Math.min(to, from + 20000);
      }
      return (source?.range(from, to) ?? []).map((row: any, i: number) => ({
        gap: 0,
        ...row,
        source,
        id: String(row.key ?? row.id ?? row.top),
        index: i,
      }));
    },
    ready(from, to, required) {
      return logical?.ready(from, to, required) ?? true;
    },
    overview(from = 0, to = current?.total ?? 0) {
      if (logical) return logical.overview(from, to, provider()?.dynamic?.() ?? []);
      if (!prepared || !current) return null;
      if (placedRevision !== revision) {
        let end = 0;
        const rows = provider()
          .range(0, current.total)
          .map((row: any) => {
            const gap = row.top - end;
            end = row.top + row.height;
            return { id: String(row.key ?? row.id), height: row.height, gap };
          });
        placed = placeOverview(new MinimapLayoutIndex(rows), prepared, new Set(provider().dynamic?.() ?? []));
        placedRevision = revision;
      }
      return placed;
    },
    bootstrap(row: any) {
      // These rows already belong to the sidebar's committed layout and pure row
      // presenter. The first camera can attach them in one native DOM batch; no
      // asynchronous preparation frame is needed for ordinary text/SVG icons.
      if (row.prepare && !row.bootstrapReady?.()) return null;
      const node = row.render?.() as HTMLElement | null;
      if (!node) return null;
      if (node.matches("img") || node.querySelector("img")) return null;
      return wrap(node, row.height, false, row.source);
    },
    async prepare(row: any, lifetime: AbortSignal) {
      lifetime.throwIfAborted();
      const node = row.prepare ? await row.prepare(lifetime) : row.render();
      lifetime.throwIfAborted();
      if (!node) throw Error("目录行尚未准备");
      const fragment = wrap(node, row.height, false, row.source);
      try {
        if (sourceOwners.get(fragment)?.measure) {
          fragment.element.style.visibility = "hidden";
          stage.append(fragment.element);
          await waitForLayoutFonts(fragment.element, undefined, lifetime);
          measure([fragment]);
        }
        return fragment;
      } catch (error) {
        fragment.dispose();
        throw error;
      }
    },
    async prepareBatch(rows, lifetime) {
      const fragments: ReadingLiveFragment[] = [];
      try {
        // Preserve one native ancestor island per row, in the caller's order.
        // Only the mounting/font/layout pass is shared by this finite batch.
        for (const row of rows as readonly any[]) {
          lifetime.throwIfAborted();
          const node = row.prepare ? await row.prepare(lifetime) : row.render();
          lifetime.throwIfAborted();
          if (!node) throw Error("目录行尚未准备");
          const fragment = wrap(node, row.height, false, row.source);
          fragment.element.style.visibility = "hidden";
          fragments.push(fragment);
        }
        const batch = document.createDocumentFragment();
        for (const fragment of fragments) batch.append(fragment.element);
        stage.append(batch);
        if (fragments.length)
          await waitForLayoutFonts(fragments[0].element, undefined, lifetime, {
            include: fragments.slice(1).map(({ element }) => element),
          });
        lifetime.throwIfAborted();
        measure(fragments);
        for (const { element } of fragments) element.remove();
        return fragments;
      } catch (error) {
        for (const fragment of fragments) fragment.dispose();
        throw error;
      }
    },
    layout: measure,
    commit(rows) {
      if (logical) {
        for (const { row, fragment } of rows) measurements.set(row.id, fragment.height);
        for (const id of measurements.keys()) if (!logical.position(id)) measurements.delete(id);
        commitLogicalMeasurements();
        return false;
      }
      const groups = new Map<RightResultSurface, { key: string; height: number }[]>();
      for (const { row, fragment } of rows) {
        const source = sourceOwners.get(fragment);
        if (!source?.measure || (source.position && !source.position(row.id))) continue;
        if (!groups.has(source)) groups.set(source, []);
        groups.get(source)!.push({ key: row.id, height: fragment.height });
      }
      if (gesture) {
        for (const [source, rows] of groups) {
          if (!pendingMeasurements.has(source)) pendingMeasurements.set(source, new Map());
          for (const { key, height } of rows) pendingMeasurements.get(source)!.set(key, height);
        }
        return false;
      }
      return commitMeasurements(groups);
    },
    position(key) {
      return (logical?.position(key) ?? provider()?.position?.(key))?.top;
    },
    row(key) {
      const source = provider(),
        position = source?.position?.(key),
        row =
          logical?.position(key) ??
          (position &&
            source
              .range(position.top, position.top + position.height)
              .find((row: { key?: string | number; id?: string }) => String(row.key ?? row.id) === key));
      return row ? ({ ...row, key, id: key, source, index: 0 } as unknown as Row) : undefined;
    },
    refresh(key, fragment) {
      if (refreshed.get(fragment) === revision || !fragment.content) return;
      const source = provider(),
        position = source?.position?.(key);
      // The adapter may be recreated for a geometry notification while its
      // live surface and drawing profile stay the same. Retained native rows
      // commit measurements through the current adapter, not an older closure.
      if (source) sourceOwners.set(fragment, source);
      if (position) {
        if (!logical) fragment.height = position.height;
      }
      if (source?.refresh) {
        const appearance = () =>
            JSON.stringify([
              fragment.content!.className,
              fragment.content!.hidden,
              fragment.content!.getAttribute("data-section-folded"),
              fragment.content!.getAttribute("data-reader-leaf"),
              fragment.content!.getAttribute("data-section-ancestor-folded"),
              fragment.content!.querySelector(":scope > a")?.className,
              fragment.content!.querySelector<HTMLElement>(":scope > .toc-details")?.hidden,
            ]),
          before = appearance();
        source.refresh?.(key, fragment.content);
        if (before !== appearance()) fragment.viewFlowChanged = true;
      }
      refreshed.set(fragment, revision);
    },
    decoration(from, to, rows, pixels) {
      const node = provider()?.decoration?.(from, to, rows, pixels);
      if (!node) return null;
      const fragment = wrap(node, current!.total, true);
      return fragment;
    },
    navigate(center, _final, surface) {
      if (logical) {
        logicalNavigation?.abort();
        const task = new AbortController(),
          lifetime = AbortSignal.any([signal, task.signal]);
        logicalNavigation = task;
        void logical.navigate(center - surface.viewportHeight / 2, lifetime).catch((error) => {
          if (!lifetime.aborted && error?.name !== "AbortError") console.error("侧栏地图导航未完成", error);
        });
        return;
      }
      const el = id === "context" ? surface.sourceIdentity : provider()?.element;
      if (id === "context" && (!(el instanceof HTMLElement) || !el.isConnected || el.hidden)) return;
      if (el) el.scrollTop = center - surface.viewportHeight / 2;
    },
  };
}

/** One synchronous presentation path for all three sources. Asynchronous work
 * only supplies native fragments; it never owns the camera or the pointer. */
