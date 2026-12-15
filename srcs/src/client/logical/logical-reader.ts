import {
  diagramViewAddressPrefix,
  diagramViewAddressLimit,
  isBaselineDiagramView,
} from "../diagram/scene/diagram-view-state";
import { randomUUID } from "../../shared/random-uuid.mjs";
import {
  logicalDocumentFromPage,
  mergeLogicalDocumentIntervals,
  type LogicalDocumentInterval,
  type LogicalDocumentPosition,
  type LogicalReadingAddress,
  type LogicalDocumentPaths,
  type LogicalDocumentNode,
  type LogicalLayoutRecord,
  type LogicalAddressPreparationPhase,
  type LogicalDocument,
} from "./logical-document";
import { logicalPaintInputs } from "./map/logical-paint-inputs";
import {
  LogicalGeometry,
  LOGICAL_MAP_ROWS,
  type LogicalLayoutRow,
  type LogicalMapRow,
  type LogicalGeometryMeasurement,
} from "./logical-geometry";
import {
  LogicalStateStore,
  readLogicalStatePage,
  type LogicalStateDraft,
  type LogicalStateMutation,
  type LogicalStateView,
} from "./state/logical-state-store";
import { configureDocumentScroll } from "../reading/document-scroll";
import {
  configureReaderNavigation,
  syncSectionFoldControls,
  type PreparedReadingTarget,
  type PreparedReadingTargets,
  type ReadingDisclosureAddress,
  type SectionFoldChanges,
  readingTargetOffset,
  type ReadingTargetOptions,
} from "../reading/windows/section-folds";
import { readerGeometry, notifyReaderLayout } from "../reading/layout/reader-geometry";
import { captureReadingAnchor, retainedReadingAnchor } from "../reading/reading-anchor";
import type { FigurePresentation } from "../figures/figure-presentation";
import { createMinimapNativeSandboxOwner } from "../minimap/capture/minimap-native-sandbox";
import { logicalReadingRanges } from "./body/logical-reading-ranges";
import { createLogicalWindowHost } from "./logical-window-host";
import { createLogicalReadingPrefetch } from "./body/logical-reading-prefetch";
import {
  observeReadingExperience,
  readingExperienceAction,
  visibleReadingPlaceholder,
} from "../reading/reading-experience";
import { measureVirtualBox, virtualBoxIsMeasurable, type VirtualBox } from "../virtual/virtual-box";
import {
  copyNativeFlowPresentation,
  fitNativeFlowGaps,
  nativeGapStart,
} from "../figures/measurement/native-flow-gap";
import { measureNativeFlow } from "../figures/measurement/native-flow-measurement";
import {
  prepareNativeStructurePresentation,
  syncNativeStructurePresentation,
} from "../figures/layout/native-structure-presentation";
import { bindDocumentEdgeNavigation } from "../reader/navigation/reader-edge-navigation";
import { activeReadingSurface } from "../reader/reader-surface";
import type { ContentShards } from "../reading/windows/content-shards";
import { configureLogicalReadingState } from "./state/logical-reading-state";
import { LogicalSectionState } from "./state/logical-section-state";
import { createLogicalOwnerStateReader } from "./state/logical-owner-states";
import {
  configureLogicalComponentState,
  logicalComponentInputChange,
  logicalComponentInputAddress,
  captureLogicalComponents,
  type LogicalComponentPresentation,
} from "./state/logical-component-state";
import { prepareReadingComponents } from "../reading/windows/reading-component-preparation";
import { ensureDiagramRuntime } from "../diagram/diagram-runtime";
import { retainDiagramComponent } from "../diagram/scene/diagram-preparation";
import { logicalMapStateOwner } from "./map/logical-map-state-owner";
import {
  isReadingComponentLayoutChanged,
  type PreparedReadingComponents,
  type RetainedReadingComponent,
} from "../reading/windows/reading-component";
import {
  placeLogicalReadingNode,
  releaseLogicalReadingNode,
  observeLogicalReadingPresentations,
  logicalReadingPresentationHost,
} from "../search/ui/presentation-mutations.mjs";
import { captureLogicalSelection } from "./state/logical-selection-owner";
import { resolveReadingPoint, retainedReadingPoints } from "../reading/windows/reading-point";
import { prepareNativeStructureLayouts } from "../figures/layout/native-structure-layout";
import { setTreeSourceVisibility, treeSourceOwnerSelector } from "../dsl/dsl-tree-sources";
import { LogicalRange, type LogicalRangeRef } from "./logical-range";
import { waitForLayoutFonts } from "../reading/layout/layout-font-readiness";
import { decodeReadingImages } from "../reading/windows/reading-images";
import {
  configureLogicalReadingMap,
  yieldLogicalMapTask,
  type PrepareLogicalMapTransition,
  type PrepareLogicalMapNative,
  type LogicalMapNativeParticipant,
  type PreparedLogicalMapTransition,
  type InspectLogicalNativePaint,
  type LogicalMapTransition,
  type PreparedLogicalMapFragment,
} from "./map/logical-reading-map";
import { namespaceMirror } from "../minimap/capture/minimap-dom-ids";
import { captureMinimapFigureProjection } from "../minimap/minimap-figure-view";
import { projectCodeViews } from "../code/code-view-state";
import { figurePresentation } from "../figures/figure-presentation";
import {
  changedContextOutlineKinds,
  contextOutlineLayoutKey,
  openContextOutlineSelector,
  type ContextOutlineLayoutKey,
} from "../reader/outline/context-outline-layout";
import { stripMinimapPreviewMetadata } from "../minimap/capture/minimap-fragments";
import { SHORTCUTS, matches } from "../reader/shortcuts";
import { createReaderTaskBudget, yieldReaderTask } from "../virtual/cooperative-yield";
import { contentGzipTimings } from "../resources/content-gzip";
import { ReaderTask } from "../reader/reader-task";
import { readerWorkspacePage, type ReaderPosition } from "../reader/reader-workspace";
import type { ReaderFoldDestination } from "../reader/reader-fold-workspace";
import { transferNativeCopyUnit } from "./body/logical-native-copy";
import {
  captureReadingInlineScroll,
  restoreReadingInlineScroll,
  isReadingInlineTail,
  revealReadingInlineTarget,
} from "../reading/windows/reading-inline-viewport";
import { nativeStructureLayoutSelector } from "../../shared/logical/logical-structure-policy.mjs";
import {
  prepareNativeListProjection,
  finishNativeListProjection,
  syncNativeListProjection,
  captureNativeListViewports,
  restoreNativeListViewports,
  captureLocalNativeListViewports,
  restoreLocalNativeListViewports,
  type NativeListViewports,
} from "../figures/layout/native-list-projection";

import { decorateReadingWindow } from "../reading/windows/reading-window-decorators";
import { LogicalVisibility, type LogicalVisibilityReference } from "./state/logical-visibility";
import {
  captureNativeFontSettlement,
  nativeFontEnvironment,
} from "../figures/measurement/native-font-environment";
import { nextUnmeasuredMapGroup } from "../minimap/capture/minimap-logical-measurement";
import { buildLogicalMapAppearance } from "./map/logical-map-appearance";
import {
  configureReadingProjection,
  prepareReadingProjectionParticipants,
  resolveReadingProjection,
  type PreparedReadingProjection,
} from "../reading/windows/reading-projection";

declare const __AIRI_MINIMAP_BUILD__: boolean;

const BAND = 262144;
type TargetLocator = { kind: "owner"; id: string } | { kind: "node"; key: string };
type Fold = { hidden: boolean; open?: boolean; manual?: boolean; sources?: boolean };
type Placement = { end?: boolean; fraction?: number; offset?: number };
type FlowGap = {
  node: HTMLElement | null;
  from: number;
  to: number;
  height: number;
  extent: number;
  cutBefore?: number;
  cutAfter?: number;
};
type VisibleFlowGap = {
  gap: FlowGap;
  top: number;
  from: number;
  to: number;
};
type CameraFlowBox = {
  key: string;
  node: HTMLElement;
  figure: HTMLElement;
  box: VirtualBox;
  profile: string;
  fonts: number;
};
function createFlowGap(
  from: number,
  to: number,
  height: number,
  extent: number,
  clipping: { cutBefore?: number; cutAfter?: number } = {},
): FlowGap {
  if (!height) return { node: null, from, to, height, extent, ...clipping };
  const node = document.createElement("div");
  node.dataset.logicalGap = "";
  node.setAttribute("aria-hidden", "true");
  node.inert = true;
  node.style.cssText =
    "display:block!important;min-height:0!important;margin:0!important;padding:0!important;border:0!important;visibility:hidden;pointer-events:none;flex:none";
  node.style.height = height + "px";
  return { node, from, to, height, extent, ...clipping };
}
async function clippedLogicalGap(
  projection: LogicalGeometry,
  range: LogicalDocumentInterval,
  band: LogicalDocumentInterval,
  coordinate: (flow: number) => Promise<number>,
  signal: AbortSignal,
): Promise<{ extent: number; height: number; cutBefore: number; cutAfter: number }> {
  // Gap existence follows its actual rows. Subtracting independently summed
  // document prefixes can turn an empty interval into a native block.
  const extent = await projection.measure(range.from, range.to, signal);
  if (extent === 0) return { extent, height: 0, cutBefore: 0, cutAfter: 0 };
  const top = await coordinate(range.from);
  return {
    extent,
    height: Math.max(0, Math.min(extent, band.to - top) - Math.max(0, band.from - top)),
    cutBefore: Math.max(0, Math.min(extent, band.from - top)),
    cutAfter: Math.max(0, Math.min(extent, top + extent - band.to)),
  };
}

/** Compare the native window and its real boundary support, skipping shared
 * immutable geometry. A change elsewhere may translate this window without
 * changing any of its internal advances. Masks still compare the source keys. */
async function sameNativeGeometryRows(
  before: LogicalRange<{ key: string }>,
  after: LogicalRange<{ key: string }>,
  from: number,
  to: number,
  signal: AbortSignal,
): Promise<boolean> {
  type Cursor =
    | { kind: "tree"; ref: LogicalRangeRef; ordinal: number; suppressed: boolean }
    | { kind: "row"; ordinal: number; key: string; extent: number };
  const previous: Cursor[] = [{ kind: "tree", ref: before.root, ordinal: 0, suppressed: false }],
    next: Cursor[] = [{ kind: "tree", ref: after.root, ordinal: 0, suppressed: false }],
    budget = createReaderTaskBudget(signal);
  const expand = async (range: LogicalRange<{ key: string }>, stack: Cursor[]) => {
    const cursor = stack.pop() as Extract<Cursor, { kind: "tree" }>;
    const page = await range.page(cursor.ref, signal);
    if (page.source) {
      stack.push({ ...cursor, ref: page.source, suppressed: true });
      return;
    }
    const children: Cursor[] = [];
    let ordinal = cursor.ordinal;
    if (page.children)
      for (const ref of page.children) {
        if (ordinal < to && ordinal + ref.count > from)
          children.push({ kind: "tree", ref, ordinal, suppressed: cursor.suppressed });
        ordinal += ref.count;
      }
    else
      for (const row of page.rows!) {
        if (ordinal >= from && ordinal < to)
          children.push({
            kind: "row",
            ordinal,
            key: row.value.key,
            extent: cursor.suppressed ? 0 : row.extent,
          });
        ordinal++;
      }
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  };
  while (previous.length || next.length) {
    const pause = budget();
    if (pause) await pause;
    const a = previous.at(-1),
      b = next.at(-1);
    if (
      a?.kind === "tree" &&
      b?.kind === "tree" &&
      a.ordinal === b.ordinal &&
      a.ref.digest === b.ref.digest &&
      a.suppressed === b.suppressed
    ) {
      previous.pop();
      next.pop();
      continue;
    }
    if (a?.kind === "tree" || b?.kind === "tree") {
      if (a?.kind === "tree" && b?.kind === "tree" && a.ref.count === b.ref.count)
        await Promise.all([expand(before, previous), expand(after, next)]);
      else if (a?.kind === "tree" && (b?.kind !== "tree" || a.ref.count >= b.ref.count))
        await expand(before, previous);
      else await expand(after, next);
      continue;
    }
    if (!a || !b || a.ordinal !== b.ordinal || a.key !== b.key || a.extent !== b.extent) return false;
    previous.pop();
    next.pop();
  }
  return true;
}
type ReadFolds = (keys: Iterable<string>, signal: AbortSignal) => Promise<Map<string, unknown>>;
type ReadingStatePreview = { read: ReadFolds; componentPresentation?: LogicalComponentPresentation };
type DisclosureChange = { address: ReadingDisclosureAddress; expanded: boolean };
type ReadingStateChange = DisclosureChange | { key: string; sources: boolean };
type PresentationReading = {
  anchor: ReturnType<typeof captureReadingAnchor>;
  viewports: NativeListViewports;
  position: number;
  pending: boolean;
};
type FoldCheckpoint = {
  kind: "logical-folds";
  generation: string;
  page?: string;
  layout: string;
  runtime: string;
  namespace: string;
  reference: string | null;
  geometry?: LogicalRangeRef;
  visibility?: LogicalVisibilityReference;
  components?: [string, unknown][];
};

/** The native reader owns one article and a finite physical scroll band.
 * A preparation contains only requested layout records, support controls and
 * ancestor paths. Removed branches are released, never retained as fragments.
 * Disclosure interiors use the same preparation and commit as navigation. */
export async function initLogicalReader(
  content: HTMLElement,
  initialId = "",
  initialFolds?: unknown,
  initialPosition?: { reading?: ReaderPosition; fallback?: string },
  options: { overscan?: { before: number; after: number } } = {},
): Promise<ContentShards> {
  const source = logicalDocumentFromPage(),
    article = content.querySelector<HTMLElement>("article.content"),
    lifetime = new AbortController();
  if (!source?.manifest.nativeWindow || !article?.hasAttribute("data-logical-window"))
    throw Error("原生阅读窗口与逻辑文档不一致");
  const geometry = new LogicalGeometry(source),
    nativeSandbox = createMinimapNativeSandboxOwner(lifetime.signal),
    readingPresentations = observeLogicalReadingPresentations(content, lifetime.signal),
    trace = new URL(location.href).searchParams.has("reader-timing"),
    namespace = `reading:${location.pathname}:${source.manifest.root}:${randomUUID()}`,
    state = new LogicalStateStore(namespace, { head: "memory" });
  const mapTransitionPreparations = new Set<PrepareLogicalMapTransition>(),
    mapNativePreparations = new Set<PrepareLogicalMapNative>();
  type MapTransitionContext = {
    previous: NonNullable<LogicalMapTransition["previous"]>;
    reference: string | null;
    profile: string;
    fontRevision: number;
    appearanceRevision: number;
    changes: import("./state/logical-state-store").LogicalStateDraft["changes"];
    geometryOnly: boolean;
    committed: boolean;
  };
  let mapStateTransition: AbortController | undefined;
  let mapTransitionContext: MapTransitionContext | undefined;
  lifetime.signal.addEventListener(
    "abort",
    () => {
      mapTransitionPreparations.clear();
      mapTransitionContext = undefined;
      mapStateTransition?.abort();
    },
    { once: true },
  );
  let visibility: LogicalVisibility | undefined;
  let stateReference: string | null = null,
    committedStateRoot: string | null = null,
    committedAppearanceRoot: string | null = null,
    stateWrites: Promise<void> = Promise.resolve(),
    stateChanging = 0,
    componentBranch = 0,
    checkpoint: FoldCheckpoint | undefined;
  // A durable head may be prepared before its native body is installed. Only
  // publish its content identity at the reader's visible commit boundary.
  const recordStateReference = (reference: string | null, appearanceChanged = true) => {
    if (mapTransitionContext && mapTransitionContext.reference !== reference) {
      mapTransitionContext = undefined;
      mapStateTransition?.abort();
    }
    stateReference = reference;
    committedStateRoot = state.headIdentity() ?? null;
    if (appearanceChanged) committedAppearanceRoot = committedStateRoot;
    // Materialized/layout notifications can synchronously capture reading
    // state while this transaction still owns the write barrier. Their
    // snapshot must describe the body that has just committed, not departure.
    checkpoint = undefined;
    checkpoint = snapshot();
  };
  const snapshot = (): FoldCheckpoint => {
    if (stateChanging && checkpoint) return checkpoint;
    return {
      kind: "logical-folds",
      page: readerWorkspacePage(),
      generation: source!.manifest.root,
      layout: source!.manifest.layout!.digest,
      runtime: document.documentElement.dataset.pageRuntime ?? "",
      namespace,
      reference: stateReference,
      geometry: geometry.durableSnapshot(),
      ...(visibility ? { visibility: visibility.reference } : {}),
      components: captureLogicalComponents(source!.manifest.root),
    };
  };
  function announceStateCommit(searchChanged = true) {
    dispatchEvent(
      new CustomEvent("airi:logical-state-committed", {
        detail: { generation: source!.manifest.root, reference: stateReference, searchChanged },
      }),
    );
  }
  function announceState() {
    presentationReading = undefined;
    announceStateCommit();
    // Existing search/layout consumers also receive the committed logical
    // visibility change when its owner had no mounted DOM body to announce.
    dispatchEvent(
      new CustomEvent("airi:section-visibility", {
        detail: { reason: "logical-state", generation: source!.manifest.root },
      }),
    );
    dispatchEvent(new Event("airi:workspace-changed"));
  }
  const overflowAnchor = document.documentElement.style.overflowAnchor;
  document.documentElement.style.overflowAnchor = "none";
  const readingPreparations = new Map<
      ReaderTask,
      { keys: Set<string>; rows: readonly LogicalLayoutRow[]; ready: boolean; resume?: () => void }
    >(),
    pendingReadingUnits = Symbol("reading units are already preparing");
  const readingLane = new EventTarget(),
    notifyReadingLane = () => readingLane.dispatchEvent(new Event("change")),
    heldCodeOwners = new Set<Element>();
  content.addEventListener(
    "airi:content-hold",
    (event) => {
      const detail = (event as CustomEvent<{ owner?: Element; ownerHeld?: boolean }>).detail,
        owner = detail?.owner;
      if (!(owner instanceof Element) || !article.contains(owner)) return;
      if (detail.ownerHeld) heldCodeOwners.add(owner);
      else if (heldCodeOwners.delete(owner)) queue();
    },
    { capture: true, signal: lifetime.signal },
  );
  type InstalledReadingMeasurement = {
    row: LogicalLayoutRow;
    node: HTMLElement;
    dirty: boolean;
    revision: number;
    controller: AbortController;
    fonts?: ReturnType<typeof captureNativeFontSettlement>;
    settled: boolean;
    border: { width: number; height: number };
  };
  const installedReadingMeasurements = new Map<string, InstalledReadingMeasurement>(),
    installedReadingResize = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.logicalNode,
          measurement = key && installedReadingMeasurements.get(key);
        if (!measurement || measurement.node !== entry.target) continue;
        const border = measurement.node.getBoundingClientRect();
        if (border.width === measurement.border.width && border.height === measurement.border.height)
          continue;
        measurement.border = { width: border.width, height: border.height };
        measurement.dirty = true;
        measurement.revision++;
        changed = true;
      }
      if (changed) queue();
    });
  function releaseInstalledReadingMeasurement(key: string) {
    const measurement = installedReadingMeasurements.get(key);
    if (!measurement) return;
    measurement.controller.abort();
    installedReadingResize.unobserve(measurement.node);
    installedReadingMeasurements.delete(key);
  }
  lifetime.signal.addEventListener(
    "abort",
    () => {
      for (const key of installedReadingMeasurements.keys()) releaseInstalledReadingMeasurement(key);
      installedReadingResize.disconnect();
    },
    { once: true },
  );
  const readingUnitPending = (key: string) =>
    [...readingPreparations.values()].some((preparation) => preparation.keys.has(key));
  function deferReadingUnits(task: ReaderTask, rows: readonly LogicalLayoutRow[]) {
    const preparation = { keys: new Set(rows.map((row) => row.key)), rows, ready: false } as {
      keys: Set<string>;
      rows: readonly LogicalLayoutRow[];
      ready: boolean;
      resume?: () => void;
    };
    readingPreparations.set(task, preparation);
    if (pending === task) pending = undefined;
    if (pendingViewport?.task === task) pendingViewport = undefined;
    notifyReadingLane();
    // A finite native island owns its component or neighbouring prose. Its
    // asynchronous assets/layout do not hold the next visible demand behind
    // an older scrolling position; installation remains one native commit.
    queue();
    return async () => {
      task.signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          task.signal.removeEventListener("abort", abort);
          reject(task.signal.reason);
        };
        preparation.resume = () => {
          task.signal.removeEventListener("abort", abort);
          resolve();
        };
        task.signal.addEventListener("abort", abort, { once: true });
        preparation.ready = true;
        queue();
      });
      readingPreparations.delete(task);
      task.signal.throwIfAborted();
    };
  }
  const clearReadingPreparations = () => {
    for (const task of readingPreparations.keys()) task.abort();
  };
  lifetime.signal.addEventListener("abort", clearReadingPreparations, { once: true });
  let origin = 0,
    pageStart = article.getBoundingClientRect().top + scrollY,
    bandStart = 0,
    bandEnd = 0,
    pending: ReaderTask | undefined,
    mapPreparation: ReaderTask | undefined,
    navigationFocus: { task: ReaderTask; targets: Set<HTMLElement>; accepted?: HTMLElement } | undefined,
    mapNavigation: AbortController | undefined,
    pendingViewport:
      | {
          task: AbortController;
          position: number;
          acceptedPosition: number;
          selecting: boolean;
          retirementPosition?: number;
          before: number;
          after: number;
          viewportOnly: boolean;
          sourceGap?: FlowGap;
          unit?: { from: number; to: number };
          coverage?: ReturnType<typeof readingCoverage>;
        }
      | undefined,
    scrollRequest: AbortController | undefined,
    viewportRequested = false,
    viewportWait: ReaderTask | undefined,
    frame = 0,
    committing = false,
    navigationActive = false,
    workspaceRestoring = false,
    refineWindow = false,
    fontRevision = 0,
    mapAppearanceRevision = 0,
    loadedProfile = "",
    loadedFontRevision = -1,
    loadedStateReference: string | null | undefined,
    loadedPresentationRevision = -1,
    presentationRevision = 0,
    presentationValue: string | undefined,
    presentationReading: PresentationReading | undefined,
    loadedFrom = -1,
    loadedTo = -1;
  let committedRows: { from: number; to: number }[] = [],
    committedUnits: LogicalLayoutRow[] = [],
    committedGaps: FlowGap[] = [];
  const cameraFlowBoxes = new Map<string, CameraFlowBox>();
  const changedCameraFlows = new Set<string>();
  let cameraFlowQueued = false;
  const folds = new WeakMap<HTMLElement, string>();
  const changedFolds = new Set<HTMLElement>();
  const mapAppearanceOwners = new Set<string>();
  const componentLayoutUpdates = new Map<string, number>();
  let mapUnknownAppearance = false,
    baselineAppearanceCache: { identity: string; changed: LogicalRange<null> } | undefined;
  let releaseReadingPaths: (() => void) | undefined;
  let readerFontSettlement: ReturnType<typeof captureNativeFontSettlement> | undefined;
  const current = () => Math.max(0, origin + scrollY);
  let scrollVelocity = 0,
    scrollSample = { position: current(), time: performance.now() },
    committedScrollPosition: number | undefined,
    readingFrontier:
      | {
          direction: number;
          edge: number;
          state: string | null;
          profile: string;
          fonts: number;
          presentation: number;
        }
      | undefined;
  const windowMargins = (accept = false) => {
    const velocity = performance.now() - scrollSample.time > 250 ? 0 : scrollVelocity,
      ahead = Math.min(innerHeight * 3, Math.abs(velocity) * 180),
      at = current() - pageStart,
      margins = {
        before: innerHeight * (options.overscan?.before ?? 1.25) + (velocity < 0 ? ahead : 0),
        after: innerHeight * (options.overscan?.after ?? 2.25) + (velocity > 0 ? ahead : 0),
      };
    if (
      readingFrontier &&
      (readingFrontier.state !== stateReference ||
        readingFrontier.profile !== presentation() ||
        readingFrontier.fonts !== fontRevision ||
        readingFrontier.presentation !== presentationRevision ||
        (readingFrontier.direction > 0
          ? mountedCovers(at, readingFrontier.edge)
          : mountedCovers(readingFrontier.edge, at + innerHeight)))
    )
      readingFrontier = undefined;
    if (accept && ahead > 0) {
      const direction = Math.sign(velocity),
        edge = Math.max(0, Math.min(geometry.total, at + (direction > 0 ? margins.after : -margins.before)));
      readingFrontier = {
        direction,
        edge:
          readingFrontier?.direction === direction
            ? direction > 0
              ? Math.max(edge, readingFrontier.edge)
              : Math.min(edge, readingFrontier.edge)
            : edge,
        state: stateReference,
        profile: presentation(),
        fonts: fontRevision,
        presentation: presentationRevision,
      };
    }
    // Age limits new velocity extrapolation, not delivery of an accepted
    // frontier. Keep only its leading edge until that bounded work is mounted.
    if (readingFrontier?.direction === 1)
      margins.after = Math.max(
        margins.after,
        Math.min(innerHeight * ((options.overscan?.after ?? 2.25) + 3), readingFrontier.edge - at),
      );
    else if (readingFrontier?.direction === -1)
      margins.before = Math.max(
        margins.before,
        Math.min(innerHeight * ((options.overscan?.before ?? 1.25) + 3), at - readingFrontier.edge),
      );
    return margins;
  };
  const firstWindowMargins = () => {
    const line = Number.parseFloat(getComputedStyle(article!).lineHeight) || 24;
    return { before: line, after: innerHeight + line };
  };
  const retainedWindowBounds = (position: number) => ({
    from: position - pageStart - innerHeight * 9,
    to: position - pageStart + innerHeight * 10,
  });
  const retainedWindowRows = (position: number, actual = false) => {
    if (actual) {
      const from = readerGeometry().top - innerHeight * 9,
        to = innerHeight * 10;
      return committedUnits.filter((row) => {
        const node = windowHost.node(row.key);
        if (!(node instanceof HTMLElement)) return false;
        const authored = nativeHost(node);
        let placement: Node = node;
        // Preserve the real flow box, including an already wrapped editor.
        // Only the existing presentation ownership proves an outer wrapper.
        while (placement.parentNode && nativeHost(placement.parentNode) === authored)
          placement = placement.parentNode;
        if (
          !(placement instanceof HTMLElement) ||
          !article!.contains(placement) ||
          !placement.getClientRects().length
        )
          return false;
        const rect = placement.getBoundingClientRect();
        return rect.bottom > from && rect.top < to;
      });
    }
    const { from, to } = retainedWindowBounds(position);
    return committedUnits.filter((row) => row.height > 0 && row.top < to && row.top + row.height > from);
  };
  const retainedWindowRanges = (position: number) =>
    retainedWindowRows(position).map(({ from, to }) => ({ from, to }));
  const mountedReadingOwner = (target: Element | null) => {
    const mounted = new Map(committedUnits.map((row) => [row.key, row])),
      keys: string[] = [];
    let placement: ReturnType<LogicalDocument["committedReadingPlacement"]> = null;
    for (let node = target; node && node !== article; node = node.parentElement) {
      const key = nativeKey(node);
      if (!key || key === keys.at(-1)) continue;
      keys.push(key);
      const row = mounted.get(key);
      if (row) return { row, keys: keys.reverse(), placement };
      if (!placement?.complete) {
        const current = source!.committedReadingPlacement(key);
        if (current && (!placement || current.complete)) placement = current;
      }
    }
    return placement ? { row: null, keys: keys.reverse(), placement } : null;
  };
  function mountedGaps(from: number, to: number): { from: number; to: number }[] {
    from = Math.max(0, from);
    to = Math.min(geometry.total, to);
    if (from >= to) return [];
    if (
      loadedFrom < 0 ||
      loadedProfile !== presentation() ||
      loadedStateReference !== stateReference ||
      loadedFontRevision !== fontRevision ||
      loadedPresentationRevision !== presentationRevision
    )
      return [{ from, to }];
    const empty = mergeLogicalDocumentIntervals([
        ...committedGaps.filter((gap) => gap.extent === 0),
        ...committedUnits.filter((row) => row.height === 0).map(({ from, to }) => ({ from, to })),
      ]),
      covered: { from: number; to: number; sourceFrom: number; sourceTo: number }[] = [];
    for (const row of committedUnits) {
      if (row.height <= 0) continue;
      const previous = covered.at(-1);
      // Prefixes from different geometry branches need not add in the same
      // floating-point order. Join only contiguous source units or an omitted
      // interval whose actual additive extent was proved zero in this tree.
      if (
        previous &&
        (previous.sourceTo >= row.from ||
          empty.some((gap) => gap.from <= previous.sourceTo && gap.to >= row.from))
      ) {
        previous.to = Math.max(previous.to, row.top + row.height);
        previous.sourceTo = row.to;
      } else
        covered.push({ from: row.top, to: row.top + row.height, sourceFrom: row.from, sourceTo: row.to });
    }
    const first = covered[0],
      last = covered.at(-1),
      total = source!.manifest.flow!.count;
    if (
      first &&
      (first.sourceFrom === 0 || empty.some((gap) => gap.from === 0 && gap.to >= first.sourceFrom))
    )
      first.from = 0;
    if (
      last &&
      (last.sourceTo === total || empty.some((gap) => gap.from <= last.sourceTo && gap.to === total))
    )
      last.to = geometry.total;
    const gaps: { from: number; to: number }[] = [];
    let cursor = from;
    // These are the complete units of the currently mounted tree, in source
    // order. No previously visited window contributes coverage.
    for (const run of covered) {
      if (run.to <= cursor) continue;
      if (run.from >= to) break;
      if (run.from > cursor) gaps.push({ from: cursor, to: run.from });
      cursor = Math.max(cursor, run.to);
      if (cursor >= to) return gaps;
    }
    gaps.push({ from: cursor, to });
    return gaps;
  }
  const mountedCovers = (from: number, to: number) => mountedGaps(from, to).length === 0;
  const viewportLeftPreparation = (view: NonNullable<typeof pendingViewport>) => {
    if (view.sourceGap) {
      const node = view.sourceGap.node;
      if (!node?.isConnected) return true;
      const rect = node.getBoundingClientRect();
      // Accepted source work keeps the same wide physical retirement band.
      // Its local source prefix need not equal the global scroll estimate.
      return rect.bottom < readerGeometry().top - innerHeight * 9 || rect.top > innerHeight * 10;
    }
    if (view.selecting) {
      // A cold metadata path must settle before its selected native units are
      // known. Keep that one bounded read within the existing retirement
      // neighbourhood; a later selection uses the latest visible intent.
      const visible = visibleInterval(),
        bounds = retainedWindowBounds(view.acceptedPosition);
      return visible.from < bounds.from || visible.to > bounds.to;
    }
    if (view.unit) {
      const position = current(),
        visible = visibleInterval(position),
        prepared = retainedWindowBounds(view.retirementPosition ?? view.position),
        wanted = retainedWindowBounds(position);
      // Leaving the viewport does not retire an already accepted unit. Finish
      // it while its DOM remains reusable and this candidate still retains
      // the current mounted reading area. The next task fills the latest gap.
      return (
        visible.from < prepared.from ||
        visible.to > prepared.to ||
        view.unit.to <= wanted.from ||
        view.unit.from >= wanted.to
      );
    }
    const delta = current() - view.position;
    return delta < -view.before || delta + innerHeight > view.after;
  };
  function readingCoverage(position: number) {
    const visible = visibleInterval(position),
      row = ({ ordinal, key, from, to, top, height, component }: LogicalLayoutRow) => ({
        ordinal,
        key,
        from,
        to,
        top,
        height,
        component,
      });
    return {
      visible,
      gaps: mountedGaps(visible.from, visible.to).slice(0, 8),
      band: { from: bandStart, to: bandEnd },
      refineWindow,
      first: committedUnits.slice(0, 2).map(row),
      last: committedUnits.slice(-2).map(row),
      visibleUnits: committedUnits
        .filter((unit) => unit.height > 0 && unit.top < visible.to && unit.top + unit.height > visible.from)
        .slice(0, 8)
        .map(row),
      deps: {
        loadedInvalid: loadedFrom < 0,
        profileMatched: loadedProfile === presentation(),
        stateMatched: loadedStateReference === stateReference,
        state: { loaded: loadedStateReference, current: stateReference },
        font: { loaded: loadedFontRevision, current: fontRevision },
        presentation: { loaded: loadedPresentationRevision, current: presentationRevision },
      },
    };
  }
  const maximum = () => {
    const logical = Math.max(0, pageStart + geometry.total - innerHeight);
    // At the last band, the native document also owns its exterior padding
    // and transient search-centering space. Those are not authored flow rows,
    // but clamping them away leaves an end-of-document match below its frame.
    // Earlier bands never substitute their physical end for the logical end.
    return bandEnd >= geometry.total
      ? Math.max(logical, origin + (document.scrollingElement?.scrollHeight ?? innerHeight) - innerHeight)
      : logical;
  };
  const visibleInterval = (position = current()) => {
    const start = position - pageStart,
      clip = (value: number) => Math.max(0, Math.min(geometry.total, value)),
      from = clip(start),
      to = clip(start + innerHeight);
    return { from, to };
  };
  function visibleNativeGap(before = 0, after = 0): VisibleFlowGap | undefined {
    const dimensions = readerGeometry(),
      first = dimensions.top - before,
      last = innerHeight + after;
    let nearest: VisibleFlowGap | undefined,
      nearestDistance = Infinity;
    for (const gap of committedGaps) {
      if (!gap.node?.isConnected || gap.from >= gap.to) continue;
      const rect = gap.node.getBoundingClientRect();
      if (
        rect.width <= 0 ||
        rect.bottom <= first ||
        rect.top >= last ||
        rect.right <= dimensions.content.left ||
        rect.left >= dimensions.content.right
      )
        continue;
      const visible = visibleReadingPlaceholder(gap.node, {
        ...dimensions.content,
        top: first,
        bottom: last,
      });
      if (!visible) continue;
      const from = visible.top,
        to = visible.bottom,
        distance = Math.max(0, dimensions.top - to, from - innerHeight);
      if (
        to > from &&
        (distance < nearestDistance || (distance === nearestDistance && from < nearest!.from))
      ) {
        nearest = { gap, top: rect.top, from, to };
        nearestDistance = distance;
      }
    }
    return nearest;
  }
  function nativeGapWindow(visible: VisibleFlowGap, top: number, extent: number) {
    const before = Math.min(extent, visible.gap.cutBefore ?? 0),
      end = top + Math.max(before, extent - (visible.gap.cutAfter ?? 0)),
      start = top + before;
    if (end <= start) return;
    // CSS border height omits native exterior margins. Keep one CSS pixel
    // per geometric advance; never stretch that box over the full source gap.
    const from = Math.max(
      start,
      Math.min(
        end - Math.max(Number.MIN_VALUE, Math.abs(end) * Number.EPSILON),
        start + visible.from - visible.top,
      ),
    );
    return { from, to: Math.min(end, Math.max(from + Number.EPSILON, start + visible.to - visible.top)) };
  }
  async function nativeReadingDemand(
    projection: LogicalGeometry,
    before: number,
    after: number,
    signal: AbortSignal,
  ) {
    // A visible omission owns the urgent source interval. Overscan is the
    // next frontier only after the current screen has its native content.
    const actual =
      visibleNativeGap() ??
      visibleNativeGap(scrollVelocity < 0 ? before : 0, scrollVelocity < 0 ? 0 : after) ??
      visibleNativeGap(before, after);
    if (!actual) return;
    const [first, extent] = await Promise.all([
        projection.location(actual.gap.from, signal),
        projection.measure(actual.gap.from, actual.gap.to, signal),
      ]),
      window = nativeGapWindow(actual, first.top, extent);
    return window && { ...window, visible: actual, top: first.top, extent };
  }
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
          gaps = [];
        // Inspect only placeholders already owned by the bounded mounted tree.
        // A stale layout/cache token alone does not mean the reader sees a blank.
        for (const gap of committedGaps) {
          if (!gap.node) continue;
          const visible = visibleReadingPlaceholder(gap.node, dimensions.content);
          if (visible) gaps.push({ from: gap.from, to: gap.to, ...visible });
        }
        return {
          position: current(),
          gaps,
          preparation: pendingViewport?.selecting ? "selecting" : (pending?.purpose ?? null),
        };
      },
    });
  configureLogicalComponentState(
    source.manifest.root,
    () => {
      const branch = componentBranch;
      return {
        async read(keys, signal) {
          signal.throwIfAborted();
          return state.read(keys, signal, stateReference);
        },
        edit(key, value) {
          const write = async () => {
            lifetime.signal.throwIfAborted();
            // A retired owner may finish a debounce/write after history has
            // committed another branch. It cannot overwrite the restored view.
            if (branch !== componentBranch) return;
            const started = trace ? performance.now() : 0,
              phases: Record<string, number> = {};
            let marked = started;
            const mark = (name: string) => {
              if (!trace) return;
              const now = performance.now();
              phases[name] = now - marked;
              marked = now;
            };
            checkpoint = snapshot();
            mark("departureSnapshot");
            // A scalar camera choice does not change article geometry. Keep
            // capturing its live value while this immutable root is written.
            const baseline = isBaselineDiagramView(key, value),
              previous = baseline
                ? (await state.read([key], lifetime.signal, stateReference)).get(key)
                : undefined,
              appearanceChanged =
                !baseline || (previous !== undefined && !isBaselineDiagramView(key, previous));
            const previousReference = stateReference,
              // These controllers publish already-applied camera/scroll
              // choices. Geometry-changing scale/mode input uses present().
              // Other component keys keep the ordinary geometry proof below.
              viewOwner = /^\["(?:analytic-view|diagram-view|code-view)","([a-f0-9]{64})"\]$/u.exec(key)?.[1],
              viewNode = viewOwner
                ? article!.querySelector<HTMLElement>(`[data-logical-node="${viewOwner}"]`)
                : null,
              draft = await state.prepare([[key, value]], lifetime.signal, previousReference);
            mark("statePrepareWait");
            const projection = geometry.fork(),
              profile = presentation(),
              fonts = fontRevision,
              revision = presentationRevision,
              appearance = mapAppearanceRevision;
            mark("presentation");
            const nativeParticipants = appearanceChanged
              ? [...mapNativePreparations].map((prepare) =>
                  prepare(
                    {
                      stateView: draft.view,
                      layoutConfigKey: layoutConfiguration(profile, fonts),
                      appearanceRevision: appearance,
                    },
                    lifetime.signal,
                  ),
                )
              : [];
            let mapTransition: PreparedLogicalMapTransition | undefined;
            try {
              for (const participant of nativeParticipants) participant.prepare(projection);
              mark("nativePrepare");
              const reference = await draft.commit(lifetime.signal);
              mark("stateCommitWait");
              if (appearanceChanged && reference !== previousReference && logicalMapStateOwner(key)) {
                try {
                  // Camera state is already durable. Its map transaction reads
                  // only completed pixel metadata and this mounted native tree;
                  // it never prepares another reading window or blocks input.
                  mapTransition = await prepareMapStateTransition(
                    { root: article!, projection, profile, fontRevision: fonts },
                    reference,
                    draft.changes,
                    appearance,
                    lifetime.signal,
                  );
                  mark("pixelPrepareWait");
                  if (
                    branch !== componentBranch ||
                    stateReference !== previousReference ||
                    geometry.snapshot().digest !== projection.snapshot().digest ||
                    profile !== presentation() ||
                    fonts !== fontRevision ||
                    revision !== presentationRevision ||
                    appearance !== mapAppearanceRevision
                  ) {
                    mapTransition.release();
                    mapTransition = undefined;
                  } else mapTransition.validate();
                } catch (error) {
                  mapTransition?.release();
                  mapTransition = undefined;
                  if (
                    !lifetime.signal.aborted &&
                    !(error instanceof DOMException && error.name === "AbortError")
                  )
                    console.warn("地图视图更新准备失败", error);
                }
              }
              if (branch !== componentBranch) return;
              // The live controller already applied this scalar camera/view
              // choice. Advancing its durable head does not retire complete
              // prose coverage when normal measurement advances geometry.
              const currentViewNode = viewOwner
                  ? article!.querySelector<HTMLElement>(`[data-logical-node="${viewOwner}"]`)
                  : null,
                viewCoverage =
                  !!viewOwner &&
                  // A retired owner only saves its offscreen view. A newly
                  // installed same-key owner must retain the original proof.
                  (!currentViewNode || (currentViewNode === viewNode && currentViewNode.isConnected)),
                coverageCurrent =
                  loadedStateReference === previousReference &&
                  loadedProfile === profile &&
                  loadedFontRevision === fonts &&
                  loadedPresentationRevision === revision &&
                  stateReference === previousReference &&
                  (viewCoverage || geometry.snapshot().digest === projection.snapshot().digest) &&
                  profile === presentation() &&
                  fonts === fontRevision &&
                  revision === presentationRevision;
              mark("validation");
              recordStateReference(reference, appearanceChanged);
              mark("statePublish");
              if (coverageCurrent) loadedStateReference = reference;
              for (const participant of nativeParticipants) participant.commit(mapProfile());
              mapTransition?.commit();
              mark("mapCommit");
            } finally {
              mapTransition?.release();
              for (const participant of nativeParticipants) participant.release();
            }
            checkpoint = snapshot();
            mark("arrivalSnapshot");
            // The view event preceded this asynchronous durable commit. Notify
            // pixel consumers now, without invalidating article geometry or
            // waiting for another pointer/scroll event to observe the new head.
            if (appearanceChanged) announceStateCommit(!viewOwner);
            dispatchEvent(new Event("airi:workspace-changed"));
            mark("notify");
            if (trace)
              console.debug(
                "[reader timing] scalar",
                JSON.stringify({ at: started, key, totalMs: performance.now() - started, phases }),
              );
          };
          const task = stateWrites.then(write, write);
          stateWrites = task.then(
            () => {},
            () => {},
          );
          return task;
        },
        present(key, value, component, signal, options) {
          if (branch !== componentBranch)
            return Promise.reject(new DOMException("组件所属阅读分支已经退休", "AbortError"));
          return changeComponentPresentation(key, value, component, signal, branch, options);
        },
      };
    },
    lifetime.signal,
  );
  const find = (root: ParentNode, id: string) => root.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
  const findTarget = (root: ParentNode, target: TargetLocator) =>
    target.kind === "owner"
      ? find(root, target.id)
      : root.querySelector<HTMLElement>(`[data-logical-node="${target.key}"]`);
  const event = (type: string, root: HTMLElement) =>
    content.dispatchEvent(new CustomEvent(type, { detail: { root } }));
  const nativeHost = (node: Node): Node => logicalReadingPresentationHost(node);
  const nativeKey = (node: Node) => {
    const host = nativeHost(node);
    return host instanceof Element ? host.getAttribute("data-logical-node") : null;
  };
  const transferredGapNodes = new WeakMap<HTMLElement, HTMLElement>();
  const windowHost = createLogicalWindowHost({
    article,
    key: nativeKey,
    host: nativeHost,
    decoration: (node) => readingPresentations.has(node) || isReadingInlineTail(node),
    sync(live, prepared) {
      copyNativeFlowPresentation(live, prepared);
      syncNativeListProjection(live, prepared);
      if (live.hasAttribute("data-native-list-item"))
        live.toggleAttribute(
          "data-logical-list-marker-hidden",
          prepared.hasAttribute("data-logical-list-marker-hidden"),
        );
    },
    place: placeLogicalReadingNode,
    upgrade(live, prepared) {
      transferNativeCopyUnit(live, prepared);
      syncNativeStructurePresentation(
        live,
        prepared,
        false,
        Boolean(live.closest(nativeStructureLayoutSelector)),
      );
      syncFold(live, prepared);
      reconcile(live, prepared, new Set(windowHost.completeKeys()), [], new Set());
    },
    retire(node) {
      if (node instanceof HTMLElement) event("airi:content-evicting", node);
      releaseLogicalReadingNode(node);
      if (node instanceof HTMLElement) event("airi:content-evicted", node);
    },
  });
  const syncFold = (live: HTMLElement, prepared: HTMLElement) => {
    if (prepared.matches(treeSourceOwnerSelector))
      setTreeSourceVisibility(live, prepared.classList.contains("is-tree-source-visible"));
    if (!live.matches("[data-section-body],[data-context-body],details")) return;
    if (
      live.hidden === prepared.hidden &&
      !(
        live instanceof HTMLDetailsElement &&
        prepared instanceof HTMLDetailsElement &&
        live.open !== prepared.open
      )
    )
      return;
    live.hidden = prepared.hidden;
    if (live instanceof HTMLDetailsElement && prepared instanceof HTMLDetailsElement)
      live.open = prepared.open;
    changedFolds.add(live);
  };
  const reconcile = (
    parent: HTMLElement,
    next: HTMLElement,
    atomic: Set<string>,
    fresh: HTMLElement[],
    retained: ReadonlySet<string>,
  ) => {
    // Each suspended cursor resumes placement after its children, just as the
    // native depth-first transaction did. DOM depth must not consume the JS
    // call stack or turn a valid logical address into a partial commit.
    function* children(
      parent: HTMLElement,
      next: HTMLElement,
      withinStructure: boolean,
    ): Generator<{ parent: HTMLElement; next: HTMLElement; withinStructure: boolean }> {
      copyNativeFlowPresentation(parent, next);
      const inlineScroll = captureReadingInlineScroll(parent),
        known = new Map<string, Element>(),
        wanted = new Map(
          [...next.children].flatMap((child) => {
            const key = nativeKey(child);
            return key ? [[key, child] as const] : [];
          }),
        );
      // Retire old gaps before placing the new ones. Otherwise a fresh gap
      // inserted before an obsolete gap makes every following retained section
      // look out of order, moving its entire native subtree and invalidating
      // text ranges, focus and layout for content that has not changed at all.
      for (const child of [...parent.childNodes]) {
        if (readingPresentations.has(child) || isReadingInlineTail(child)) continue;
        const key = nativeKey(child);
        const replacement = key && wanted.get(key);
        const host = nativeHost(child);
        if (
          child instanceof Element &&
          host instanceof Element &&
          replacement &&
          host.localName === replacement.localName
        )
          known.set(key!, child);
        else {
          if (child instanceof HTMLElement) event("airi:content-evicting", child);
          releaseLogicalReadingNode(child);
          if (child instanceof HTMLElement) event("airi:content-evicted", child);
        }
      }
      let before = parent.firstChild;
      for (const wanted of [...next.childNodes]) {
        const key = nativeKey(wanted),
          presentation = key ? known.get(key) : undefined,
          old = presentation && nativeHost(presentation);
        let node: Node = wanted;
        if (
          !key &&
          before instanceof HTMLElement &&
          wanted instanceof HTMLElement &&
          before.hasAttribute("data-logical-gap") &&
          wanted.hasAttribute("data-logical-gap")
        ) {
          // A resized gap does not reorder the retained section after it. Native
          // text ranges and component focus then survive ordinary window updates.
          node = before;
          copyNativeFlowPresentation(before, wanted);
          transferredGapNodes.set(wanted, before);
          before.style.height = wanted.style.height;
          syncNativeListProjection(before, wanted);
        } else if (
          !key &&
          before?.nodeType === Node.TEXT_NODE &&
          wanted.nodeType === Node.TEXT_NODE &&
          before.nodeValue === wanted.nodeValue
        ) {
          node = before;
        } else if (
          old instanceof HTMLElement &&
          wanted instanceof HTMLElement &&
          old.localName === wanted.localName
        ) {
          // Reconcile the authored host, while its runtime wrapper keeps the
          // editor, selection and active commands attached to this window.
          node = presentation!;
          // The private reservation carries geometry, not replacement state.
          // Keep the actual complete unit and its native copy/controller owner.
          if (retained.has(key!)) {
            if (node !== before) placeLogicalReadingNode(parent, node, before);
            before = node.nextSibling;
            continue;
          }
          transferNativeCopyUnit(old, wanted);
          copyNativeFlowPresentation(old, wanted);
          syncNativeListProjection(old, wanted);
          const childStructure = withinStructure || old.matches(nativeStructureLayoutSelector);
          syncNativeStructurePresentation(old, wanted, atomic.has(key!), childStructure);
          if (old.hasAttribute("data-native-list-item"))
            old.toggleAttribute(
              "data-logical-list-marker-hidden",
              wanted.hasAttribute("data-logical-list-marker-hidden"),
            );
          syncFold(old, wanted);
          if (!atomic.has(key!) || !windowHost.hasComplete(key!))
            yield { parent: old, next: wanted, withinStructure: childStructure };
          else
            // Complete native units retain their children to preserve focus and
            // selection. Addressed disclosures within them still receive the
            // prepared logical state, including the floating symbol guide.
            for (const fold of wanted.querySelectorAll<HTMLElement>(
              "[data-logical-node][data-section-body],[data-logical-node][data-context-body],details[data-logical-node]",
            )) {
              const live = old.querySelector<HTMLElement>(
                `[data-logical-node="${fold.dataset.logicalNode}"]`,
              );
              if (live && live.localName === fold.localName) syncFold(live, fold);
            }
        } else if (wanted instanceof HTMLElement) fresh.push(wanted);
        if (node !== before) placeLogicalReadingNode(parent, node, before);
        before = node.nextSibling;
      }
      while (before) {
        const next = before.nextSibling;
        if (!readingPresentations.has(before)) {
          if (before instanceof HTMLElement) event("airi:content-evicting", before);
          releaseLogicalReadingNode(before);
          if (before instanceof HTMLElement) event("airi:content-evicted", before);
        }
        before = next;
      }
      restoreReadingInlineScroll(parent, inlineScroll);
    }
    const pending = [children(parent, next, Boolean(parent.closest(nativeStructureLayoutSelector)))];
    while (pending.length) {
      const current = pending[pending.length - 1].next();
      if (current.done) pending.pop();
      else pending.push(children(current.value.parent, current.value.next, current.value.withinStructure));
    }
  };
  const foldNodeSelector =
    "[data-section-body],[data-context-body],details,[data-native-structure]," + treeSourceOwnerSelector;
  const foldNodes = (root: HTMLElement) => [
    ...(root.matches(foldNodeSelector) ? [root] : []),
    ...root.querySelectorAll<HTMLElement>(foldNodeSelector),
  ];
  const stampFolds = (nodes: Iterable<HTMLElement>) => {
    for (const node of nodes)
      folds.set(
        node,
        JSON.stringify({
          hidden: node.hidden,
          ...(node instanceof HTMLDetailsElement ? { open: node.open } : {}),
        }),
      );
  };
  async function restoreFolds(
    root: HTMLElement,
    signal: AbortSignal,
    read: ReadFolds = (keys, signal) => state.read(keys, signal, snapshot().reference),
  ) {
    const nodes = foldNodes(root);
    if (!nodes.length) return;
    const values = await read(
      nodes.map((node) => nativeKey(node)).filter((key): key is string => Boolean(key)),
      signal,
    );
    for (const node of nodes) {
      const key = nativeKey(node),
        value = key && (values.get(key) as Fold | undefined);
      if (!value) continue;
      if (value.sources !== undefined) setTreeSourceVisibility(node, value.sources);
      node.hidden = value.hidden;
      if (node instanceof HTMLDetailsElement && value.open !== undefined) node.open = value.open;
    }
  }
  async function foldRange(key: string, signal: AbortSignal, paths?: LogicalDocumentPaths) {
    const node = await source!.node(key, signal, paths);
    if (node.type !== "element") return null;
    const position = await source!.position(node, signal, paths);
    if (node.tag === "details") {
      for await (const child of source!.children(node, 0, node.children.count, signal))
        if (child.tag === "summary") {
          const head = await source!.position(child, signal, paths);
          position.from = head.to;
          break;
        }
    }
    return position;
  }
  async function applyReaderFolds(projection: LogicalGeometry, signal: AbortSignal) {
    let after: string | undefined;
    for (;;) {
      const page = await state.range({ gte: "", after, limit: 128 }, signal, stateReference);
      for (const [key, value] of page.entries) {
        if (!/^[a-f0-9]{64}$/u.test(key)) continue;
        const fold = value as Fold,
          range = await foldRange(key, signal);
        if (range)
          await projection.visibility(range.from, range.to, key, !fold.hidden && fold.open !== false, signal);
      }
      if (!page.next) break;
      after = page.next;
    }
  }
  async function prepare(...args: Parameters<typeof prepareOnce>) {
    // The requested pixel position belongs to this transaction's geometry.
    // Native measurement edits its private candidate. Retrying a presentation
    // must not interpret the original position in that candidate's corrected
    // coordinates, or a font completion can move the target to another row.
    let baseline = args[3] ?? geometry.fork();
    const reportRetry = (
      revision: number,
      phase: "prepared" | "interrupted",
      reason = "presentation-changed",
    ) => {
      if (trace)
        console.debug(
          "[reader timing] prepare-retry",
          JSON.stringify({
            reason,
            phase,
            before: revision,
            after: presentationRevision,
            position: args[0],
            forced: !!args[2],
            kind: args[5] ? "map" : "reading",
            baseline: baseline.snapshot().digest,
            candidate: args[3]?.snapshot().digest,
          }),
        );
    };
    for (;;) {
      const revision = presentationRevision;
      let view: Awaited<ReturnType<typeof prepareOnce>> | undefined;
      try {
        args[3] = baseline.fork();
        view = await prepareOnce(...args);
        view.components.validate();
      } catch (error) {
        view?.components.release();
        view?.sandbox.dispose();
        args[1].throwIfAborted();
        const layoutChanged = isReadingComponentLayoutChanged(error);
        if (revision !== presentationRevision || layoutChanged) {
          reportRetry(
            revision,
            view ? "prepared" : "interrupted",
            layoutChanged ? "component-layout-changed" : "presentation-changed",
          );
          if (args[13] && !args[2] && !args[5]) {
            baseline = geometry.fork();
            args[0] = current();
          }
          continue;
        }
        throw error;
      }
      if (revision === presentationRevision) return { ...view, presentationRevision: revision };
      reportRetry(revision, "prepared");
      view.components.release();
      view.sandbox.dispose();
    }
  }
  async function prepareOnce(
    position: number,
    signal: AbortSignal,
    forced?: LogicalDocumentInterval,
    projection = geometry.fork(),
    preview?: ReadingStatePreview,
    mapBand?: {
      from: number;
      to: number;
      measure?: LogicalDocumentInterval;
      support?: LogicalDocumentInterval;
      checkpoint?: () => Promise<void>;
    },
    retained: LogicalDocumentInterval[] = [],
    placement?: { target: TargetLocator; options: ReadingTargetOptions },
    viewportOnly = false,
    targetOwners: string[] = [],
    edge?: "start" | "end",
    readPaths?: LogicalDocumentPaths,
    selectionVisibility = visibility,
    progressive = false,
    // Only a same-state map correction may borrow explicitly retained units
    // while using a forced anchor. Navigation keeps its ordinary preparation.
    coordinateCorrection = false,
  ) {
    let revision = geometry.revision,
      viewport = pendingViewport?.task.signal === signal ? pendingViewport : undefined,
      inputPosition: number | undefined,
      foregroundWaitMs = 0;
    const mapCheckpoint = mapBand?.checkpoint
        ? async () => {
            const started = performance.now();
            await mapBand.checkpoint!();
            foregroundWaitMs += performance.now() - started;
          }
        : undefined,
      readFolds = preview?.read,
      preparationBudget = createReaderTaskBudget(signal),
      budget = mapCheckpoint
        ? () => {
            const pause = preparationBudget();
            return pause && pause.then(mapCheckpoint);
          }
        : preparationBudget,
      paths = readPaths ?? source!.createReadPaths(),
      operationStarted = performance.now(),
      selectionTiming = trace
        ? { passes: 0, progressivePasses: 0, staleSelections: 0, focusMs: 0, rowsMs: 0, classifyMs: 0 }
        : undefined,
      profile = presentation(),
      preparationState = stateReference,
      readingSession = !forced && !mapBand && presentationReading?.pending ? presentationReading : undefined,
      selection = mapBand ? null : getSelection(),
      selectedText = selection && captureLogicalSelection(selection),
      focused =
        !mapBand && document.activeElement instanceof HTMLElement && article!.contains(document.activeElement)
          ? document.activeElement
          : null;
    // Coordinate corrections can explicitly retain a complete mounted
    // neighbourhood while using a forced reading anchor. Carry only that
    // current ownership, not arbitrary new pins or lookahead support.
    const explicitRetention = new Map(
      retained.length
        ? committedUnits
            .filter((row) => retained.some((range) => range.from <= row.from && range.to >= row.to))
            .map((row) => [row.ordinal, row] as const)
        : [],
    );
    let focus: LogicalLayoutRow | null = null,
      rows: LogicalLayoutRow[] = [],
      unit: LogicalLayoutRow | undefined,
      componentUnit: boolean,
      visibleFirst: boolean,
      before: number,
      after: number,
      sourceDemand:
        { from: number; to: number; visible: VisibleFlowGap; top: number; extent: number } | undefined;
    for (;;) {
      const focusStarted = trace ? performance.now() : 0;
      if (selectionTiming) selectionTiming.passes++;
      if (viewport) {
        viewport.selecting = true;
        viewport.position = position;
        viewport.unit = undefined;
        viewport.sourceGap = undefined;
        viewport.retirementPosition = undefined;
        if (trace) viewport.coverage = readingCoverage(position);
      }
      const progressiveReading =
        progressive &&
        !mapBand &&
        !forced &&
        !preview &&
        !placement &&
        !edge &&
        !stateChanging &&
        !presentationReading?.pending &&
        loadedFrom >= 0 &&
        loadedProfile === profile &&
        loadedStateReference === stateReference &&
        loadedFontRevision === fontRevision &&
        loadedPresentationRevision === presentationRevision;
      const nativeMargins = progressiveReading ? windowMargins() : undefined;
      sourceDemand = nativeMargins
        ? await nativeReadingDemand(projection, nativeMargins.before, nativeMargins.after, signal)
        : undefined;
      if (sourceDemand && nativeMargins && !viewportOnly) {
        const dimensions = readerGeometry(),
          frontier = nativeGapWindow(
            {
              ...sourceDemand.visible,
              from: dimensions.top - nativeMargins.before,
              to: innerHeight + nativeMargins.after,
            },
            sourceDemand.top,
            sourceDemand.extent,
          );
        // Urgency still belongs to the visible gap. Continuous reading also
        // consumes the already accepted directional window of that same gap;
        // entry and explicit jumps keep their original visible-first demand.
        if (frontier)
          sourceDemand = {
            ...sourceDemand,
            from: scrollVelocity < 0 ? frontier.from : sourceDemand.from,
            to: scrollVelocity < 0 ? sourceDemand.to : frontier.to,
          };
      }
      if (viewport) viewport.sourceGap = sourceDemand?.visible.gap;
      focus = forced
        ? await projection.location(forced.from, signal)
        : await projection.at(sourceDemand?.from ?? Math.max(0, position - pageStart), signal);
      if (selectionTiming) selectionTiming.focusMs += performance.now() - focusStarted;
      rows = [];
      unit = undefined;
      componentUnit = false;
      // A jump must first deliver the target and the visible reading area.
      // Reserve the wider scrolling window after that commit, using corrected
      // native geometry; cold paragraph estimates must not delay the first view
      // by preparing several screens that the reader has not requested yet.
      visibleFirst = !!placement || (viewportOnly && !presentationReading?.pending);
      const margins = visibleFirst ? firstWindowMargins() : windowMargins();
      before = mapBand
        ? position - pageStart - mapBand.from
        : visibleFirst
          ? margins.before
          : forced
            ? innerHeight / 2
            : margins.before;
      after = mapBand
        ? mapBand.to - position + pageStart
        : visibleFirst
          ? margins.after
          : forced
            ? innerHeight
            : margins.after;
      if (viewport) {
        // Resolving the target can outlive a velocity sample. Publish the
        // actual requested frontier rather than the run() scheduling estimate.
        viewport.before = before;
        viewport.after = after;
      }
      if (progressiveReading) {
        const rowsStarted = trace ? performance.now() : 0;
        if (selectionTiming) selectionTiming.progressivePasses++;
        const visible = visibleInterval(position),
          visibleGaps = sourceDemand ? [sourceDemand] : mountedGaps(visible.from, visible.to),
          gaps = visibleGaps.length
            ? visibleGaps
            : mountedGaps(position - pageStart - before, position - pageStart + after),
          backward = scrollVelocity < 0,
          complete = new Map(committedUnits.map((row) => [row.ordinal, row])),
          gap = visibleGaps.length
            ? visibleGaps[0]
            : backward
              ? ([...gaps].reverse().find((gap) => gap.from < visible.from) ?? gaps[0])
              : (gaps.find((gap) => gap.to > visible.to) ?? gaps.at(-1));
        const candidates: LogicalLayoutRow[] = [];
        let advance = 0;
        for (const candidateGap of gap ? [gap, ...gaps.filter((other) => other !== gap)] : []) {
          for await (const row of projection.between(
            candidateGap.from,
            candidateGap.to,
            signal,
            sourceDemand ? scrollVelocity < 0 : !visibleGaps.length && candidateGap.to <= visible.from,
          )) {
            if (
              sourceDemand &&
              candidateGap === sourceDemand &&
              (row.to <= sourceDemand.visible.gap.from || row.from >= sourceDemand.visible.gap.to)
            )
              continue;
            const mounted = complete.get(row.ordinal);
            // Pixel prefixes can reach a shared boundary in different floating
            // point orders. The frontier still belongs to source units: an
            // already complete neighbour cannot become the next missing unit.
            if (
              !row.ignored &&
              row.height > 0 &&
              !readingUnitPending(row.key) &&
              !(
                mounted?.key === row.key &&
                mounted.from === row.from &&
                mounted.to === row.to &&
                (!sourceDemand || windowHost.has(row.key))
              )
            ) {
              // Do not make ready prose wait for a known domain component.
              // Other native components expose their boundary in the existing
              // local descriptor, before any candidate payload closure is read.
              const component = row.component || (row.structure && row.structure !== "list");
              if (component && readingPreparations.size >= 2) {
                if (candidates.length) break;
                continue;
              }
              if (component && candidates.length) break;
              candidates.push(row);
              advance += Math.max(
                0,
                Math.min(candidateGap.to, row.top + row.height) - Math.max(candidateGap.from, row.top),
              );
              // Adjacent prose shares one bounded native transaction. A real
              // source frontier prepares neighbours before they enter view;
              // very short rows and complete domain components stay bounded.
              if (
                component ||
                advance >=
                  Math.min(innerHeight * (sourceDemand ? 3 : 1), candidateGap.to - candidateGap.from) ||
                candidates.length === (sourceDemand ? 96 : 32)
              )
                break;
            } else if (candidates.length && mounted) {
              // Each batch advances one missing frontier, not both sides of an
              // already mounted unit between independent gaps.
              break;
            }
          }
          if (candidates.length) break;
        }
        if (selectionTiming) selectionTiming.rowsMs += performance.now() - rowsStarted;
        if (candidates.length) {
          // Discover only a short metadata frontier at a time. A component
          // boundary must not open directories for the rest of this screen.
          for (let offset = 0; offset < candidates.length; offset += 4) {
            const classifyStarted = trace ? performance.now() : 0;
            const chunk = candidates.slice(offset, offset + 4),
              ordinary = await source!.ordinaryReadingUnits(chunk, signal, paths);
            if (selectionTiming) selectionTiming.classifyMs += performance.now() - classifyStarted;
            let boundary = false;
            for (const row of chunk) {
              if (!ordinary.has(row.key)) {
                if (readingPreparations.size >= 2) continue;
                if (!rows.length) {
                  rows.push(row);
                  componentUnit = true;
                }
                boundary = true;
                break;
              }
              rows.push(row);
            }
            if (boundary) break;
          }
          rows.sort((left, right) => left.ordinal - right.ordinal);
          unit = rows[0];
        }
        if (!unit && readingPreparations.size) throw pendingReadingUnits;
      }
      // A chosen frontier contains one bounded screen of adjacent ordinary units
      // or one complete component. They share one native layout/geometry transaction;
      // ancestors and required native neighbours still join its preparation.
      if (!unit && mapBand?.support) {
        // A map already owns a source interval and its native neighbours.
        // Estimated heights must not change which source rows prepare that same
        // interval before and after measurement.
        const layout = source!.layout!,
          first = await layout.locate(mapBand.support.from, signal),
          last = await layout.locate(mapBand.support.to - 1, signal);
        let cursor = first.ordinal;
        const end = last.ordinal + 1;
        while (cursor < end) {
          const pause = budget();
          if (pause) await pause;
          const hidden = await projection.hiddenEndOrdinal(cursor, signal);
          if (hidden !== null) {
            cursor = Math.min(end, hidden);
            continue;
          }
          const stop = Math.min(end, cursor + 4),
            batch: Promise<LogicalLayoutRow>[] = [];
          for await (const row of layout.range(cursor, stop, signal))
            // Source rows already certify their ordinals. A bounded batch
            // shares geometry reads without reopening each flow-position path.
            batch.push(projection.locationOf(source!, row.ordinal, row.value, signal));
          const prepared = await Promise.all(batch);
          for (const row of prepared) {
            if (row.ordinal < cursor) continue;
            const hidden = row.height === 0 ? await projection.hiddenEndOrdinal(row.ordinal, signal) : null;
            if (hidden !== null) cursor = Math.max(cursor, Math.min(end, hidden));
            else rows.push(row);
          }
          cursor = Math.max(cursor, stop);
        }
      } else if (!unit)
        for await (const row of projection.between(
          position - pageStart - before,
          position - pageStart + after,
          signal,
        )) {
          const pause = budget();
          if (pause) await pause;
          rows.push(row);
        }
      if (forced) {
        const row = await projection.location(forced.from, signal);
        if (!rows.some((known) => known.ordinal === row.ordinal)) rows.push(row);
      }
      if (!rows.length && projection.total) throw Error("阅读位置没有可呈现的正文");
      if (viewport) {
        const latest = current(),
          visible = visibleInterval(latest),
          selected = rows.filter((row) => !row.ignored && row.height > 0),
          actual = sourceDemand && visibleNativeGap(),
          local =
            sourceDemand && actual && actual.gap === sourceDemand.visible.gap
              ? nativeGapWindow(actual, sourceDemand.top, sourceDemand.extent)
              : undefined,
          // The nearest visible row may already be preparing independently.
          // Its neighbour in the directional window is then valid work, even
          // when it is offscreen. Retrying that same selection in microtasks
          // would prevent the visible row from ever finishing.
          staleSource =
            sourceDemand &&
            actual &&
            (actual.gap !== sourceDemand.visible.gap ||
              (local &&
                (actual.from - actual.top !== sourceDemand.visible.from - sourceDemand.visible.top ||
                  actual.to - actual.top !== sourceDemand.visible.to - sourceDemand.visible.top) &&
                !selected.some((row) => row.top < local.to && row.top + row.height > local.from)));
        if (
          staleSource ||
          (!sourceDemand &&
            Math.abs(latest - position) > 0.5 &&
            selected.length &&
            !mountedCovers(visible.from, visible.to) &&
            !selected.some((row) => row.top < visible.to && row.top + row.height > visible.from))
        ) {
          // The metadata remains useful, but its old pixel target has left
          // the screen. Re-select through these same prepared paths before
          // spending the native lane on DOM the reader has already passed.
          position = latest;
          if (selectionTiming) selectionTiming.staleSelections++;
          continue;
        }
        if (selected.length)
          viewport.unit = {
            from: Math.min(...selected.map((row) => row.top)),
            to: Math.max(...selected.map((row) => row.top + row.height)),
          };
        viewport.selecting = false;
      }
      break;
    }
    if (rows.some((row) => row.height > 0 && !row.ignored && row.structure === "diagram"))
      void ensureDiagramRuntime()
        .then(() => window.__airiDiagramPrepareWorker?.())
        .catch(() => {});
    const windowSelectionReady = trace ? performance.now() : 0;
    const pinned: LogicalDocumentInterval[] = [...retained];
    const retirementPosition = viewport ? current() : position;
    if (viewport) viewport.retirementPosition = retirementPosition;
    const nativeRetirement = Boolean(
      unit &&
      progressive &&
      !mapBand &&
      !forced &&
      !preview &&
      !placement &&
      !edge &&
      !stateChanging &&
      windowHost.ready &&
      loadedStateReference === stateReference &&
      loadedPresentationRevision === presentationRevision &&
      loadedProfile === profile &&
      loadedFontRevision === fontRevision,
    );
    let automaticRetention: LogicalLayoutRow[] = [];
    if (
      !mapBand &&
      !readFolds &&
      (!forced || coordinateCorrection) &&
      !stateChanging &&
      loadedProfile === profile &&
      loadedFontRevision === fontRevision
    ) {
      // Preparation and retirement have different boundaries. Keep nearby
      // mounted units through a direction reversal. Only previously mounted
      // units join retention, never an entire Section/Context ancestor.
      automaticRetention = coordinateCorrection
        ? [...explicitRetention.values()]
        : retainedWindowRows(retirementPosition, nativeRetirement);
    }
    let retirementRows = automaticRetention;
    let independent = nativeRetirement;
    if (independent) {
      const first = rows[0].ordinal,
        last = rows.at(-1)!.ordinal;
      // Existing neighbours provide the native boundary boxes. The rest of
      // the retained window stays installed and never enters this candidate.
      automaticRetention = [
        retirementRows.filter((row) => row.ordinal < first).at(-1),
        retirementRows.find((row) => row.ordinal > last),
      ].filter((row): row is LogicalLayoutRow => row !== undefined);
    }
    // Keep the existing two asynchronous slots. Their slow components must
    // never prevent the foreground lane from preparing ordinary visible text.
    let deferredNative = independent && readingPreparations.size < 2;
    if (independent && componentUnit) automaticRetention = [];
    const pinnedRows = new Map<number, LogicalLayoutRecord & { ordinal: number }>(),
      unresolvedPins = [...pinned],
      pinMounted = (target: Element | null) => {
        const owner = mountedReadingOwner(target),
          row = owner?.row;
        if (!row) {
          const placement = owner?.placement;
          if (!placement) return false;
          // A focused control need not be a layout row. The installed native
          // recipe already proves its source position; retain its first row,
          // not an entire Section/Context body or another address-tree walk.
          const range = { from: placement.from, to: Math.min(placement.to, placement.from + 1) };
          pinned.push(range);
          unresolvedPins.push(range);
          return true;
        }
        // The installed unit already owns its immutable source interval.
        // A retained endpoint needs that unit, not another address-directory
        // lookup followed by a flow-to-layout conversion of the same bounds.
        pinned.push({ from: row.from, to: row.to });
        pinnedRows.set(row.ordinal, row);
        return true;
      },
      pinRange = (range: LogicalDocumentInterval) => {
        pinned.push(range);
        unresolvedPins.push(range);
      };
    for (const owner of heldCodeOwners) {
      if (!article!.contains(owner)) heldCodeOwners.delete(owner);
      else pinMounted(owner);
    }
    for (const owner of new Set([...retainedReadingPoints()].map((point) => point.owner))) {
      if (pinMounted(find(article!, owner))) continue;
      const location = await source!.location(owner, signal);
      if (location) pinRange(await source!.readingBounds(location.from, location.to, signal));
    }
    if (readingSession?.anchor.point) {
      const owner = readingSession.anchor.point.owner;
      if (!pinMounted(find(article!, owner))) {
        const point = await source!.location(owner, signal);
        if (point) pinRange(await source!.readingBounds(point.from, point.to, signal));
      }
    }
    const focusKey = focused?.closest<HTMLElement>("[data-logical-node]")?.dataset.logicalNode;
    if (focusKey) {
      // A complete mounted unit already owns its controls. Resolve their
      // retention through that unit, rather than reopening the document's
      // address directory for each focused span or button in its native recipe.
      // Disclosure state changes geometry, not these source coordinates.
      if (!pinMounted(focused)) {
        const point = await source!.position(await source!.node(focusKey, signal), signal);
        // A focused structural shell (e.g. a phase details element) does not
        // pin its complete interior. Its first layout row retains the shell and
        // keyboard target; content and selection endpoints keep their own rows.
        pinRange(await source!.readingBounds(point.from, Math.min(point.to, point.from + 1), signal));
      }
    }
    if (selectedText?.start && selectedText.end)
      for (const id of new Set([selectedText.start.owner, selectedText.end.owner])) {
        if (pinMounted(find(article!, id))) continue;
        const point = await source!.location(id, signal);
        if (point) pinRange(await source!.readingBounds(point.from, point.to, signal));
      }
    for (const range of mergeLogicalDocumentIntervals(unresolvedPins)) {
      if (range.from === range.to) continue;
      const first = await source!.layout!.locate(range.from, signal),
        last = await source!.layout!.locate(range.to - 1, signal);
      for await (const row of source!.layout!.range(first.ordinal, last.ordinal + 1, signal)) {
        const pause = budget();
        if (pause) await pause;
        pinnedRows.set(row.ordinal, { ...row.value, ordinal: row.ordinal });
      }
    }
    const activeRetentionReady = trace ? performance.now() : 0;
    const rejectedRetentions = new Set<string>();
    let firstPreparationStarted = 0;
    for (;;) {
      const started = performance.now(),
        gzipStarted = contentGzipTimings(),
        inputGeometry = trace ? projection.snapshot().digest : undefined;
      if (trace && !firstPreparationStarted) firstPreparationStarted = started;
      // The last requested row needs its successor to measure the actual
      // advance, including native margin collapse. Otherwise removing that
      // successor shrinks the boundary, repeatedly refilling and retiring the
      // same window. This one lookahead row is support, not viewport coverage.
      const lookahead: LogicalLayoutRow[] = [],
        tail = rows.length
          ? rows.reduce((left, right) => (left.ordinal > right.ordinal ? left : right))
          : undefined;
      if (!mapBand?.support && tail) {
        const next = await projection.after(tail.ordinal, signal);
        if (next) lookahead.push(next);
      }
      if (!mapBand && !forced && !preview) prefetchReadingWindow([...rows, ...lookahead]);
      // A live native patch uses its compiled flow edges, not a successor DOM
      // box. Keep that successor's complete recipe off the foreground read;
      // only a hidden measurement needs to materialize its native boundary.
      const deferredLookahead = independent && !componentUnit && lookahead.length > 0;
      const supportRows = [
        ...rows.filter((row) => !row.ignored && (row.height > 0 || !!mapBand?.measure)),
        ...(deferredLookahead ? [] : lookahead),
        ...automaticRetention,
        // Focus and selection retain the same finite reading units. A
        // scrolling patch already keeps mounted pins in their native shell;
        // complete navigation/state transactions prepare them with the rest
        // of the compiled reading product.
        ...[...pinnedRows.values()].filter(
          (row) =>
            !independent ||
            !committedUnits.some(
              (mounted) => mounted.key === row.key && mounted.from === row.from && mounted.to === row.to,
            ),
        ),
      ];
      const readingUnitsStarted = trace ? performance.now() : 0;
      let compiled = await source!.prepareReadingUnits(supportRows, signal, paths);
      const liveTiming = trace
        ? {
            readingUnitsMs: performance.now() - readingUnitsStarted,
            lookaheadMs: readingUnitsStarted - started,
            visibilityMs: 0,
            domMs: 0,
            foldsMs: 0,
            decorationMs: 0,
            listsMs: 0,
            prepareLocalMs: 0,
            eligibility: {
              independent,
              progressive,
              unit: !!unit,
              componentUnit,
              hostReady: windowHost.ready,
              sameState: loadedStateReference === stateReference,
              samePresentation: loadedPresentationRevision === presentationRevision,
              sameProfile: loadedProfile === profile,
              sameFonts: loadedFontRevision === fontRevision,
            },
            reason: "accepted",
            blocked: undefined as
              | { owner: string; ordinal: number; ancestor: string | null; tag: string; depth: number }
              | undefined,
          }
        : undefined;
      const live = await (async () => {
        const reason = !independent
          ? "not-independent"
          : !compiled
            ? "no-compiled-unit"
            : componentUnit
              ? "complete-component"
              : (bandStart !== 0 && position - pageStart < bandStart + innerHeight * 3) ||
                  (bandEnd < projection.total && position - pageStart + innerHeight * 4 > bandEnd)
                ? "band-boundary"
                : undefined;
        if (reason) {
          if (liveTiming) liveTiming.reason = reason;
          return;
        }
        // Prove the actual native shape before bringing retained list rows
        // into preparation. Natural lists keep their existing live siblings.
        const reading = compiled!,
          visibilityStarted = trace ? performance.now() : 0,
          ranges = selectionVisibility
            ? await selectionVisibility.retain(reading.ranges, signal)
            : reading.ranges,
          visibilityReady = trace ? performance.now() : 0,
          bindings = new Map<string, Node>(),
          sourceNodes = new Map<string, LogicalDocumentNode>(),
          keys = new Set(rows.map((row) => row.key)),
          root = await source!.prepareRanges(ranges, signal, {
            paths,
            componentShells: true,
            readingUnitKeys: keys,
            liveNodeKeys: windowHost.keys(),
            liveUnitKeys: windowHost.completeKeys(),
            bindNode(model, native) {
              if (!bindings.has(model.key)) {
                bindings.set(model.key, native);
                sourceNodes.set(model.key, model);
              }
            },
            bindShell(model, native) {
              if (!bindings.has(model.key)) bindings.set(model.key, native);
            },
          });
        const domReady = trace ? performance.now() : 0;
        await restoreFolds(root, signal);
        const foldsReady = trace ? performance.now() : 0;
        await decorateReadingWindow({ root, source: source!, visibility: selectionVisibility, signal });
        const decorationReady = trace ? performance.now() : 0;
        const naturalLists = rows.every((row) => {
          const native = bindings.get(row.key);
          let lists = 0;
          for (
            let node = native instanceof HTMLElement ? native : native?.parentElement;
            node && node !== root;
            node = node.parentElement
          ) {
            const key = nativeKey(node),
              live = key && windowHost.node(key);
            const projected =
              node.hasAttribute("data-logical-list-projection") ||
              (live instanceof HTMLElement && live.closest("[data-logical-list-projection]"));
            let reason: string | undefined = projected ? "projected-list" : undefined;
            if (!reason) {
              const context = node.closest(".context-host"),
                collection = !!context && node.matches("ol.ctx-collection-list,ul.ctx-collection-list"),
                collectionItem =
                  !!context &&
                  node.matches("li.ctx-context-item") &&
                  node.parentElement?.matches("ol.ctx-collection-list,ul.ctx-collection-list"),
                wholeContextList = !!context && node === native && key === row.key;
              if (node.matches("ul,ol")) {
                lists++;
                if (node.getAttribute("data-native-structure") !== "list" && !collection && !wholeContextList)
                  reason = "unclassified-list";
              } else if (node.matches("li") && !node.hasAttribute("data-native-list-item") && !collectionItem)
                reason = "unclassified-list-item";
            }
            if (reason) {
              if (liveTiming) {
                liveTiming.reason = reason;
                liveTiming.blocked = {
                  owner: row.key,
                  ordinal: row.ordinal,
                  ancestor: key,
                  tag: node.localName,
                  depth: lists,
                };
              }
              return false;
            }
          }
          return true;
        });
        if (liveTiming) {
          liveTiming.visibilityMs = visibilityReady - visibilityStarted;
          liveTiming.domMs = domReady - visibilityReady;
          liveTiming.foldsMs = foldsReady - domReady;
          liveTiming.decorationMs = decorationReady - foldsReady;
          liveTiming.listsMs = performance.now() - decorationReady;
        }
        return naturalLists ? { root, bindings, sourceNodes, keys, ranges } : undefined;
      })();
      if (deferredLookahead && !live) {
        supportRows.push(...lookahead);
        if (compiled) {
          const started = trace ? performance.now() : 0;
          compiled = await source!.prepareReadingUnits(lookahead, signal, paths);
          if (liveTiming) liveTiming.readingUnitsMs += performance.now() - started;
        }
      }
      if (independent && compiled && !live) {
        // A native list's marker and projected prefix depend on which of its
        // branches remain mounted. Include that list's retained rows in its
        // local layout; a sparse frontier alone cannot describe those boxes.
        // Other retained prose and components stay out of this candidate.
        const lists = [...compiled.nodes.values()].flatMap((node) => {
            const range = compiled!.positions.get(node.key);
            return range &&
              compiled!.containers.has(node.key) &&
              (node.tag === "ul" || node.tag === "ol") &&
              rows.some((row) => range.from <= row.from && range.to >= row.to)
              ? [range]
              : [];
          }),
          preparedKeys = new Set(supportRows.map((row) => row.key)),
          retainedKeys = new Set(retirementRows.map((row) => row.key)),
          listRows = committedUnits.filter(
            (row) =>
              !preparedKeys.has(row.key) &&
              (retainedKeys.has(row.key) ||
                pinned.some((range) => range.from < row.to && range.to > row.from)) &&
              lists.some((range) => range.from < row.to && range.to > row.from),
          );
        // A projected native list owns its retained marker/indentation
        // topology. It keeps the ordinary transaction until that dependency
        // can be represented independently of its mounted siblings.
        if (lists.length) deferredNative = false;
        if (listRows.length) {
          automaticRetention.push(...listRows);
          supportRows.push(...listRows);
          compiled = await source!.prepareReadingUnits(listRows, signal, paths);
        }
      }
      let selectionRanges: Awaited<ReturnType<typeof logicalReadingRanges>>;
      if (compiled) {
        selectionRanges = compiled;
      } else {
        independent = false;
        deferredNative = false;
        automaticRetention = retirementRows;
        await source!.prepareMountGroups([...supportRows, ...automaticRetention], signal, paths, trace);
        selectionRanges = await logicalReadingRanges(
          source!,
          [
            ...rows.map(({ from, to }) => ({ from, to })),
            ...(mapBand?.measure ? [mapBand.measure] : []),
            ...pinned,
            ...automaticRetention.map(({ from, to }) => ({ from, to })),
            ...lookahead.map(({ from, to }) => ({ from, to })),
          ],
          signal,
          true,
          paths,
        );
      }
      const ranges =
          live?.ranges ??
          (selectionVisibility
            ? await selectionVisibility.retain(selectionRanges.ranges, signal)
            : selectionRanges.ranges),
        selected = new Map<number, LogicalLayoutRow>(rows.map((row) => [row.ordinal, row]));
      const supportReady = performance.now();
      for (const range of ranges) {
        const [first, last] = await Promise.all([
          source!.layout!.locate(range.from, signal),
          source!.layout!.locate(range.to - 1, signal),
        ]);
        for await (const item of source!.layout!.range(first.ordinal, last.ordinal + 1, signal)) {
          const pause = budget();
          if (pause) await pause;
          if (!selected.has(item.ordinal))
            selected.set(
              item.ordinal,
              await projection.locationOf(source!, item.ordinal, item.value, signal),
            );
        }
      }
      if (placement && !mapBand) {
        // Target support can add ancestor Section heads after the visible
        // rows acquired their groups. Give those actual selected owners the
        // same completed recipes before DOM preparation, without rewarming
        // an ordinary scrolling transaction's retained neighbourhood.
        const prepared = new Set([...rows, ...lookahead].map((row) => row.key)),
          support = [...selected.values()].filter(
            (row) =>
              !prepared.has(row.key) &&
              !row.ignored &&
              row.height > 0 &&
              !source!.preparedTextLayout(row.key, paths),
          );
        if (support.length) await source!.prepareMountGroups(support, signal, paths, trace);
      }
      const modelReady = performance.now(),
        modelGzip = contentGzipTimings(gzipStarted),
        dimensions = readerGeometry();
      const listMarkers = new Map<string, LogicalDocumentInterval>();
      for (const [key, node] of compiled?.nodes ?? []) {
        const bounds = compiled!.positions.get(key);
        if (node.marker && bounds)
          listMarkers.set(key, { from: bounds.from + node.marker.from, to: bounds.from + node.marker.to });
      }
      if (live && compiled) {
        // These complete native prose units are ready to read. Their live
        // parent already owns typography, neighbouring margins and controls;
        // another hidden article must not stand between bytes and display.
        const { root, bindings, sourceNodes, keys } = live,
          atomic = new Set([
            ...keys,
            ...[...selected.values()]
              .filter((row) => bindings.has(row.key) && sourceNodes.has(row.key))
              .map((row) => row.key),
          ]),
          retire = new Set(
            committedUnits
              .filter(
                (row) =>
                  !retirementRows.some((kept) => kept.key === row.key) &&
                  !pinned.some((range) => range.from < row.to && range.to > row.from) &&
                  !keys.has(row.key),
              )
              .map((row) => row.key),
          ),
          start = bandStart,
          end = Math.min(projection.total, start + BAND),
          coordinate = async (flow: number) =>
            flow === source!.manifest.flow!.count
              ? projection.total
              : (await projection.location(flow, signal)).top,
          localStarted = trace ? performance.now() : 0,
          local = await windowHost.prepareLocal({
            root,
            positions: compiled.positions,
            bindings,
            atomic,
            containers: compiled.containers,
            markers: listMarkers,
            retire,
            signal,
            async gap(from, to) {
              const size = await clippedLogicalGap(
                projection,
                { from, to },
                { from: start, to: end },
                coordinate,
                signal,
              );
              return createFlowGap(from, to, size.height, size.extent, size);
            },
          }),
          localReady = trace ? performance.now() : 0,
          removedGaps = new Set(local.removedGaps),
          gaps = [...committedGaps.filter((gap) => !removedGaps.has(gap)), ...local.addedGaps],
          kept = committedUnits.filter((row) => !local.retired.has(row.key)),
          covered = new Map(kept.map((row) => [row.ordinal, row]));
        for (const row of selected.values()) {
          const node = bindings.get(row.key);
          if (node && atomic.has(row.key) && root.contains(node)) covered.set(row.ordinal, row);
        }
        for (const row of rows) covered.set(row.ordinal, row);
        for (const row of kept) if (!selected.has(row.ordinal)) selected.set(row.ordinal, row);
        if (pendingViewport?.task.signal === signal) pendingViewport = undefined;
        if (trace) {
          liveTiming!.prepareLocalMs = localReady - localStarted;
          console.debug(
            "[reader timing] prepare",
            JSON.stringify({
              path: "live",
              totalMs: performance.now() - operationStarted,
              setupMs: firstPreparationStarted - operationStarted,
              windowSelectionMs: windowSelectionReady - operationStarted,
              selectionTiming,
              activeRetentionMs: activeRetentionReady - windowSelectionReady,
              reprepareMs: started - firstPreparationStarted,
              modelMs: modelReady - started,
              supportMs: supportReady - started,
              recordsMs: modelReady - supportReady,
              modelGzip,
              local: liveTiming,
              localSetupMs: localStarted - modelReady,
              coverageMs: performance.now() - localReady,
              preparation: {
                kind: "reading",
                forced: !!forced,
                viewportOnly,
                position,
                physicalDemand: !!sourceDemand,
                rows: rows.length,
                selected: selected.size,
                covered: covered.size,
                retained: kept.length,
                fresh: local.fresh.length,
                firstOrdinal: rows[0]?.ordinal,
                lastOrdinal: rows.at(-1)?.ordinal,
              },
            }),
          );
        }
        return {
          live: true,
          physicalDemand: !!sourceDemand,
          listMarkers,
          root,
          cameraBoxes: new Map<string, VirtualBox>(),
          gaps,
          patch: { ...local, gaps },
          compiledPositions: compiled.positions,
          compiledContainers: compiled.containers,
          bindings,
          paths,
          revision,
          profile,
          fontRevision,
          fontSettlement: readerFontSettlement,
          projection,
          observations: undefined,
          sandbox: { dispose() {} },
          components: {
            validate() {
              signal.throwIfAborted();
            },
            commit() {},
            release() {},
          },
          rows,
          selected,
          coveredUnits: [...covered.values()].sort((left, right) => left.ordinal - right.ordinal),
          sourceNodes,
          nativeEmptyText: new Set<string>(),
          retainedUnits: new Map<string, { node: HTMLElement; parent: HTMLElement; box: VirtualBox }>(),
          retentionState: stateReference,
          traceBindings: trace ? bindings : undefined,
          anchor: focus,
          start,
          end,
          dimensions,
          position: current(),
          progressive: { before, after },
          edge,
          positionReady: true,
          refillWindow: false,
          refine: false,
          selectedText,
          focused,
          readingSession,
          viewport: undefined,
          inputPosition: undefined,
        };
      }
      const retainedUnits = new Map<string, { node: HTMLElement; parent: HTMLElement; box: VirtualBox }>(),
        retainedComponents = new Map<string, RetainedReadingComponent>(),
        retainedBoxes = new Map<string, VirtualBox>(),
        retentionState = stateReference;
      if (
        automaticRetention.length &&
        loadedStateReference === stateReference &&
        loadedPresentationRevision === presentationRevision &&
        !presentationReading?.pending
      ) {
        const demanded = [...rows, ...lookahead, ...pinned],
          // An unchanged complete unit can also be in this window's
          // visible/lookahead demand. Its live DOM already owns that content;
          // only the new frontier needs another native preparation.
          candidates = automaticRetention,
          keys = new Set(candidates.map((row) => row.key)),
          live = new Map<string, HTMLElement | null>();
        for (const node of article!.querySelectorAll<HTMLElement>("[data-logical-node]")) {
          const key = node.dataset.logicalNode!;
          if (keys.has(key)) live.set(key, live.has(key) ? null : node);
        }
        for (const row of candidates) {
          const node = live.get(row.key),
            filetree = node?.matches(".custom-block.filetree") ?? false;
          if (
            !node ||
            rejectedRetentions.has(row.key) ||
            (!node.matches("p,pre,h1,h2,h3,h4,h5,h6") && !node.matches("[data-diagram]") && !filetree) ||
            nativeHost(node) !== node ||
            !virtualBoxIsMeasurable(node) ||
            (filetree && node.querySelector("[data-logical-gap]")) ||
            (!filetree &&
              !node.matches("[data-diagram]") &&
              node.querySelector(
                "img,svg,math,canvas,video,audio,iframe,object,embed,input,textarea,select,button,details,[contenteditable],[data-shard],[data-diagram],[data-logical-gap]",
              )) ||
            (filetree ? node.parentElement : node)?.closest(
              "ol,ul,li,table,[data-native-structure],summary,.section-head,.reader-block-tools,.ctx-toolbar,.ctx-entry-slot",
            )
          )
            continue;
          const model = await source!.node(row.key, signal, paths);
          let component: RetainedReadingComponent | undefined;
          if (node.matches("[data-diagram]")) {
            if (
              (!coordinateCorrection &&
                demanded.some((range) => range.from < row.to && range.to > row.from)) ||
              row.component !== row.key ||
              model.component?.kind !== "diagram" ||
              model.span?.count !== row.to - row.from
            )
              continue;
            component = retainDiagramComponent(node, source!, signal);
            if (!component) continue;
          } else if (
            !model.layoutRoot ||
            model.tag !== node.localName ||
            model.component ||
            model.span?.count !== row.to - row.from ||
            (filetree &&
              (model.presentation?.mount !== "component" || model.presentation.renderer !== "native")) ||
            (/^h[1-6]$/u.test(node.localName) &&
              (node.matches("[tabindex],[contenteditable]") || node.querySelector("a,[tabindex]")))
          )
            continue;
          let independent = true;
          for (let parent: HTMLElement | null = node; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            if (
              !["block", "flow-root", "contents"].includes(style.display) ||
              !["static", "relative"].includes(style.position) ||
              style.float !== "none" ||
              style.transform !== "none" ||
              style.columnCount !== "auto" ||
              style.columnWidth !== "auto"
            ) {
              independent = false;
              break;
            }
            if (parent === article) break;
          }
          if (
            !independent ||
            !(
              await projection.precision(
                row.from,
                row.to,
                measurementConfiguration(profile, fontRevision),
                signal,
              )
            ).localExact
          )
            continue;
          const box = measureVirtualBox(node);
          retainedUnits.set(row.key, { node, parent: node.parentElement!, box });
          retainedBoxes.set(row.key, box);
          if (component) retainedComponents.set(row.key, component);
        }
      }
      let sandbox: ReturnType<typeof nativeSandbox> | undefined;
      let start = sourceDemand
          ? bandStart
          : Math.max(0, Math.min(position - pageStart - BAND / 2, projection.total - BAND)),
        end = Math.min(projection.total, start + BAND);
      const gaps: FlowGap[] = [],
        coordinates = new Map<number, number>();
      for (const row of selected.values())
        if (row.from < row.to) {
          coordinates.set(row.from, row.top);
          coordinates.set(row.to, row.top + row.height);
        }
      let coordinateRevision = projection.revision,
        coordinateReads = 0,
        coordinateReuses = 0;
      const coordinate = async (flow: number) => {
        signal.throwIfAborted();
        if (coordinateRevision !== projection.revision) {
          coordinates.clear();
          coordinateRevision = projection.revision;
        }
        const known = coordinates.get(flow);
        if (known !== undefined) {
          coordinateReuses++;
          return known;
        }
        coordinateReads++;
        const value =
          flow === source!.manifest.flow!.count
            ? projection.total
            : (await projection.location(flow, signal)).top;
        coordinates.set(flow, value);
        return value;
      };
      const updateGaps = async () => {
        const plan: {
          node: HTMLElement | null;
          gap: FlowGap;
          height: number;
          extent: number;
          cutBefore: number;
          cutAfter: number;
        }[] = [];
        for (const gap of gaps) {
          const pause = budget();
          if (pause) await pause;
          const size = await clippedLogicalGap(projection, gap, { from: start, to: end }, coordinate, signal);
          if (
            size.height !== gap.height ||
            size.extent !== gap.extent ||
            size.cutBefore !== gap.cutBefore ||
            size.cutAfter !== gap.cutAfter
          )
            plan.push({ node: gap.node, gap, ...size });
        }
        // Directory reads can yield to network/IndexedDB and render a frame.
        // Finish the height plan before touching an attached native tree, so
        // no intermediate subset of gaps causes another deep native layout.
        signal.throwIfAborted();
        for (const { node, gap, height, extent, cutBefore, cutAfter } of plan) {
          if (node) node.style.height = height + "px";
          gap.height = height;
          gap.extent = extent;
          gap.cutBefore = cutBefore;
          gap.cutAfter = cutAfter;
        }
        return fitNativeFlowGaps(gaps, 1, measurementConfiguration(profile)) || plan.length > 0;
      };
      let components: PreparedReadingComponents | undefined;
      const boundNodes = new Map<string, Node>(),
        sourceNodes = new Map<string, LogicalDocumentNode>(),
        nativeEmptyText = new Set<string>(),
        selectedKeys = new Set([...selected.values()].map((row) => row.key)),
        componentRanges = [...rows, ...automaticRetention, ...pinned],
        requestedComponent = (row: LogicalDocumentInterval) =>
          !independent || componentRanges.some((range) => range.from <= row.from && range.to >= row.to),
        includeComponent = independent
          ? (node: HTMLElement) => {
              for (
                let parent: HTMLElement | null = node;
                parent && parent !== root;
                parent = parent.parentElement
              ) {
                const key = parent.dataset.logicalNode,
                  range = key && compiled?.positions.get(key);
                if (range && requestedComponent(range)) return true;
              }
              return false;
            }
          : undefined;
      const scopeTask = new AbortController(),
        scopeSignal = AbortSignal.any([signal, scopeTask.signal]),
        diagrams = [...selected.values()].filter(
          (row) =>
            row.height > 0 &&
            !row.ignored &&
            row.structure === "diagram" &&
            row.component === row.key &&
            requestedComponent(row) &&
            !retainedBoxes.has(row.key),
        ),
        scopeRows = diagrams.values(),
        scopeJobs = Array.from({ length: Math.min(4, diagrams.length) }, async () => {
          for (const row of scopeRows) {
            const node = await source!.node(row.key, scopeSignal, paths);
            if (node.key === row.key && node.component?.kind === "diagram")
              await source!.componentReadScope(node, scopeSignal, paths);
          }
        }),
        scopesReady = Promise.all(scopeJobs);
      // Figure shells omit their member bodies. Bind only the selected
      // figures' local directories while this window builds DOM and fonts;
      // measurement subscribes to the same authenticated pending scope.
      void scopesReady.catch(() => {});
      let root: HTMLElement;
      const nativeTask = deferredNative && pending?.signal === signal ? pending : undefined,
        resumeNative = nativeTask ? deferReadingUnits(nativeTask, rows) : undefined;
      if (resumeNative) viewport = undefined;
      try {
        await mapCheckpoint?.();
        root = await source!.prepareRanges(ranges, signal, {
          retainedBoxes,
          componentShells: true,
          bindNodeKeys: compiled ? undefined : selectedKeys,
          bindNode: (model, native) => {
            if ((compiled || selectedKeys.has(model.key)) && !boundNodes.has(model.key)) {
              boundNodes.set(model.key, native);
              sourceNodes.set(model.key, model);
            }
          },
          bindShell: (model, native) => {
            if (compiled && !boundNodes.has(model.key)) boundNodes.set(model.key, native);
          },
          paths,
          shells: selectionVisibility
            ? await selectionVisibility.retainShells(selectionRanges.shells, signal)
            : selectionRanges.shells,
          gap: async (from, to) => {
            const size = await clippedLogicalGap(
              projection,
              { from, to },
              { from: start, to: end },
              coordinate,
              signal,
            );
            const gap = createFlowGap(from, to, size.height, size.extent, size);
            gaps.push(gap);
            return gap.node;
          },
        });
        await restoreFolds(root, signal, readFolds);
        await decorateReadingWindow({ root, source: source!, visibility: selectionVisibility, signal });
        await mapCheckpoint?.();
        root.dataset.readingRenderSandbox = "";
        root.style.width = article!.getBoundingClientRect().width + "px";
        root.style.maxWidth = "none";
        root.style.marginInline = "0";
        // The live article inherits this runtime metric from #app. Its
        // private native tree has no app ancestor; a taller search toolbar
        // must reserve the same camera space before components restore views.
        root.style.setProperty("--topbar-h", getComputedStyle(article!).getPropertyValue("--topbar-h"));
        // Measure the requested window near the viewport origin. A hidden
        // leading gap can otherwise put native boxes far from that origin,
        // losing the subpixel advances needed by successive map groups.
        root.style.position = "relative";
        root.style.top = start - (sourceDemand?.from ?? position - pageStart) + "px";
        await updateGaps();
        const listProjection = await prepareNativeListProjection(root, signal);
        // Reuse the parsed reader sheet only after the actual bounded tree
        // proves that no local sheet needs to follow it in the cascade.
        // @import/@scope and unsupported browsers keep the ordinary owner.
        sandbox = nativeSandbox(undefined, {
          hidden: true,
          sharedStyles: !root.querySelector("style,link"),
        });
        const style = getComputedStyle(document.documentElement);
        const nativeProfile = {
          width: article!.getBoundingClientRect().width,
          fontScale: Number(style.getPropertyValue("--font-scale")) || 1,
          codeFontScale: Number(style.getPropertyValue("--code-font-scale")) || 1,
          dslFontScale: Number(style.getPropertyValue("--dsl-font-scale")) || 1,
          theme: document.documentElement.classList.contains("code-light")
            ? ("light" as const)
            : ("dark" as const),
        };
        sandbox.configure(nativeProfile);
        sandbox.body.append(root);
        fitNativeFlowGaps(gaps, 1, measurementConfiguration(profile));
        let rejected = false;
        for (const [key, handle] of retainedComponents) {
          handle.validate();
          const candidate = boundNodes.get(key);
          if (!(candidate instanceof HTMLElement) || !handle.matches(candidate)) {
            rejectedRetentions.add(key);
            rejected = true;
          }
        }
        if (rejected) {
          sandbox.dispose();
          if (nativeTask && readingPreparations.has(nativeTask)) await resumeNative!();
          continue;
        }
        const domReady = performance.now();
        await Promise.all([
          waitForLayoutFonts(root, undefined, signal),
          decodeReadingImages(root, signal, true, !!mapBand),
        ]);
        signal.throwIfAborted();
        await finishNativeListProjection(listProjection, signal);
        const assetsReady = performance.now();
        for (;;) {
          await mapCheckpoint?.();
          await prepareNativeStructureLayouts(root, source!, signal, {
            paths,
            profile: nativeProfile,
            presentation: profile,
            fontRevision: () => fontRevision,
            live: article!,
          });
          prepareNativeStructurePresentation(root);
          const fonts = fontRevision;
          await waitForLayoutFonts(root, undefined, signal);
          if (fonts === fontRevision) break;
        }
        const structuresReady = performance.now();
        await scopesReady;
        const scopesFinished = performance.now();
        await mapCheckpoint?.();
        components = await prepareReadingComponents(root, {
          signal,
          document: source!,
          paths,
          live: article!,
          retained: retainedComponents,
          include: includeComponent,
          // A visibility projection uses forced only to preserve the reading
          // anchor. Its retained complete components still have the same
          // state; their controllers certify content, fonts and native layout.
          reuseLive:
            !mapBand &&
            !readFolds &&
            (!forced || (!!selectionVisibility && selectionVisibility !== visibility)),
          readState: readFolds,
          componentPresentation: preview?.componentPresentation,
          targets: [
            ...[
              ...new Set([
                ...targetOwners,
                ...[selectedText?.start?.owner, selectedText?.end?.owner].filter((id): id is string =>
                  Boolean(id),
                ),
              ]),
            ].map((id) => ({ kind: "owner" as const, id })),
            ...(focusKey ? [{ kind: "node" as const, key: focusKey }] : []),
          ],
        });
        const componentsReady = performance.now();
        await mapCheckpoint?.();
        await decodeReadingImages(root, signal, true, !!mapBand);
        const fontSettlement = await waitForLayoutFonts(root, undefined, signal, {
          include: independent ? [article!] : [...retainedUnits.values()].map(({ node }) => node),
        });
        if (resumeNative) {
          await resumeNative();
          if (preparationState !== stateReference || profile !== presentation()) {
            nativeTask!.abort();
            signal.throwIfAborted();
          }
          // Other units may have committed while this native island was
          // preparing. Keep their geometry and live DOM; only these units'
          // new native observations are applied below. The completed tree
          // and component controllers are kept through the current placement.
          projection = geometry.fork();
          revision = geometry.revision;
          position = current();
          // The resumed unit has no pending viewport to cancel or retire.
          // Keep only its input coordinate: later async measurement must not
          // consume scrolling received before this unit finally installs.
          inputPosition = position;
          focus = await projection.location(rows[0].from, signal);
          retirementRows = retainedWindowRows(position, independent);
          automaticRetention = [];
          start = sourceDemand
            ? bandStart
            : Math.max(0, Math.min(position - pageStart - BAND / 2, projection.total - BAND));
          end = Math.min(projection.total, start + BAND);
          root.style.top = start - (sourceDemand ? focus.top : position - pageStart) + "px";
          coordinates.clear();
          coordinateRevision = -1;
          for (const [ordinal, row] of selected)
            selected.set(ordinal, await projection.locationOf(source!, ordinal, row, signal));
          await updateGaps();
        }
        const componentAssetsReady = performance.now();
        await mapCheckpoint?.();
        const measuredFonts = fontRevision;
        fitNativeFlowGaps(gaps, 1, measurementConfiguration(profile, measuredFonts));
        const wantedRows = new Set(
            [...selected.values()].filter((row) => !row.ignored).map((row) => row.key),
          ),
          nativeRows = new Map<string, HTMLElement>(
            [...boundNodes].flatMap(([key, node]) =>
              wantedRows.has(key) && node instanceof HTMLElement && root.contains(node)
                ? [[key, node] as const]
                : [],
            ),
          ),
          walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        // Only this prepared window is traversed. Re-querying from its root
        // for each row repeatedly walks every retained native ancestor, even
        // when the row has no measurable element (e.g. source whitespace).
        while (nativeRows.size < wantedRows.size && walker.nextNode()) {
          const pause = budget();
          if (pause) await pause;
          const node = walker.currentNode as HTMLElement,
            key = node.getAttribute("data-logical-node");
          if (key && wantedRows.has(key) && !nativeRows.has(key)) nativeRows.set(key, node);
          // A closed native recipe can have several roots with the same key.
          // Preserve querySelector's first-in-document-order measurement.
          if (nativeRows.size === wantedRows.size) break;
        }
        const refreshSelectedGeometry = async () => {
          const ordinals = [...selected.keys()].sort((a, b) => a - b),
            retainedGeometry = projection.directory();
          for (let index = 0; index < ordinals.length;) {
            const from = ordinals[index];
            let to = from + 1;
            while (++index < ordinals.length && ordinals[index] === to) to++;
            for await (const row of retainedGeometry.range(from, to, signal)) {
              const pause = budget();
              if (pause) await pause;
              selected.set(row.ordinal, {
                ...selected.get(row.ordinal)!,
                top: row.start,
                height: row.extent,
              });
            }
          }
        };
        const measureWindow = async () => {
          const visible = measureNativeFlow(root, nativeRows.values(), () =>
            [...selected.values()]
              .sort((a, b) => a.ordinal - b.ordinal)
              .flatMap((row) => {
                if (row.ignored) return [];
                const node = nativeRows.get(row.key);
                if (
                  !node ||
                  !node.getClientRects().length ||
                  node.closest("[hidden],details:not([open]) > :not(summary)")
                )
                  return [];
                const box = measureVirtualBox(node),
                  rect = node.getBoundingClientRect(),
                  position = getComputedStyle(node).position,
                  outsideFlow = position === "absolute" || position === "fixed";
                return [
                  {
                    row,
                    node,
                    top: rect.top,
                    height: outsideFlow ? 0 : box.height + Math.max(0, box.after),
                    outsideFlow,
                  },
                ];
              }),
          );
          const changes: { ordinal: number; height: number }[] = [],
            measured: number[] = [],
            uncertain: number[] = [];
          for (const row of selected.values()) {
            // Ordinary inter-block whitespace and comments have zero estimated
            // advance too, but are not ignored author content. Observe their
            // actual native boxes before granting a zero-advance proof.
            if (row.height !== 0) continue;
            const node = boundNodes.get(row.key),
              parent = node?.parentElement;
            if (
              !node ||
              !parent ||
              !root.contains(node) ||
              parent.closest("[hidden],details:not([open]) > :not(summary)")
            )
              continue;
            if (node instanceof Comment) measured.push(row.ordinal);
            // This observer handles short native fields. Longer fields remain
            // readable and unknown until a range-aware observer can prove them.
            else if (node instanceof Text && node.length <= 4096) {
              const range = document.createRange();
              range.selectNode(node);
              const rect = range.getBoundingClientRect();
              if (rect.width === 0 && rect.height === 0) {
                measured.push(row.ordinal);
                if (!node.data.trim()) nativeEmptyText.add(row.key);
              }
            } else if (node instanceof HTMLElement) {
              const style = getComputedStyle(node);
              const rect = node.getBoundingClientRect();
              if (
                style.position === "absolute" ||
                style.position === "fixed" ||
                style.display === "none" ||
                (rect.height === 0 &&
                  Number.parseFloat(style.marginTop) === 0 &&
                  Number.parseFloat(style.marginBottom) === 0)
              )
                measured.push(row.ordinal);
            }
          }
          for (let index = 0; index < visible.length; index++) {
            const item = visible[index],
              next = visible[index + 1];
            if (!requestedComponent(item.row) && (item.row.component || item.row.structure === "diagram"))
              continue;
            // A retained box remains its predecessor's native margin boundary;
            // its own advance keeps the existing proof rather than a new sample.
            if (retainedBoxes.has(item.row.key)) continue;
            if (
              mapBand?.measure &&
              (item.row.from < mapBand.measure.from || item.row.to > mapBand.measure.to)
            )
              continue;
            const contiguous =
              next && (await projection.measureRows(item.row.ordinal + 1, next.row.ordinal, signal)) === 0;
            let gapBoundary: number | undefined;
            if (!contiguous && !item.outsideFlow) {
              const boundary = gaps
                .filter((gap) => gap.from >= item.row.to && nativeGapStart(gap) !== undefined)
                .sort((left, right) => left.from - right.from)[0];
              if (boundary && (await projection.measure(item.row.to, boundary.from, signal)) === 0)
                gapBoundary = nativeGapStart(boundary);
            }
            const measuredEnd =
              !contiguous &&
              (await projection.measureRows(item.row.ordinal + 1, source!.layout!.root.count, signal)) === 0;
            const height =
              contiguous && !item.outsideFlow && !next.outsideFlow
                ? Math.max(item.height, next.top - item.top)
                : gapBoundary !== undefined
                  ? Math.max(item.height, gapBoundary - item.top)
                  : item.outsideFlow
                    ? 0
                    : // Without the next native box, its preceding margin strut is
                      // not measurable. A boundary sample is a lower bound, not
                      // evidence that a previously measured advance became smaller.
                      measuredEnd
                      ? item.height
                      : Math.max(item.row.height, item.height);
            const exact =
              (contiguous && !item.outsideFlow && !next.outsideFlow) ||
              gapBoundary !== undefined ||
              item.outsideFlow ||
              measuredEnd;
            const changesHeight = Math.abs(height - item.row.height) >= 1 / 64;
            // A complete native observation stays complete when its numeric
            // difference is below the existing geometry-update resolution. The
            // no-op update must not turn an observed row back into an unknown.
            if (exact) measured.push(item.row.ordinal);
            else uncertain.push(item.row.ordinal);
            if (changesHeight) changes.push({ ordinal: item.row.ordinal, height });
          }
          if (changes.length || measured.length || uncertain.length)
            await projection.correct(
              changes,
              signal,
              measured,
              measurementConfiguration(profile, measuredFonts),
              uncertain,
            );
          // Remote map publication transfers only observations made by this
          // native tree. A fork also contains older estimates and proofs for
          // unrelated rows; those are not results of this preparation.
          const observations = mapBand
            ? new Map<number, { key: string; height: number; exact: boolean }>()
            : undefined;
          if (observations) {
            const heights = new Map(changes.map(({ ordinal, height }) => [ordinal, height]));
            for (const [ordinals, exact] of [
              [measured, true],
              [uncertain, false],
            ] as const)
              for (const ordinal of ordinals) {
                const row = selected.get(ordinal)!;
                observations.set(ordinal, {
                  key: row.key,
                  height: heights.get(ordinal) ?? row.height,
                  exact,
                });
              }
          }
          const anchor = focus && projection.total ? await projection.location(focus.from, signal) : null;
          const at = anchor?.top ?? 0;
          start = sourceDemand ? bandStart : Math.max(0, Math.min(at - BAND / 2, projection.total - BAND));
          end = Math.min(projection.total, start + BAND);
          const gapsChanged = await updateGaps();
          signal.throwIfAborted();
          const corrected = [];
          for (const row of rows)
            corrected.push(await projection.locationOf(source!, row.ordinal, row, signal));
          // Geometry corrections also resize native gaps. A paragraph measured
          // before those writes can have a different margin advance afterwards.
          // Check the final tree before returning its geometry/paint candidate;
          // never defer this dependency to a later map capture of the same rows.
          const missingGap = gaps.some((gap) => !gap.node && gap.height > 0);
          let nativeChanged = missingGap;
          const correctedHeights = new Map(changes.map(({ ordinal, height }) => [ordinal, height])),
            finalBoxes =
              gapsChanged || changes.length
                ? measureNativeFlow(
                    root,
                    visible.map(({ node }) => node),
                    () =>
                      visible.map(({ node, outsideFlow }) => {
                        const box = measureVirtualBox(node);
                        return {
                          top: node.getBoundingClientRect().top,
                          height: outsideFlow ? 0 : box.height + Math.max(0, box.after),
                        };
                      }),
                  )
                : [];
          for (let index = 0; (gapsChanged || changes.length) && index < visible.length; index++) {
            const item = visible[index],
              next = visible[index + 1];
            if (!requestedComponent(item.row) && (item.row.component || item.row.structure === "diagram"))
              continue;
            if (retainedBoxes.has(item.row.key)) continue;
            if (
              mapBand?.measure &&
              (item.row.from < mapBand.measure.from || item.row.to > mapBand.measure.to)
            )
              continue;
            const pause = budget();
            if (pause) await pause;
            const currentHeight = correctedHeights.get(item.row.ordinal) ?? item.row.height,
              own = finalBoxes[index].height,
              contiguous =
                next && (await projection.measureRows(item.row.ordinal + 1, next.row.ordinal, signal)) === 0,
              measuredEnd =
                !contiguous &&
                (await projection.measureRows(item.row.ordinal + 1, source!.layout!.root.count, signal)) ===
                  0,
              boundary =
                !contiguous && !item.outsideFlow
                  ? gaps
                      .filter((gap) => gap.from >= item.row.to && nativeGapStart(gap) !== undefined)
                      .sort((left, right) => left.from - right.from)[0]
                  : undefined,
              gapBoundary =
                boundary && (await projection.measure(item.row.to, boundary.from, signal)) === 0
                  ? nativeGapStart(boundary)
                  : undefined,
              height =
                contiguous && !item.outsideFlow && !next.outsideFlow
                  ? Math.max(own, finalBoxes[index + 1].top - finalBoxes[index].top)
                  : gapBoundary !== undefined
                    ? Math.max(own, gapBoundary - finalBoxes[index].top)
                    : item.outsideFlow
                      ? 0
                      : measuredEnd
                        ? own
                        : Math.max(currentHeight, own);
            if (Math.abs(height - currentHeight) >= 1 / 64) {
              nativeChanged = true;
              break;
            }
          }
          return { changes, observations, anchor, corrected, nativeChanged, missingGap };
        };
        let measurement = await measureWindow();
        const listProjectionCurrent = () =>
          listProjection.every(({ pairs }) =>
            pairs.every(({ list, gap }) => {
              const leading = list.previousElementSibling;
              return (
                Number.parseFloat(gap.style.height) > 0 &&
                leading instanceof HTMLElement &&
                leading.hasAttribute("data-logical-gap") &&
                Number.parseFloat(leading.style.height) > 0
              );
            }),
          );
        while (
          measurement.nativeChanged &&
          !measurement.missingGap &&
          // A zero prefix needs the original native list topology again.
          listProjectionCurrent() &&
          measuredFonts === fontRevision &&
          (!fontSettlement || fontSettlement.unchanged()) &&
          profile === presentation()
        ) {
          const pause = budget();
          if (pause) await pause;
          components.validate();
          // Corrected geometry can change the observed native advance without
          // changing prepared content. Re-measure against that new baseline;
          // rebuilding it would repeat the same source and component work.
          await refreshSelectedGeometry();
          measurement = await measureWindow();
        }
        const { changes, anchor, corrected, nativeChanged } = measurement;
        if (nativeChanged) {
          rows = corrected;
          components.release();
          sandbox.dispose();
          continue;
        }
        let correctedPosition =
            anchor && focus ? pageStart + anchor.top + position - pageStart - focus.top : position,
          positionReady = !placement;
        if (placement && anchor) {
          const target = findTarget(root, placement.target),
            node = root.querySelector<HTMLElement>(`[data-logical-node="${anchor.key}"]`);
          if (target && node) {
            correctedPosition = Math.max(
              0,
              Math.min(
                Math.max(0, pageStart + projection.total - innerHeight),
                pageStart +
                  anchor.top +
                  readingTargetOffset(target, placement.options, root) -
                  node.getBoundingClientRect().top,
              ),
            );
            positionReady = true;
          }
        }
        if (edge) {
          correctedPosition = edge === "end" ? Math.max(0, pageStart + projection.total - innerHeight) : 0;
          start = edge === "end" ? Math.max(0, projection.total - BAND) : 0;
          end = Math.min(projection.total, start + BAND);
          await updateGaps();
        }
        const from = Math.max(0, correctedPosition - pageStart - before),
          to = correctedPosition - pageStart + after;
        const missing: LogicalLayoutRow[] = [];
        if (!mapBand?.support)
          for await (const row of projection.between(from, to, signal))
            if (!selected.has(row.ordinal)) missing.push(row);
        if (measuredFonts !== fontRevision || (fontSettlement && !fontSettlement.unchanged())) {
          if (trace) console.debug("[reader timing] prepare-fonts-changed");
          components.release();
          sandbox.dispose();
          continue;
        }
        if (trace)
          console.debug(
            "[reader timing] prepare",
            JSON.stringify({
              path: "hidden",
              totalMs: performance.now() - operationStarted,
              ...(mapBand ? { foregroundWaitMs } : {}),
              setupMs: firstPreparationStarted - operationStarted,
              windowSelectionMs: windowSelectionReady - operationStarted,
              selectionTiming,
              activeRetentionMs: activeRetentionReady - windowSelectionReady,
              reprepareMs: started - firstPreparationStarted,
              modelMs: modelReady - started,
              supportMs: supportReady - started,
              recordsMs: modelReady - supportReady,
              local: liveTiming,
              modelGzip,
              domMs: domReady - modelReady,
              gapCoordinates: { reads: coordinateReads, reused: coordinateReuses },
              measurement: {
                unknownUnits: projection.measurement()?.unknown.extent ?? source!.layout!.root.count,
                totalExact: projection.totalExact(measurementConfiguration(profile, measuredFonts)),
              },
              assetsMs: assetsReady - domReady,
              layoutMs: performance.now() - assetsReady,
              layout: {
                structuresMs: structuresReady - assetsReady,
                scopeWaitMs: scopesFinished - structuresReady,
                componentsMs: componentsReady - scopesFinished,
                componentAssetsMs: componentAssetsReady - componentsReady,
                geometryMs: performance.now() - componentAssetsReady,
              },
              complete: missing.length === 0,
              window: {
                from,
                to,
                first: corrected[0] && { top: corrected[0].top, height: corrected[0].height },
                last: corrected.at(-1) && { top: corrected.at(-1)!.top, height: corrected.at(-1)!.height },
                rows: corrected.length,
                missing: missing.length,
              },
              preparation: {
                kind: mapBand ? "map" : "reading",
                forced: !!forced,
                viewportOnly,
                position,
                correctedPosition,
                geometry: { input: inputGeometry, output: projection.snapshot().digest },
                rows: rows.length,
                selected: selected.size,
                retainedParagraphs: retainedUnits.size - retainedComponents.size,
                retainedDiagrams: retainedComponents.size,
                firstOrdinal: rows[0]?.ordinal,
                lastOrdinal: rows.at(-1)?.ordinal,
                missingOrdinals: missing.slice(0, 8).map((row) => row.ordinal),
                changes: {
                  count: changes.length,
                  largest: changes
                    .map(({ ordinal, height }) => {
                      const row = selected.get(ordinal)!,
                        node = nativeRows.get(row.key);
                      return {
                        ordinal,
                        key: row.key,
                        from: row.from,
                        to: row.to,
                        before: row.height,
                        after: height,
                        tag: node?.tagName,
                        id: node?.id,
                        class: node?.className,
                      };
                    })
                    .sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before))
                    .slice(0, 12),
                },
                refinement: {
                  count: corrected.filter(
                    (row) => row.height > 0 && (row.top + row.height <= from || row.top >= to),
                  ).length,
                  outside: corrected
                    .filter((row) => row.height > 0 && (row.top + row.height <= from || row.top >= to))
                    .slice(0, 8)
                    .map(({ ordinal, top, height }) => ({ ordinal, top, height })),
                },
              },
            }),
          );
        if (missing.length && !unit) {
          // Fill the corrected reading window before publishing it. An explicit
          // target owns only that window: doubling its candidates can pull an
          // offscreen Context or source block into a jump's critical path.
          // Ordinary scrolling keeps its geometrically growing frontier.
          const next = new Map(corrected.map((row) => [row.ordinal, row])),
            first = corrected.reduce((a, b) => (a.ordinal < b.ordinal ? a : b)),
            last = corrected.reduce((a, b) => (a.ordinal > b.ordinal ? a : b)),
            budget = Math.max(1, rows.length);
          for (const row of missing) next.set(row.ordinal, row);
          for (const row of selected.values())
            if (row.height > 0 && row.top < to && row.top + row.height > from) next.set(row.ordinal, row);
          for (const direction of placement ? [] : [-1, 1]) {
            if (
              !missing.some((row) =>
                direction < 0 ? row.ordinal < first.ordinal : row.ordinal > last.ordinal,
              )
            )
              continue;
            let count = 0;
            for await (const row of projection.between(
              direction < 0 ? 0 : last.top + last.height,
              direction < 0 ? first.top : projection.total,
              signal,
              direction < 0,
            )) {
              next.set(row.ordinal, row);
              if (++count >= budget) break;
            }
          }
          rows = [...next.values()].sort((a, b) => a.ordinal - b.ordinal);
          components.release();
          sandbox.dispose();
          continue;
        }
        // Retention uses measured positions, including support rows outside
        // the requested viewport. Read each consecutive geometry run once;
        // no per-unit address lookup or full-document position table is built.
        await refreshSelectedGeometry();
        const retainedForCommit = independent
          ? committedUnits.filter(
              (row) =>
                retirementRows.some((kept) => kept.key === row.key) ||
                pinned.some((kept) => kept.from < row.to && kept.to > row.from),
            )
          : automaticRetention;
        if (independent)
          for (const previous of retainedForCommit)
            if (!selected.has(previous.ordinal))
              selected.set(previous.ordinal, await projection.location(previous.from, signal));
        const patch =
          independent && compiled
            ? await windowHost.prepare({
                root,
                positions: compiled.positions,
                bindings: boundNodes,
                atomic: selectedKeys,
                containers: compiled.containers,
                markers: listMarkers,
                retain: [...rows, ...retainedForCommit, ...pinned],
                gaps: committedGaps,
                preparedGaps: gaps,
                signal,
                async gap(from, to) {
                  const size = await clippedLogicalGap(
                    projection,
                    { from, to },
                    { from: start, to: end },
                    coordinate,
                    signal,
                  );
                  return createFlowGap(from, to, size.height, size.extent, size);
                },
              })
            : undefined;
        const coveredOrdinals = new Set([...rows, ...retainedForCommit].map((row) => row.ordinal));
        for (const [ordinal, previous] of explicitRetention) {
          const next = selected.get(ordinal);
          if (next?.key === previous.key && next.from === previous.from && next.to === previous.to)
            coveredOrdinals.add(ordinal);
        }
        return {
          live: false,
          physicalDemand: !!sourceDemand,
          listMarkers,
          root,
          cameraBoxes: new Map(
            [...selected.values()].flatMap((row) => {
              const node = nativeRows.get(row.key);
              return row.structure === "diagram" &&
                node &&
                !retainedBoxes.has(row.key) &&
                requestedComponent(row) &&
                virtualBoxIsMeasurable(node)
                ? [[row.key, measureVirtualBox(node)] as const]
                : [];
            }),
          ),
          gaps: patch?.gaps ?? gaps,
          patch,
          compiledPositions: compiled?.positions,
          compiledContainers: compiled?.containers,
          bindings: boundNodes,
          paths,
          revision,
          profile,
          fontRevision: measuredFonts,
          fontSettlement,
          projection,
          observations: measurement.observations,
          sandbox,
          components,
          rows: corrected,
          selected,
          coveredUnits: [...selected.values()]
            .filter(
              (row) =>
                coveredOrdinals.has(row.ordinal) &&
                (retainedForCommit.some((kept) => kept.key === row.key) ||
                  ranges.some((range) => range.from <= row.from && range.to >= row.to)),
            )
            .sort((a, b) => a.ordinal - b.ordinal),
          sourceNodes,
          nativeEmptyText,
          retainedUnits,
          retentionState,
          traceBindings: trace ? boundNodes : undefined,
          anchor,
          start,
          end,
          dimensions,
          position: correctedPosition,
          progressive: unit ? { before, after } : undefined,
          edge,
          positionReady,
          // The target/visible band commits first, but is not the ordinary
          // scrolling frontier. A tall last unit can satisfy viewportReady
          // without preparing any neighbouring prose beyond that first band.
          refillWindow: !unit && !mapBand && (visibleFirst || !!forced),
          // Cold estimates can fit far more paragraphs than the real viewport.
          // Publish this first view, then retire records that the measured band
          // no longer needs. Support controls and pinned owners remain separate.
          refine:
            !mapBand &&
            corrected.some((row) => row.height > 0 && (row.top + row.height <= from || row.top >= to)),
          selectedText,
          focused,
          readingSession,
          viewport,
          inputPosition,
        };
      } catch (error) {
        components?.release();
        sandbox?.dispose();
        // A real dependency change retries through prepare() above. Rejoin
        // the same install lane first; a discarded private tree cannot leave
        // its asynchronous slot behind or run that retry beside a commit.
        if (nativeTask && readingPreparations.has(nativeTask)) await resumeNative!();
        throw error;
      } finally {
        scopeTask.abort();
        await Promise.allSettled(scopeJobs);
      }
    }
  }
  function rememberCameraFlowBoxes(measured: ReadonlyMap<string, VirtualBox>) {
    const retained = new Set<string>();
    for (const row of committedUnits) {
      if (row.structure !== "diagram") continue;
      const node = article!.querySelector<HTMLElement>(`[data-logical-node="${row.key}"]`),
        figure = node?.matches("[data-diagram]") ? node : node?.querySelector<HTMLElement>("[data-diagram]"),
        owner = figure?.dataset.logicalNode;
      if (!node || !figure || !owner) continue;
      retained.add(owner);
      const previous = cameraFlowBoxes.get(owner),
        prepared = measured.get(row.key);
      // A retained native node may already show a newer camera while its
      // geometry correction is queued. Keep the old box until that delta is
      // committed; reading it again here would silently absorb the change.
      if (previous?.node === node && !prepared) continue;
      if (!prepared && !virtualBoxIsMeasurable(node)) continue;
      cameraFlowBoxes.set(owner, {
        key: row.key,
        node,
        figure,
        box: prepared ?? measureVirtualBox(node),
        profile: loadedProfile,
        fonts: loadedFontRevision,
      });
    }
    for (const owner of cameraFlowBoxes.keys())
      if (!retained.has(owner)) {
        cameraFlowBoxes.delete(owner);
        changedCameraFlows.delete(owner);
      }
  }
  function commitView(
    view: Awaited<ReturnType<typeof prepare>>,
    signal: AbortSignal,
    forced?: LogicalDocumentInterval,
    initial = false,
    preserveReading = true,
    deferEvents = false,
    // Disclosure transactions commit their own pixel reuse after state
    // publication. Visibility/history participants pass null to retain that
    // ownership too; only ordinary same-state measurement is automatic.
    mapTransition?: PreparedLogicalMapTransition | null,
    committedReference = stateReference,
  ) {
    let geometryTransition: PreparedLogicalMapTransition | undefined;
    const commitStarted = trace ? performance.now() : 0;
    const stale = (message: string): never => {
      if (pending?.signal === signal) pending.abort();
      throw new DOMException(message, "AbortError");
    };
    try {
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      if (view.viewport && view.viewport.task === pending && viewportLeftPreparation(view.viewport)) {
        view.viewport.task.abort();
        view.viewport.task.signal.throwIfAborted();
      }
      if (view.revision !== geometry.revision) stale("阅读状态已经改变");
      if (view.readingSession && view.readingSession !== presentationReading) stale("阅读排版操作已经改变");
      if (view.profile !== presentation()) {
        loadedFrom = loadedTo = -1;
        requestAnimationFrame(queue);
        stale("阅读排版配置已经改变");
      }
      const focus = document.activeElement,
        focused =
          navigationFocus && navigationFocus.task === pending && navigationFocus.accepted === focus
            ? navigationFocus.accepted
            : view.focused;
      if (
        view.retainedUnits.size &&
        (view.retentionState !== stateReference ||
          loadedStateReference !== stateReference ||
          loadedPresentationRevision !== presentationRevision)
      )
        stale("保留正文的阅读状态已经改变");
      for (const { node, parent, box } of view.retainedUnits.values()) {
        const actual = measureVirtualBox(node);
        if (
          !article!.contains(node) ||
          node.parentElement !== parent ||
          actual.height !== box.height ||
          actual.before !== box.before ||
          actual.after !== box.after
        )
          stale("保留正文的原生布局已经改变");
      }
      if (focus instanceof HTMLElement && article!.contains(focus) && focus !== focused)
        stale("阅读焦点已经改变");
      const keepFocus = focus === focused;
      if (view.selectedText) {
        const current = getSelection(),
          selected = current && captureLogicalSelection(current);
        // Decorative overlays can replace native endpoints outside the article
        // during a page-wide selection. The logical range, rather than those
        // transient DOM objects, decides whether preparation is still current.
        if (JSON.stringify(selected) !== JSON.stringify(view.selectedText)) stale("阅读选区已经改变");
      }
      const localPatch = view.live && view.patch && "affectedGaps" in view.patch ? view.patch : undefined,
        localControls =
          !!localPatch ||
          (!!view.patch &&
            !!view.progressive &&
            !initial &&
            !forced &&
            committedReference === stateReference &&
            view.retentionState === stateReference &&
            loadedStateReference === stateReference &&
            loadedProfile === view.profile &&
            loadedFontRevision === view.fontRevision &&
            view.fontRevision === fontRevision &&
            loadedPresentationRevision === view.presentationRevision &&
            view.presentationRevision === presentationRevision),
        localViewports = localPatch && captureLocalNativeListViewports(localPatch.parents),
        logicalBeforeCommit = current(),
        physicalBeforeCommit = scrollY,
        inputPosition =
          view.viewport?.position ??
          (!forced && !initial && preserveReading ? view.inputPosition : undefined),
        viewportDelta = inputPosition === undefined ? 0 : logicalBeforeCommit - inputPosition,
        reading =
          view.readingSession?.anchor ??
          retainedReadingAnchor() ??
          captureReadingAnchor(
            content,
            (view.dimensions.content.left + view.dimensions.content.right) / 2,
            view.dimensions.top + 24,
          ),
        viewports = localPatch
          ? undefined
          : (view.readingSession?.viewports ?? captureNativeListViewports(article!)),
        fresh: HTMLElement[] = [],
        anchor = view.anchor,
        selected = new Set([...view.selected.values()].map((row) => row.key));
      view.components.validate();
      if (mapTransition === undefined) geometryTransition = prepareMapGeometryTransition(view, signal);
      const preparedAt = trace ? performance.now() : 0;
      committing = true;
      // The article is the retained host of the prepared logical root. Keep
      // its identity too, so later scalar component transactions inspect the
      // same ancestor as native window preparation and pixel capture.
      article!.dataset.logicalNode = view.root.dataset.logicalNode;
      geometry.commit(view.projection);
      if (view.patch) {
        view.patch.commit();
        fresh.push(...view.patch.fresh);
      } else {
        reconcile(article!, view.root, selected, fresh, new Set(view.retainedUnits.keys()));
        if (view.compiledPositions && view.compiledContainers)
          windowHost.adopt(
            view.compiledPositions,
            view.bindings,
            selected,
            view.compiledContainers,
            view.gaps,
            view.listMarkers,
          );
        else windowHost.reset();
      }
      view.components.commit(article!);
      committedUnits = view.coveredUnits;
      const mountedKeys = new Set(committedUnits.map((row) => row.key));
      for (const [key, measurement] of installedReadingMeasurements)
        if (!view.live || !mountedKeys.has(key) || windowHost.node(key) !== measurement.node)
          releaseInstalledReadingMeasurement(key);
      committedRows = [];
      const coveredOrdinals = new Set(committedUnits.map((row) => row.ordinal));
      for (const ordinal of [...view.selected.keys()].sort((a, b) => a - b)) {
        if (view.patch && !coveredOrdinals.has(ordinal)) {
          const row = view.selected.get(ordinal)!,
            bound = view.patch.bindings.get(row.key) ?? view.bindings.get(row.key);
          // A successor in the private tree supplies margin context. The
          // retained host may omit it and own only a gap at this position;
          // that estimate is not an installed native advance to protect.
          // Actual retained controls/shells still keep the strict comparison.
          if (
            !(bound && article!.contains(bound)) &&
            !article!.querySelector(`[data-logical-node="${row.key}"]`)
          )
            continue;
        }
        const last = committedRows.at(-1);
        if (last?.to === ordinal) last.to++;
        else committedRows.push({ from: ordinal, to: ordinal + 1 });
      }
      committedGaps = view.gaps.map((gap) => {
        if (gap.node) gap.node = transferredGapNodes.get(gap.node) ?? gap.node;
        return gap;
      });
      const attachedAt = trace ? performance.now() : 0;
      fitNativeFlowGaps(localPatch?.affectedGaps ?? committedGaps, 1, measurementConfiguration());
      if (localViewports) restoreLocalNativeListViewports(localViewports);
      else restoreNativeListViewports(article!, viewports!);
      const fittedAt = trace ? performance.now() : 0;
      const inlinePoint = view.readingSession?.anchor.point;
      if (inlinePoint) {
        const owner = find(article!, inlinePoint.owner);
        if (owner) revealReadingInlineTarget(owner, inlinePoint, true);
      }
      if (keepFocus && focused?.isConnected && document.activeElement !== focused)
        focused.focus({ preventScroll: true });
      if (view.selectedText) {
        const saved = view.selectedText,
          selection = getSelection();
        if (!saved.start || !saved.end)
          selection?.setBaseAndExtent(
            article!,
            saved.backward ? article!.childNodes.length : 0,
            article!,
            saved.backward ? 0 : article!.childNodes.length,
          );
        else {
          const first = resolveReadingPoint(saved.start),
            last = resolveReadingPoint(saved.end);
          if (first && last) {
            const [anchor, focus] = saved.backward ? [last, first] : [first, last];
            selection?.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
          }
        }
      }
      // A same-state component patch owns only its new native subtree. Its
      // retained neighbours already have stamped folds and matching controls;
      // state/navigation/restoration transactions still synchronize all folds.
      const foldScopes = localControls ? fresh : [article!],
        installedFolds = new Set([...foldScopes.flatMap(foldNodes), ...(localControls ? changedFolds : [])]);
      stampFolds(installedFolds);
      for (const body of installedFolds) {
        if (body.hasAttribute("data-section-body")) syncSectionFoldControls(body);
        const controlsRoot = localControls
          ? (body.closest(".section-head") ?? body.closest(".context-host"))
          : article;
        for (const control of controlsRoot?.querySelectorAll<HTMLElement>(
          `[aria-controls="${CSS.escape(body.id)}"][data-section-toggle],[aria-controls="${CSS.escape(body.id)}"][data-context-collapse]`,
        ) ?? [])
          control.setAttribute(
            "aria-expanded",
            String(!body.hidden && !(body instanceof HTMLDetailsElement && !body.open)),
          );
      }
      if (localControls)
        for (const scope of fresh)
          for (const control of [
            ...(scope.matches("[data-section-toggle],[data-context-collapse]") ? [scope] : []),
            ...scope.querySelectorAll<HTMLElement>("[data-section-toggle],[data-context-collapse]"),
          ]) {
            const body = document.getElementById(control.getAttribute("aria-controls") ?? "");
            if (body)
              control.setAttribute(
                "aria-expanded",
                String(!body.hidden && !(body instanceof HTMLDetailsElement && !body.open)),
              );
          }
      if (initial && !forced) {
        const first = view.rows[0],
          node = first && article!.querySelector<HTMLElement>(`[data-logical-node="${first.key}"]`);
        if (node) pageStart = scrollY + node.getBoundingClientRect().top - first.top;
      }
      const controlsAt = trace ? performance.now() : 0;
      // A visible gap names missing source content, not a scroll destination.
      // Keep its actual screen while that content joins the retained host.
      if (anchor && !view.physicalDemand) {
        const node = article!.querySelector<HTMLElement>(`[data-logical-node="${anchor.key}"]`);
        if (node) origin = pageStart + anchor.top - (scrollY + node.getBoundingClientRect().top);
      }
      if (!geometry.total) origin = 0;
      bandStart = view.start;
      bandEnd = view.end;
      loadedFrom = committedUnits.length ? Math.min(...committedUnits.map((row) => row.top)) : 0;
      loadedTo = committedUnits.length ? Math.max(...committedUnits.map((row) => row.top + row.height)) : 0;
      refineWindow = view.refine || view.refillWindow;
      loadedProfile = view.profile;
      loadedFontRevision = view.fontRevision;
      // Retained units keep their actual scoped font proof. Newly installed
      // units remain unmeasured until their own font/geometry settlement;
      // an unrelated map font must not retire all readable prose meanwhile.
      readerFontSettlement = view.fontSettlement;
      // A disclosure/navigation draft is already rendered into this native
      // tree. Its durable head is published immediately after this commit;
      // keep coverage attached to that same head, not the departure state.
      loadedStateReference = committedReference;
      loadedPresentationRevision = view.presentationRevision;
      rememberCameraFlowBoxes(view.cameraBoxes);
      const releasePreviousPaths = releaseReadingPaths;
      releaseReadingPaths = source!.retainReadPaths(
        view.paths,
        [...view.selected.values()].map((row) => row.key),
      );
      releasePreviousPaths?.();
      const retainedAt = trace ? performance.now() : 0;
      // A pointer over omitted content can hit the retained article/section
      // container. Its physical fraction is not an authored reading identity
      // and must not cancel a band rebase. Real text keeps its logical point.
      const restored = preserveReading && !forced && !initial && reading.point ? reading.resolveY() : null;
      // A source-gap demand keeps the reader's position in this native band.
      // Reconciliation and gap fitting can change scrollY before placement.
      let next =
        restored === null
          ? view.physicalDemand
            ? physicalBeforeCommit
            : view.position + viewportDelta - origin
          : scrollY + restored - reading.screenY;
      if (view.edge === "end") {
        // The final native wrapper can have exterior space beyond the last
        // layout row. Bind the logical end to the real end of this bounded
        // physical band instead of exposing that space as a second jump.
        next = Math.max(0, (document.scrollingElement?.scrollHeight ?? innerHeight) - innerHeight);
        origin = maximum() - next;
      } else if (view.edge === "start") {
        origin = 0;
        next = 0;
      }
      const beforeScrollY = scrollY;
      scrollTo({ top: initial && !forced ? 0 : Math.max(0, next), behavior: "instant" });
      const logicalAfterCommit = current(),
        coordinateShift = logicalAfterCommit - logicalBeforeCommit;
      // Translate the old sample rather than replacing it: physical input
      // already received during preparation may still await its scroll event.
      scrollSample.position += coordinateShift;
      if (readingFrontier) readingFrontier.edge += coordinateShift;
      // Native coordinate repair can change scrollY without changing the
      // reader's direction. Recognize only this exact committed destination.
      committedScrollPosition = logicalAfterCommit;
      if (view.progressive) {
        const at = current() - pageStart;
        refineWindow ||= !mountedCovers(at - view.progressive.before, at + view.progressive.after);
      }
      if (trace)
        console.debug(
          "[reader timing] commit",
          JSON.stringify({
            at: performance.now(),
            commitMs: performance.now() - commitStarted,
            phases: {
              prepareMs: preparedAt - commitStarted,
              attachMs: attachedAt - preparedAt,
              fitMs: fittedAt - attachedAt,
              controlsMs: controlsAt - fittedAt,
              retainMs: retainedAt - controlsAt,
              positionMs: performance.now() - retainedAt,
            },
            live: view.live,
            initial,
            forced: !!forced,
            preserveReading,
            edge: view.edge,
            owner: reading.point?.owner,
            screenY: reading.screenY,
            restored,
            position: view.position,
            inputPosition,
            viewportDelta,
            beforeScrollY,
            origin,
            requestedY: next,
            scrollY,
            scrollHeight: document.scrollingElement?.scrollHeight,
            articleHeight: article!.getBoundingClientRect().height,
            viewportHeight: innerHeight,
            unit: view.progressive,
            counts: { selected: view.selected.size, covered: committedUnits.length },
            coverage: readingCoverage(current()),
            inputCoverage: view.viewport?.coverage,
          }),
        );
      if (view.readingSession && view.readingSession === presentationReading)
        presentationReading.pending = false;
      if (presentationReading && !presentationReading.pending) presentationReading.position = current();
      const geometryPublishStarted = trace ? performance.now() : 0;
      geometryTransition?.commit();
      const geometryPublishMs = trace ? performance.now() - geometryPublishStarted : 0;
      const foldsToPublish = [...changedFolds];
      const publish = () => {
        const publishStarted = trace ? performance.now() : 0;
        for (const root of fresh) event("airi:content-materialized", root);
        for (const body of foldsToPublish) {
          for (const button of article!.querySelectorAll<HTMLElement>(
            `[aria-controls="${CSS.escape(body.id)}"][data-section-toggle],[aria-controls="${CSS.escape(body.id)}"][data-context-collapse]`,
          ))
            button.setAttribute("aria-expanded", String(!body.hidden));
          dispatchEvent(new CustomEvent("airi:section-visibility", { detail: { body } }));
        }
        dispatchEvent(new Event("airi:document-scroll-range"));
        notifyReaderLayout("logical-window");
        if (trace)
          console.debug(
            "[reader timing] commit-notifications",
            JSON.stringify({
              at: performance.now(),
              geometryMs: geometryPublishMs,
              handlersMs: performance.now() - publishStarted,
              fresh: fresh.length,
            }),
          );
        queueMicrotask(() => prefetchReadingWindow([...view.selected.values()]));
        if (refineWindow || view.progressive) requestAnimationFrame(() => setTimeout(queue, 0));
      };
      if (deferEvents) return publish;
      publish();
    } finally {
      geometryTransition?.release();
      committing = false;
      changedFolds.clear();
      view.components.release();
      view.sandbox.dispose();
    }
  }
  function observeInstalledReading(row: LogicalLayoutRow) {
    const node = windowHost.node(row.key);
    if (!(node instanceof HTMLElement) || !article!.contains(node)) return;
    const previous = installedReadingMeasurements.get(row.key);
    if (previous?.node === node) return;
    releaseInstalledReadingMeasurement(row.key);
    const controller = new AbortController(),
      signal = AbortSignal.any([controller.signal, lifetime.signal]),
      border = node.getBoundingClientRect(),
      measurement: InstalledReadingMeasurement = {
        row,
        node,
        dirty: true,
        revision: 0,
        controller,
        settled: false,
        // This is a native notification baseline, never the row's estimate
        // or an exact source advance. Initial observe delivery repeats it.
        border: { width: border.width, height: border.height },
      };
    installedReadingMeasurements.set(row.key, measurement);
    installedReadingResize.observe(node);
    // Native size is useful now, with the actual fallback fonts and image
    // boxes. Resource readiness only upgrades this owner's later measurement;
    // it never holds the foreground or geometry task while waiting.
    void (pending?.settled ?? Promise.resolve())
      .then(async () => {
        await yieldReaderTask();
        signal.throwIfAborted();
        const [fonts] = await Promise.all([
          waitForLayoutFonts(node, undefined, signal, { include: [] }),
          decodeReadingImages(node, signal, true),
        ]);
        signal.throwIfAborted();
        if (installedReadingMeasurements.get(row.key) !== measurement) return;
        measurement.fonts = fonts;
        measurement.settled = true;
        measurement.dirty = true;
        measurement.revision++;
        queue();
      })
      .catch((error) => {
        if (!signal.aborted) console.error("正文局部资源准备失败", error);
      });
  }
  async function settleInstalledReading(
    installed: readonly LogicalLayoutRow[],
    signal: AbortSignal,
    previousFonts: ReturnType<typeof captureNativeFontSettlement> | undefined,
  ) {
    const started = trace ? performance.now() : 0,
      reference = stateReference,
      profile = presentation(),
      fonts = fontRevision,
      branch = presentationRevision,
      owners = new Set(installed.map((row) => row.key)),
      budget = createReaderTaskBudget(signal);
    signal.throwIfAborted();
    if (
      reference !== stateReference ||
      profile !== presentation() ||
      fonts !== fontRevision ||
      branch !== presentationRevision
    )
      return;
    const revision = geometry.revision,
      projection = geometry.fork(),
      units = committedUnits,
      targets = new Set<number>();
    for (let index = 0; index < units.length; index++)
      if (owners.has(units[index].key)) {
        targets.add(index);
        if (index) targets.add(index - 1);
      }
    const nodes = new Map<number, HTMLElement>();
    for (const index of targets) {
      for (const at of [index, index + 1]) {
        const row = units[at],
          node = row && windowHost.node(row.key);
        if (node instanceof HTMLElement && article!.contains(node) && virtualBoxIsMeasurable(node))
          nodes.set(at, node);
      }
    }
    const fontEnvironment = nativeFontEnvironment(),
      previousFontsReady = !!previousFonts?.unchanged(fontEnvironment),
      readiness = new Map(
        [...nodes].map(([index]) => {
          const measurement = installedReadingMeasurements.get(units[index].key);
          return [
            index,
            {
              measurement,
              revision: measurement?.revision,
              settled: measurement
                ? measurement.settled && !!measurement.fonts?.unchanged(fontEnvironment)
                : previousFontsReady,
            },
          ] as const;
        }),
      ),
      ready = (index: number) => readiness.get(index)?.settled === true;
    const samples = measureNativeFlow(
        article!,
        nodes.values(),
        () =>
          new Map(
            [...nodes].map(([index, node]) => {
              const box = measureVirtualBox(node),
                style = getComputedStyle(node),
                border = node.getBoundingClientRect(),
                measurement = installedReadingMeasurements.get(units[index].key);
              if (measurement?.node === node)
                measurement.border = { width: border.width, height: box.height };
              return [
                index,
                {
                  node,
                  top: border.top,
                  height: box.height + Math.max(0, box.after),
                  outside: ["absolute", "fixed"].includes(style.position) || style.display === "none",
                },
              ] as const;
            }),
          ),
      ),
      changes: { ordinal: number; height: number }[] = [],
      measured: number[] = [],
      uncertain: number[] = [],
      authorized = new Map<number, { key: string; before: number; after: number }>();
    for (const index of targets) {
      const pause = budget();
      if (pause) await pause;
      const row = units[index],
        sample = samples.get(index);
      if (!sample) continue;
      const next = units[index + 1],
        successor = samples.get(index + 1),
        contiguous =
          next &&
          successor &&
          !sample.outside &&
          !successor.outside &&
          (await projection.measureRows(row.ordinal + 1, next.ordinal, signal)) === 0,
        boundary = !contiguous
          ? committedGaps
              .filter((gap) => gap.from >= row.to && nativeGapStart(gap) !== undefined)
              .sort((left, right) => left.from - right.from)[0]
          : undefined,
        gapEnd =
          boundary && (await projection.measure(row.to, boundary.from, signal)) === 0
            ? nativeGapStart(boundary)
            : undefined,
        end =
          !contiguous &&
          gapEnd === undefined &&
          (await projection.measureRows(row.ordinal + 1, source!.layout!.root.count, signal)) === 0,
        exact =
          ready(index) &&
          (!contiguous || ready(index + 1)) &&
          !!(sample.outside || contiguous || gapEnd !== undefined || end),
        height = sample.outside
          ? 0
          : contiguous && successor && !successor.outside
            ? Math.max(sample.height, successor.top - sample.top)
            : gapEnd !== undefined
              ? Math.max(sample.height, gapEnd - sample.top)
              : end
                ? sample.height
                : Math.max(row.height, sample.height);
      (exact ? measured : uncertain).push(row.ordinal);
      if (Math.abs(height - row.height) >= 1 / 64) {
        changes.push({ ordinal: row.ordinal, height });
        authorized.set(row.ordinal, { key: row.key, before: row.height, after: height });
      }
    }
    const valid = () => {
      const currentEnvironment = nativeFontEnvironment();
      return (
        revision === geometry.revision &&
        reference === stateReference &&
        profile === presentation() &&
        fonts === fontRevision &&
        branch === presentationRevision &&
        currentEnvironment === fontEnvironment &&
        (!previousFontsReady || !!previousFonts?.unchanged(currentEnvironment)) &&
        [...samples].every(([index, sample]) => {
          const before = readiness.get(index),
            measurement = installedReadingMeasurements.get(units[index].key);
          return (
            windowHost.node(units[index].key) === sample.node &&
            measurement === before?.measurement &&
            measurement?.revision === before?.revision &&
            (!before?.settled || !measurement || !!measurement.fonts?.unchanged(currentEnvironment))
          );
        })
      );
    };
    if (!valid()) return;
    if (changes.length || measured.length || uncertain.length)
      await projection.correct(
        changes,
        signal,
        measured,
        measurementConfiguration(profile, fonts),
        uncertain,
      );
    if (!valid()) return;
    const certificationOnly = projection.snapshot().digest === geometry.snapshot().digest;
    let placed: boolean;
    if (certificationOnly) {
      // Scoped fonts/images can certify an unchanged native advance. Commit
      // that uncertainty proof with normal revision ownership; there are no
      // changed coordinates to place, anchor or project into the map.
      geometry.commit(projection);
      placed = true;
    } else
      placed = await commitRemoteGeometry(
        projection,
        signal,
        () => {
          if (!valid()) throw new DOMException("新正文的排版已经改变", "AbortError");
        },
        authorized,
      );
    const settledEnvironment = placed ? nativeFontEnvironment() : undefined;
    if (placed && previousFonts?.unchanged(settledEnvironment)) {
      let required = previousFonts.dependencies ? new Set(previousFonts.dependencies) : undefined,
        added = false;
      for (const [index, value] of readiness) {
        if (!owners.has(units[index].key) || !value.settled || !value.measurement) continue;
        const proof = value.measurement.fonts;
        if (!proof?.unchanged(settledEnvironment)) continue;
        added = true;
        if (!proof.dependencies) required = undefined;
        else for (const face of proof.dependencies) required?.add(face);
      }
      if (added) readerFontSettlement = captureNativeFontSettlement(required, settledEnvironment);
    }
    if (trace)
      console.debug(
        "[reader timing] installed-geometry",
        JSON.stringify({
          at: performance.now(),
          ms: performance.now() - started,
          units: installed.length,
          changes: changes.length,
          placed,
          certificationOnly,
        }),
      );
    return placed;
  }
  async function update(
    position: number,
    signal: AbortSignal,
    forced?: LogicalDocumentInterval,
    initial = false,
    placement?: Placement,
    preserveReading = true,
    viewportOnly = false,
    edge?: "start" | "end",
    progressive = false,
  ) {
    const view = await prepare(
      position,
      signal,
      forced,
      geometry.fork(),
      undefined,
      undefined,
      [],
      undefined,
      initial || viewportOnly,
      [],
      edge,
      undefined,
      visibility,
      progressive,
    );
    if (placement?.end) view.position = Math.max(0, pageStart + view.projection.total - innerHeight);
    else if (placement?.fraction !== undefined && view.anchor)
      view.position =
        pageStart + view.anchor.top + view.anchor.height * placement.fraction - (placement.offset ?? 0);
    commitView(view, signal, forced, initial, preserveReading);
    if (view.live) {
      for (const row of view.coveredUnits) if (view.bindings.has(row.key)) observeInstalledReading(row);
      queue();
    }
    if (viewportOnly) requestAnimationFrame(() => setTimeout(queue, 0));
  }
  async function run(
    position: number,
    forced?: LogicalDocumentInterval,
    initial = false,
    signal?: AbortSignal,
    placement?: Placement,
    preserveReading = true,
    viewportOnly = false,
    edge?: "start" | "end",
    progressive = false,
  ) {
    signal?.throwIfAborted();
    lifetime.signal.throwIfAborted();
    if (forced || initial || placement || edge || !preserveReading) {
      clearReadingPrefetch();
      clearReadingPreparations();
      mapPreparation?.abort();
    }
    // Same-state scrolling contributes a new native window. Its foreground
    // turn pauses the one map preparation at its next checkpoint instead of
    // throwing away completed source, DOM and component stages.
    pending?.abort();
    const task = new ReaderTask();
    pending = task;
    if (
      preserveReading &&
      !forced &&
      !initial &&
      !presentationReading?.pending &&
      Math.abs(position - current()) <= innerHeight
    )
      // Cancellation follows the candidate actually being prepared. The
      // visible-first transaction has not yet earned the wider scroll band.
      pendingViewport = {
        task,
        position,
        acceptedPosition: position,
        selecting: true,
        viewportOnly,
        coverage: trace ? readingCoverage(position) : undefined,
        ...(viewportOnly ? firstWindowMargins() : windowMargins()),
      };
    const abort = () => task.abort();
    lifetime.signal.addEventListener("abort", abort, { once: true });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await update(
        !forced && !initial && presentationReading?.pending ? presentationReading.position : position,
        task.signal,
        forced,
        initial,
        placement,
        preserveReading || !!presentationReading?.pending,
        viewportOnly,
        edge,
        progressive,
      );
      return true;
    } catch (error) {
      if (error === pendingReadingUnits) return false;
      if (task.signal.aborted && !lifetime.signal.aborted && !signal?.aborted) return false;
      throw error;
    } finally {
      lifetime.signal.removeEventListener("abort", abort);
      signal?.removeEventListener("abort", abort);
      if (pendingViewport?.task === task) pendingViewport = undefined;
      if (pending === task) {
        pending = undefined;
        if (task.signal.aborted) queue();
      }
      if (readingPreparations.delete(task)) queue();
      task.complete();
      notifyReadingLane();
    }
  }
  async function runEdge(end: boolean, signal = lifetime.signal) {
    const tail = end ? await geometry.at(geometry.total, signal) : null;
    await run(
      end ? maximum() : 0,
      tail ? { from: tail.from, to: tail.to } : undefined,
      false,
      signal,
      end ? { end: true } : undefined,
      false,
      true,
      end ? "end" : "start",
    );
  }
  const request = (
    position: number,
    behavior: ScrollBehavior = "instant",
    left?: number,
    navigation?: AbortSignal,
  ) => {
    navigation?.throwIfAborted();
    scrollRequest?.abort();
    const task = new AbortController();
    const signal = navigation ? AbortSignal.any([task.signal, navigation]) : task.signal;
    scrollRequest = task;
    const edge = position <= 0 ? "start" : position >= maximum() ? "end" : undefined,
      target = Math.max(0, Math.min(maximum(), position)),
      visible = visibleInterval(target);
    if (visible.from >= bandStart && visible.to <= bandEnd) {
      scrollRequest = undefined;
      let top = target - origin;
      if (edge === "end") {
        top = Math.max(0, (document.scrollingElement?.scrollHeight ?? innerHeight) - innerHeight);
        origin = target - top;
      } else if (edge === "start") {
        origin = 0;
        top = 0;
      }
      scrollTo({ top, behavior, ...(left === undefined ? {} : { left }) });
      if (!mountedCovers(visible.from, visible.to)) queue();
      return;
    }
    void (async () => {
      await stateWrites;
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      if (edge) await runEdge(edge === "end", signal);
      else await run(Math.min(maximum(), target), undefined, false, signal, undefined, false, true);
    })()
      .catch((error) => {
        if (error?.name !== "AbortError") console.error("[logical reader]", error);
      })
      .finally(() => {
        if (scrollRequest === task) scrollRequest = undefined;
      });
  };
  const canScheduleViewport = () =>
    !committing &&
    !navigationActive &&
    !workspaceRestoring &&
    !document.documentElement.classList.contains("is-booting") &&
    !stateChanging &&
    !lifetime.signal.aborted &&
    activeReadingSurface() === "document";
  const canPrefetchReading = () =>
    canScheduleViewport() && !presentationReading?.pending && pending?.purpose !== "map";
  const readingPrefetch = createLogicalReadingPrefetch(source, lifetime.signal, canPrefetchReading);
  let readingPrefetchPlan: AbortController | undefined,
    readingPrefetchIntent: readonly LogicalLayoutRow[] | undefined;
  function clearReadingPrefetch() {
    readingPrefetchPlan?.abort();
    readingPrefetchPlan = undefined;
    readingPrefetchIntent = undefined;
    readingFrontier = undefined;
    readingPrefetch.clear();
  }
  function prefetchReadingWindow(excluded: readonly LogicalLayoutRow[] = []) {
    if (!canPrefetchReading()) return;
    readingPrefetchIntent = excluded;
    // Scrolling changes placement, not the immutable unit closure. Finish the
    // bounded plan already in flight, then consume the latest direction; a
    // foreground install must not repeatedly cancel its next unit's reads.
    if (readingPrefetchPlan) return;
    const task = new AbortController(),
      signal = AbortSignal.any([task.signal, lifetime.signal]);
    readingPrefetchPlan = task;
    void (async () => {
      await yieldReaderTask();
      signal.throwIfAborted();
      if (!canPrefetchReading()) return;
      const excluded = readingPrefetchIntent ?? [];
      readingPrefetchIntent = undefined;
      const position = current(),
        visible = visibleInterval(position),
        margins = windowMargins(),
        projection = geometry.fork(),
        native = await nativeReadingDemand(projection, margins.before, margins.after, signal),
        dimensions = readerGeometry(),
        nativeFrontier =
          native &&
          nativeGapWindow(
            { ...native.visible, from: dimensions.top - margins.before, to: innerHeight + margins.after },
            native.top,
            native.extent,
          ),
        backward = scrollVelocity < 0,
        gaps = mountedGaps(
          Math.max(0, position - pageStart - margins.before),
          Math.min(projection.total, position - pageStart + margins.after),
        ),
        visibleGaps = mountedGaps(visible.from, visible.to),
        forward = gaps.filter((gap) => gap.to > visible.to),
        reverse = gaps.filter((gap) => gap.from < visible.from).reverse(),
        // Immutable reads can follow the latest visible gap while an older
        // native installation is finishing. Stopping them whenever the reader
        // falls behind serializes every subsequent screen behind that one.
        requests = [
          ...(native
            ? [
                { ...native, reverse: false, source: native.visible.gap },
                ...(nativeFrontier
                  ? [{ ...nativeFrontier, reverse: backward, source: native.visible.gap }]
                  : []),
              ]
            : []),
          ...visibleGaps.map((gap) => ({ ...gap, reverse: false })),
          ...(backward
            ? [
                ...reverse.map((gap) => ({ ...gap, reverse: true })),
                ...forward.map((gap) => ({ ...gap, reverse: false })),
              ]
            : [
                ...forward.map((gap) => ({ ...gap, reverse: false })),
                ...reverse.map((gap) => ({ ...gap, reverse: true })),
              ]),
        ],
        selected = new Set([...committedUnits, ...excluded].map((row) => row.key)),
        rows: LogicalLayoutRow[] = [],
        budget = createReaderTaskBudget(signal);
      for (const request of requests) {
        for await (const row of projection.between(request.from, request.to, signal, request.reverse)) {
          const pause = budget();
          if (pause) await pause;
          if (
            "source" in request &&
            request.source &&
            (row.to <= request.source.from || row.from >= request.source.to)
          )
            continue;
          if (row.ignored || row.height <= 0 || selected.has(row.key)) continue;
          selected.add(row.key);
          rows.push(row);
          // The old eight-entry radius counted complete transport shards.
          // Native rows can be single text fields: follow the bounded pixel
          // window, with the same finite row frontier as foreground reading.
          if (rows.length === 96) break;
        }
        if (rows.length === 96) break;
      }
      signal.throwIfAborted();
      if (readingPrefetchPlan === task && canPrefetchReading()) readingPrefetch.focus(rows);
    })()
      .catch(() => {
        // Planning is speculative too. Actual reading keeps its own resource
        // validation and failure path; an abandoned plan has no visible state.
      })
      .finally(() => {
        if (readingPrefetchPlan !== task) return;
        readingPrefetchPlan = undefined;
        if (readingPrefetchIntent) prefetchReadingWindow(readingPrefetchIntent);
      });
  }
  lifetime.signal.addEventListener("abort", clearReadingPrefetch, { once: true });
  const queue = () => {
    // Scroll is edge-triggered. Keep its demand while another owner holds the
    // native lane; normal map completion need not emit another scroll event.
    viewportRequested = true;
    // Accept input's bounded prediction while another batch is finishing,
    // before its velocity sample can age out waiting for the native lane.
    if (canScheduleViewport()) windowMargins(true);
    if (
      pendingViewport &&
      pendingViewport.task === pending &&
      !navigationActive &&
      !stateChanging &&
      (viewportLeftPreparation(pendingViewport) ||
        (!pendingViewport.selecting &&
          !pendingViewport.unit &&
          !pendingViewport.viewportOnly &&
          !viewportReady()))
    )
      // A wide prefetch may still contain the new position while its visible
      // text is not mounted yet. Yield that candidate to the current screen,
      // rather than waiting for all of its offscreen rows before committing.
      pendingViewport.task.abort();
    if (frame || !canScheduleViewport()) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      prefetchReadingWindow();
      if (pending) {
        const task = pending;
        // Cold map work yields to the same reading frontier that prevents a
        // new map task from starting. A still-visible screen must not postpone
        // its scrolling neighbours until they become an uncovered viewport.
        if (task.purpose === "map" && !readingWindowReady()) task.abort();
        if (viewportWait !== task) {
          viewportWait = task;
          // Completion includes cleanup. An abort request alone does not make
          // the lane available, and repeated frames must not poll its owner.
          void task.settled.then(() => {
            if (viewportWait !== task) return;
            viewportWait = undefined;
            if (viewportRequested) queue();
          });
        }
        return;
      }
      if (!canScheduleViewport()) return;
      {
        const mounted = new Map(committedUnits.map((row) => [row.key, row]));
        for (const [key, measurement] of installedReadingMeasurements) {
          const row = mounted.get(key);
          if (!row || windowHost.node(key) !== measurement.node) releaseInstalledReadingMeasurement(key);
          else measurement.row = row;
        }
        const margins = windowMargins(),
          nativeDemand = visibleNativeGap(margins.before, margins.after),
          dimensions = nativeDemand && readerGeometry(),
          dirty = [...installedReadingMeasurements.values()].filter((measurement) => {
            if (!measurement.dirty) return false;
            if (!dimensions) return true;
            // A real missing reading frontier precedes offscreen geometry
            // certification. Keep the visible native content's own height
            // feedback first; other mounted owners retain their dirty work.
            const box = measurement.node.getBoundingClientRect();
            return (
              box.bottom > dimensions.top &&
              box.top < innerHeight &&
              box.right > dimensions.content.left &&
              box.left < dimensions.content.right
            );
          });
        if (dirty.length) {
          // Feed installed native advances back before selecting further
          // neighbours. Waiting for the complete prefetch frontier lets
          // estimated coordinates diverge throughout continuous scrolling.
          const task = new ReaderTask("geometry"),
            measurements = dirty
              .map((measurement) => {
                const box = measurement.node.getBoundingClientRect();
                return {
                  measurement,
                  distance: Math.max(0, -box.bottom, box.top - innerHeight),
                };
              })
              .sort((left, right) => left.distance - right.distance)
              .slice(0, 8)
              .map(({ measurement }) => measurement),
            rows = measurements.map((measurement) => measurement.row),
            signal = AbortSignal.any([task.signal, lifetime.signal]),
            previousFonts = readerFontSettlement;
          for (const measurement of measurements) measurement.dirty = false;
          pending = task;
          void settleInstalledReading(rows, signal, previousFonts)
            .then((placed) => {
              // A size/readiness notification can supersede this finite
              // sample while its geometry paths are being read. Keep those
              // owners for the next sample, without waiting on their assets.
              if (placed === undefined && !signal.aborted)
                for (const measurement of measurements)
                  if (installedReadingMeasurements.get(measurement.row.key) === measurement)
                    measurement.dirty = true;
            })
            .catch((error) => {
              if (!signal.aborted) console.error("正文局部排版更新失败", error);
            })
            .finally(() => {
              if (pending === task) pending = undefined;
              task.complete();
              notifyReadingLane();
              queue();
            });
          return;
        }
      }
      const visible = visibleInterval(),
        distance = (rows: readonly LogicalLayoutRow[]) =>
          Math.min(
            ...rows.map((row) => Math.max(0, visible.from - row.top - row.height, row.top - visible.to)),
          ),
        ready = [...readingPreparations].filter(
          ([task, preparation]) => !task.signal.aborted && preparation.ready,
        );
      // Readiness belongs to a native unit; priority belongs to the latest
      // viewport. An earlier accepted offscreen island cannot get ahead of
      // an already prepared current gap merely because it started first.
      ready.sort((left, right) => distance(left[1].rows) - distance(right[1].rows));
      for (const [task, preparation] of ready) {
        pending = task;
        preparation.resume!();
        return;
      }
      viewportRequested = false;
      if (readingWindowReady()) {
        notifyReadingLane();
        return;
      }
      // Continuous input keeps its accepted directional frontier. The native
      // gap chooses urgent visible content first; first-window mode belongs
      // only to entry and explicit navigation, not every uncovered scroll.
      void run(current(), undefined, false, undefined, undefined, true, false, undefined, true).catch(
        (error) => {
          if (error?.name !== "AbortError") console.error("[logical reader]", error);
        },
      );
    });
  };
  const prepareAddresses = async (
    addresses: LogicalReadingAddress[],
    signal: AbortSignal,
    initial = false,
    preserveViewport = false,
    options?: ReadingTargetOptions,
  ): Promise<PreparedReadingTargets | null> => {
    signal.throwIfAborted();
    lifetime.signal.throwIfAborted();
    addresses = [
      ...new Map(
        addresses.map((address) => {
          const captured: LogicalReadingAddress =
            address.kind === "owner"
              ? { kind: "owner", id: address.id }
              : { kind: "source-member", source: address.source, key: address.key };
          return [JSON.stringify(captured), captured] as const;
        }),
      ).values(),
    ];
    if (!addresses.length) return null;
    clearReadingPrefetch();
    const task = new ReaderTask(),
      abort = () => task.abort(),
      previousWrites = stateWrites,
      started = performance.now();
    let unlock!: () => void;
    const heldState = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    stateWrites = previousWrites.then(
      () => heldState,
      () => heldState,
    );
    signal.addEventListener("abort", abort, { once: true });
    lifetime.signal.addEventListener("abort", abort, { once: true });
    let entered = false,
      held = false,
      settled = false,
      committingTarget = false,
      phase = "waiting",
      phaseStarted = started,
      previous: string | null = null,
      view: Awaited<ReturnType<typeof prepare>> | undefined,
      draft: LogicalStateDraft | undefined,
      paths: LogicalDocumentPaths | undefined;
    const addressTiming = trace ? { locate: 0, read: 0, position: 0 } : undefined,
      openingTiming = trace ? { bounds: 0, paths: 0, ancestors: 0 } : undefined,
      changePhase = (next: string) => {
        phase = next;
        phaseStarted = performance.now();
      },
      observeAddress = trace
        ? (step: LogicalAddressPreparationPhase, durationMs?: number) => {
            if (durationMs === undefined) changePhase("address-" + step);
            else addressTiming![step] += durationMs;
          }
        : undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      view?.components.release();
      view?.sandbox.dispose();
      view = undefined;
      paths = undefined;
      if (navigationFocus?.task === task) navigationFocus = undefined;
      signal.removeEventListener("abort", abort);
      lifetime.signal.removeEventListener("abort", abort);
      task.signal.removeEventListener("abort", releaseReady);
      if (pending === task) pending = undefined;
      if (entered) {
        stateChanging--;
        checkpoint = snapshot();
      }
      unlock();
      task.complete();
      notifyReadingLane();
      queue();
    };
    const releaseReady = () => {
      if (held && !committingTarget) finish();
    };
    task.signal.addEventListener("abort", releaseReady, { once: true });
    try {
      await previousWrites;
      changePhase("address");
      const enteredAt = performance.now();
      task.signal.throwIfAborted();
      mapPreparation?.abort();
      pending?.abort();
      pending = task;
      checkpoint = snapshot();
      stateChanging++;
      entered = true;
      previous = stateReference;
      const revision = geometry.revision,
        gzipStarted = contentGzipTimings(),
        projection = geometry.fork();
      // One navigation owns its address, parent and control receipts through
      // native preparation. A shared LRU eviction cannot discard work already
      // completed for this target while another reader prepares the map.
      paths = source!.createReadPaths();
      const destinations: LogicalDocumentPosition[] = [],
        residentDestinations = new Set<number>();
      for (const address of addresses) {
        const live = address.kind === "owner" ? find(article!, address.id) : null,
          key = live && nativeKey(live),
          owner = live && mountedReadingOwner(live),
          unit = owner?.row,
          resident =
            key &&
            !live!.closest("[hidden],[data-logical-gap]") &&
            live!.getClientRects().length &&
            live!.getBoundingClientRect().height > 0
              ? (source!.committedReadingLocation(key, paths) ??
                // A complete native recipe can own this heading/text alias
                // internally. Its mounted flow unit supplies coordinates;
                // the actual alias DOM below still supplies the exact offset.
                // Component interiors keep their own reveal preparation.
                (owner && !unit?.component && !live!.closest("[data-diagram]")
                  ? source!.committedReadingLocation(unit?.key ?? owner.placement!.key, paths)
                  : null))
              : null,
          destination =
            resident ?? (await source!.readingLocation(address, task.signal, paths, observeAddress));
        if (!destination) return null;
        changePhase("address-visibility");
        if (visibility && !(await visibility.visible(destination.from, task.signal))) return null;
        if (resident) residentDestinations.add(destinations.length);
        destinations.push(destination);
      }
      const locators: TargetLocator[] = addresses.map((address, index) =>
          address.kind === "owner" ? address : { kind: "node", key: destinations[index].target.key },
        ),
        placement =
          options && !options.container && (options.reading || options.fraction === undefined)
            ? { target: locators[0], options }
            : undefined,
        addressesReady = performance.now(),
        addressGzip = contentGzipTimings(gzipStarted);
      changePhase("opening-bounds");
      const destination = destinations[0];
      const existing = locators.map((target) => findTarget(article!, target)),
        targetOwners = addresses.flatMap((address) => (address.kind === "owner" ? [address.id] : []));
      navigationFocus = {
        task,
        targets: new Set(existing.filter((target): target is HTMLElement => target !== null)),
      };
      // An unmounted address shares its prepared ancestor/control paths with
      // native preparation, while reading only the physical ranges it needs.
      if (existing.some((target) => !target)) {
        // Discover this destination's actual parent/control paths once. The
        // disclosure pass and native preparation share those verified records;
        // resident targets keep their existing fast path without this descent.
        // A section/context address can cover a whole book. Locate its first
        // reading unit, rather than treating that subtree as requested prose.
        const ranges: LogicalDocumentInterval[] = [];
        for (const { from, to } of destinations)
          ranges.push(await source!.readingBounds(from, Math.min(to, from + 1), task.signal));
        if (openingTiming) openingTiming.bounds += performance.now() - phaseStarted;
        changePhase("opening-paths");
        await source!.prepareReadingPaths(ranges, task.signal, paths, true);
        if (openingTiming) openingTiming.paths += performance.now() - phaseStarted;
      }
      const pathsReady = performance.now();
      async function* opening(): AsyncGenerator<LogicalStateMutation> {
        changePhase("opening-ancestors");
        const budget = createReaderTaskBudget(task.signal),
          visited = new Set<string>(),
          normalized = new Set<string>(),
          interiors = new Set<string>(),
          disclosures = new Map<string, { node: LogicalDocumentPosition["target"]; authored: boolean }>();
        const remember = async (node: LogicalDocumentPosition["target"]) => {
          if (visited.has(node.key)) return false;
          visited.add(node.key);
          const pause = budget();
          if (pause) await pause;
          const attributes = await source!.attributes(node, task.signal);
          if (
            node.tag === "details" ||
            attributes.some((row) => ["data-section-body", "data-context-body"].includes(row.name))
          )
            disclosures.set(node.key, {
              node,
              authored:
                !attributes.some((row) => row.name === "hidden") &&
                (node.tag !== "details" || attributes.some((row) => row.name === "open")),
            });
          return true;
        };
        // All destinations share one immutable ancestry. Once a path meets
        // one already visited, its remaining disclosure states are known.
        // Ordinary list/HTML ancestors never acquire a fold-state lookup.
        for (let index = 0; index < destinations.length; index++) {
          const { target, from } = destinations[index],
            live = findTarget(article!, locators[index]);
          // A real, visible owner in the committed article needs no disclosure
          // opened. This also covers aliases inside a complete native unit;
          // an omitted owner or one inside a closed body has no live box.
          if (
            live &&
            (residentDestinations.has(index) || live.getAttribute("data-logical-node") === target.key) &&
            !live.closest("[hidden],[data-logical-gap]") &&
            live.getClientRects().length &&
            live.getBoundingClientRect().height > 0
          )
            continue;
          // A complete native layout unit with positive committed advance is
          // outside every closed logical disclosure mask. It needs no opening
          // transaction; a deep, already-visible list path must not be walked
          // again just to discover that it contains no closed disclosures.
          const row = target.layoutRoot ? await projection.location(from, task.signal) : null;
          if (trace)
            console.debug(
              "[reader timing] targets-opening",
              JSON.stringify({
                initial,
                tag: target.tag,
                type: target.type,
                layoutRoot: target.layoutRoot,
                row: row && { matched: row.key === target.key, height: row.height },
              }),
            );
          if (row?.key === target.key && row.height > 0) continue;
          const preparedAncestors = await source!.preparedReadingAncestry(target, paths!, task.signal);
          if (preparedAncestors) {
            const controls = preparedAncestors.flatMap((entry, at) => {
              const attributes = entry.attributes;
              if (entry.tag === "details") {
                // A details/summary destination does not request its body.
                if (!at || preparedAncestors[at - 1].tag === "summary") return [];
              } else if (
                !attributes.some(({ name }) => ["data-section-body", "data-context-body"].includes(name))
              )
                return [];
              return [
                {
                  key: entry.key,
                  authored:
                    !attributes.some(({ name }) => name === "hidden") &&
                    (entry.tag !== "details" || attributes.some(({ name }) => name === "open")),
                },
              ];
            });
            const values = await state.read(
              controls.map(({ key }) => key),
              task.signal,
              previous,
            );
            if (
              controls.every(({ key, authored }) => {
                const saved = values.get(key) as Fold | undefined;
                return saved ? !saved.hidden && saved.open !== false : authored;
              })
            ) {
              // Compiled ancestor attributes suffice to prove this path open.
              // Only a real disclosure change needs authoritative source nodes
              // and their component-input invalidation below.
              for (const { key, authored } of controls)
                if (authored && values.has(key) && !normalized.has(key)) {
                  normalized.add(key);
                  yield [key];
                }
              continue;
            }
          }
          if (!(await remember(target))) continue;
          let child = target;
          for await (const node of source!.ancestors(target, task.signal, paths)) {
            if (node.tag === "details" && child.tag !== "summary") interiors.add(node.key);
            if (!(await remember(node))) break;
            child = node;
          }
        }
        // Summary targets preserve a collapsed disclosure. Only another
        // destination inside that same details requests its interior.
        for (const [key, { node }] of disclosures)
          if (node.tag === "details" && !interiors.has(key)) disclosures.delete(key);
        if (openingTiming) openingTiming.ancestors += performance.now() - phaseStarted;
        changePhase("opening-state");
        const values = await state.read(disclosures.keys(), task.signal, previous);
        for (const { node, authored } of disclosures.values()) {
          const pause = budget();
          if (pause) await pause;
          const saved = values.get(node.key) as Fold | undefined,
            open = saved ? !saved.hidden && saved.open !== false : authored;
          if (open) {
            if (authored && saved && !normalized.has(node.key)) {
              normalized.add(node.key);
              yield [node.key];
            }
            continue;
          }
          const range = await foldRange(node.key, task.signal, paths);
          if (range) await projection.visibility(range.from, range.to, node.key, true, task.signal);
          yield authored
            ? [node.key]
            : [node.key, { hidden: false, ...(node.tag === "details" ? { open: true } : {}) } satisfies Fold];
          const input = await logicalComponentInputChange(source!, node, task.signal);
          if (input) yield [input, randomUUID()];
        }
      }
      changePhase("opening-state-prepare");
      draft = await state.prepare(opening(), task.signal, previous);
      changePhase("geometry");
      const row = await projection.location(destination.from, task.signal),
        changed = draft.changed || projection.snapshot().digest !== geometry.snapshot().digest;
      const stateReady = performance.now();
      changePhase("placement");
      let forced: LogicalDocumentInterval = destination,
        position = pageStart + row.top;
      if (placement) {
        const dimensions = readerGeometry();
        position =
          existing[0] && !changed
            ? current() + readingTargetOffset(existing[0], options!)
            : position - dimensions.top - (options?.reading?.screenOffset ?? options?.screenOffset ?? 12);
        position = Math.max(0, Math.min(Math.max(0, pageStart + projection.total - innerHeight), position));
      }
      const retained: LogicalDocumentInterval[] = [];
      if (preserveViewport) {
        const readingPosition = current(),
          dimensions = readerGeometry(),
          reading = captureReadingAnchor(
            content,
            (dimensions.content.left + dimensions.content.right) / 2,
            dimensions.top + 24,
          ),
          location = reading.point ? await source!.location(reading.point.owner, task.signal) : null,
          currentRow = location
            ? await geometry.location(location.from, task.signal)
            : await geometry.at(Math.max(0, readingPosition - pageStart), task.signal);
        if (currentRow) {
          const mapped = await projection.location(currentRow.from, task.signal),
            top = article!
              .querySelector<HTMLElement>(`[data-logical-node="${currentRow.key}"]`)
              ?.getBoundingClientRect().top;
          position =
            pageStart +
            mapped.top +
            (top === undefined ? readingPosition - pageStart - currentRow.top : -top);
          forced = location ?? { from: mapped.from, to: mapped.to };
        }
        for (const destination of destinations)
          retained.push(await source!.readingBounds(destination.from, destination.to, task.signal));
      }
      if (
        changed ||
        preserveViewport ||
        existing.some((target) => !target || target.closest("[hidden]")) ||
        initial ||
        (placement && !viewportCovered(position)) ||
        loadedProfile !== presentation() ||
        !mountedCovers(row.top, row.top + row.height)
      ) {
        changePhase("view");
        view = await prepare(
          position,
          task.signal,
          forced,
          projection,
          { read: draft.read },
          undefined,
          retained,
          placement,
          false,
          targetOwners,
          undefined,
          paths,
        );
      }
      changePhase("targets");
      const targets = locators.map((target) => findTarget(view?.root ?? article!, target));
      if (!targets.every((target): target is HTMLElement => target !== null)) return null;
      if (trace)
        console.debug(
          "[reader timing] targets",
          JSON.stringify({
            count: addresses.length,
            totalMs: performance.now() - started,
            waitMs: enteredAt - started,
            addressMs: addressesReady - enteredAt,
            addressTiming,
            addressGzip,
            pathsMs: pathsReady - addressesReady,
            openingTiming,
            stateMs: stateReady - pathsReady,
            viewMs: performance.now() - stateReady,
          }),
        );
      task.signal.throwIfAborted();
      held = true;
      let preparedFonts = view?.fontRevision ?? fontRevision;
      return {
        targets,
        layoutReady: (!options || !!placement) && (!view || view.positionReady),
        async commit() {
          if (settled) throw new DOMException("阅读准备已经释放", "AbortError");
          committingTarget = true;
          let saved = false,
            committed = false,
            mapTransition: PreparedLogicalMapTransition | undefined;
          try {
            task.signal.throwIfAborted();
            if (geometry.revision !== revision) throw new DOMException("阅读状态已经改变", "AbortError");
            const reference = draft!.changed ? await draft!.commit(task.signal) : previous;
            saved = draft!.changed;
            task.signal.throwIfAborted();
            const rebuildView = async () => {
              const nextPaths = view?.paths ?? paths;
              view?.components.release();
              view?.sandbox.dispose();
              view = undefined;
              view = await prepare(
                position,
                task.signal,
                forced,
                projection,
                { read: draft!.read },
                undefined,
                retained,
                placement,
                false,
                targetOwners,
                undefined,
                nextPaths,
              );
              preparedFonts = view.fontRevision;
            };
            for (;;) {
              while (
                (view && view.presentationRevision !== presentationRevision) ||
                preparedFonts !== fontRevision
              )
                await rebuildView();
              if (draft!.changed) {
                // Opening an ancestor for a search/anchor is the same disclosure
                // transaction as its own control, including retained map pixels.
                mapTransition = await prepareMapStateTransition(
                  view!,
                  reference,
                  draft!.changes,
                  mapAppearanceRevision,
                  task.signal,
                );
                if (view!.presentationRevision !== presentationRevision || preparedFonts !== fontRevision) {
                  mapTransition.release();
                  mapTransition = undefined;
                  continue;
                }
                mapTransition.validate();
              }
              try {
                // Exact component CSS dependencies can change without changing
                // the article's coarse presentation key. Keep this destination
                // through a private rebuild, before any DOM/geometry commit.
                view?.components.validate();
              } catch (error) {
                task.signal.throwIfAborted();
                if (!isReadingComponentLayoutChanged(error)) throw error;
                mapTransition?.release();
                mapTransition = undefined;
                await rebuildView();
                continue;
              }
              break;
            }
            task.signal.throwIfAborted();
            if (geometry.revision !== revision) throw new DOMException("阅读状态已经改变", "AbortError");
            let publish: (() => void) | undefined;
            if (view) {
              const prepared = view;
              view = undefined;
              publish = commitView(
                prepared,
                lifetime.signal,
                preserveViewport ? undefined : forced,
                initial,
                true,
                true,
                mapTransition,
                reference,
              );
            } else if (targets.some((target) => !target.isConnected))
              throw new DOMException("阅读目标已经释放", "AbortError");
            const installed = locators.map((target) => findTarget(article!, target)!);
            if (options && !preserveViewport)
              revealReadingInlineTarget(installed[0], options.reading?.point, true);
            // Navigation with no disclosure change cannot promote unrelated
            // durable camera values into a new appearance identity.
            recordStateReference(reference, draft!.changed);
            mapTransition?.commit();
            publish?.();
            committed = true;
            return installed;
          } catch (error) {
            if (saved) recordStateReference(await state.adopt(previous, namespace, lifetime.signal));
            throw error;
          } finally {
            mapTransition?.release();
            committingTarget = false;
            finish();
            if (committed) {
              if (draft!.changed) announceState();
              else dispatchEvent(new Event("airi:workspace-changed"));
            }
          }
        },
        release: releaseReady,
      };
    } finally {
      if (!held) {
        if (trace && task.signal.aborted)
          console.debug(
            "[reader timing] targets-cancelled",
            JSON.stringify({
              count: addresses.length,
              phase,
              phaseMs: performance.now() - phaseStarted,
              elapsedMs: performance.now() - started,
              addressTiming,
              openingTiming,
            }),
          );
        finish();
      }
    }
  };
  const prepareOwners = (ids: string[], signal: AbortSignal, preserveViewport = false) =>
    prepareAddresses(
      ids.map((id) => ({ kind: "owner", id })),
      signal,
      false,
      preserveViewport,
    );
  const prepareAddress = async (
    address: LogicalReadingAddress,
    signal: AbortSignal,
    initial = false,
    options?: ReadingTargetOptions,
  ): Promise<PreparedReadingTarget | null> => {
    const prepared = await prepareAddresses([address], signal, initial, false, options);
    return prepared
      ? {
          target: prepared.targets[0],
          layoutReady: prepared.layoutReady,
          commit: async () => (await prepared.commit())[0],
          release: prepared.release,
        }
      : null;
  };
  const prepareOwner = (id: string, signal: AbortSignal, initial = false, options?: ReadingTargetOptions) =>
    prepareAddress({ kind: "owner", id }, signal, initial, options);
  const navigationOwner = (id: string, signal: AbortSignal, options?: ReadingTargetOptions) =>
    prepareOwner(id, signal, false, options);
  const revealOwner = async (id: string, signal = lifetime.signal) => {
    const prepared = await prepareOwner(id, signal);
    if (!prepared) return null;
    try {
      return await prepared.commit();
    } finally {
      prepared.release();
    }
  };
  const prepareProjection = async (
    reference: LogicalVisibilityReference,
    signal: AbortSignal,
  ): Promise<PreparedReadingProjection> => {
    signal.throwIfAborted();
    lifetime.signal.throwIfAborted();
    const task = new ReaderTask(),
      abort = () => task.abort(),
      previousWrites = stateWrites;
    let unlock!: () => void;
    const heldState = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    stateWrites = previousWrites.then(
      () => heldState,
      () => heldState,
    );
    signal.addEventListener("abort", abort, { once: true });
    lifetime.signal.addEventListener("abort", abort, { once: true });
    let entered = false,
      held = false,
      settled = false,
      committingProjection = false,
      peers: Awaited<ReturnType<typeof prepareReadingProjectionParticipants>> | undefined,
      view: Awaited<ReturnType<typeof prepare>> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      view?.components.release();
      view?.sandbox.dispose();
      view = undefined;
      peers?.release();
      peers = undefined;
      signal.removeEventListener("abort", abort);
      lifetime.signal.removeEventListener("abort", abort);
      task.signal.removeEventListener("abort", release);
      if (pending === task) pending = undefined;
      if (entered) {
        stateChanging--;
        checkpoint = snapshot();
      }
      unlock();
      task.complete();
      notifyReadingLane();
      queue();
    };
    const release = () => {
      if (held && !committingProjection) finish();
    };
    task.signal.addEventListener("abort", release, { once: true });
    try {
      await previousWrites;
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      task.signal.throwIfAborted();
      const next = await LogicalVisibility.open(source!, task.signal, reference),
        previous = visibility ?? (await LogicalVisibility.open(source!, task.signal));
      if (next.identity === previous.identity) {
        // An unchanged selection needs no native reconstruction, anchor/address
        // descent or map handoff. Keep the same serialized/cancellable owner so
        // a superseded request cannot publish its reference afterwards.
        held = true;
        return {
          reference: next.reference,
          async commit() {
            if (settled) throw new DOMException("阅读投影准备已经释放", "AbortError");
            task.signal.throwIfAborted();
            finish();
          },
          release,
        };
      }
      const revision = geometry.revision,
        projection = geometry.fork(),
        position = current(),
        dimensions = readerGeometry(),
        reading = captureReadingAnchor(
          content,
          (dimensions.content.left + dimensions.content.right) / 2,
          dimensions.top + 24,
        ),
        location = reading.point ? await source!.location(reading.point.owner, task.signal) : null,
        currentRow = location
          ? await geometry.location(location.from, task.signal)
          : await geometry.at(Math.max(0, position - pageStart), task.signal);
      checkpoint = snapshot();
      stateChanging++;
      entered = true;
      mapPreparation?.abort();
      pending?.abort();
      pending = task;
      const scope = next.reference.scope;
      const published = scope && scope !== previous.reference.scope && geometry.publicProjection(scope);
      if (published) {
        // Changing inspection scope invalidates the old scope's measurements.
        // Rebase on the exact published layout, then replay only the private
        // decisions and reader folds. Keep the live view until commit.
        const fresh = new LogicalGeometry(source!),
          base = await LogicalVisibility.open(source!, task.signal, {
            ...next.reference,
            root: published.body,
          });
        await fresh.project(base, await LogicalVisibility.open(source!, task.signal), task.signal);
        if (base.reference.root.digest !== next.reference.root.digest)
          await fresh.project(next, base, task.signal);
        await applyReaderFolds(fresh, task.signal);
        projection.commit(fresh);
      } else await projection.project(next, previous, task.signal);
      let mapped = currentRow ? await projection.location(currentRow.from, task.signal) : null;
      if (mapped?.height === 0) mapped = await projection.at(Math.max(0, mapped.top - 1), task.signal);
      const forced = mapped ? { from: mapped.from, to: mapped.to } : undefined,
        screen = currentRow
          ? article!
              .querySelector<HTMLElement>(`[data-logical-node="${currentRow.key}"]`)
              ?.getBoundingClientRect().top
          : undefined;
      const nextPosition = mapped
        ? pageStart +
          mapped.top +
          (mapped.key === currentRow?.key
            ? screen === undefined
              ? position - pageStart - currentRow.top
              : -screen
            : -dimensions.top - 12)
        : 0;
      const build = () =>
        prepare(
          nextPosition,
          task.signal,
          forced,
          projection,
          undefined,
          undefined,
          [],
          undefined,
          false,
          [],
          undefined,
          undefined,
          next,
        );
      // The outline needs the selection being prepared, even when the fold
      // head itself did not move. Its previous visibility still describes
      // the old document until the participants commit together.
      const preparePeers = () =>
        prepareReadingProjectionParticipants(next, task.signal, {
          sections: new LogicalSectionState(source!, state, stateReference, namespace, next),
        });
      view = await build();
      peers = await preparePeers();
      task.signal.throwIfAborted();
      held = true;
      return {
        reference: next.reference,
        async commit(beforePlacement?: () => void) {
          if (settled) throw new DOMException("阅读投影准备已经释放", "AbortError");
          committingProjection = true;
          try {
            task.signal.throwIfAborted();
            while (
              view!.fontRevision !== fontRevision ||
              view!.presentationRevision !== presentationRevision
            ) {
              view!.components.release();
              view!.sandbox.dispose();
              peers?.release();
              peers = undefined;
              view = undefined;
              view = await build();
              peers = await preparePeers();
            }
            task.signal.throwIfAborted();
            if (geometry.revision !== revision) throw new DOMException("阅读状态已经改变", "AbortError");
            peers!.validate();
            const prepared = view!;
            view = undefined;
            const before = visibility;
            beforePlacement?.();
            visibility = next;
            try {
              const publish = commitView(prepared, lifetime.signal, undefined, false, true, true, null);
              peers!.commit();
              publish?.();
              peers!.notify();
            } catch (error) {
              visibility = before;
              throw error;
            }
          } finally {
            committingProjection = false;
            finish();
          }
          announceState();
        },
        release,
      };
    } finally {
      if (!held) finish();
    }
  };
  const viewportCovered = (position = current()) => {
    const { from: at, to: end } = visibleInterval(position);
    return (
      !presentationReading?.pending &&
      loadedProfile === presentation() &&
      mountedCovers(at, end) &&
      bandStart <= at &&
      bandEnd >= end
    );
  };
  // A navigation transaction holds state writes while inspecting the same
  // committed viewport. That ownership prevents another scheduled update;
  // it does not make its already mounted native content unprepared.
  const viewportReady = (position = current()) =>
    !stateChanging && viewportCovered(position) && (position !== current() || !visibleNativeGap());
  function readingWindowReady() {
    const at = current() - pageStart,
      margins = windowMargins();
    return (
      !refineWindow &&
      viewportReady() &&
      !visibleNativeGap(margins.before, margins.after) &&
      // The same directional frontier drives preparation and readiness.
      // Reading bytes ahead cannot replace mounting those ordinary neighbours.
      mountedCovers(Math.max(0, at - margins.before), Math.min(geometry.total, at + margins.after)) &&
      bandStart <= Math.max(0, at - innerHeight * 3) &&
      bandEnd >= Math.min(geometry.total, at + innerHeight * 4)
    );
  }
  const mapLaneBlocked = () => {
    if (pending || stateChanging || navigationActive) return true;
    // Readable neighbours precede speculative map preparation as well as the
    // current screen. A private capture has no foreground queue and drives
    // its own band; completed map regions keep painting while this lane waits.
    if (canScheduleViewport() && !readingWindowReady()) {
      if (!viewportRequested && !readingPreparations.size) queue();
      return true;
    }
    return false;
  };
  const waitForMapReadingTurn = async (signal: AbortSignal) => {
    for (;;) {
      signal.throwIfAborted();
      if (!mapLaneBlocked()) return;
      // The map never owns `pending` while preparing its private native tree.
      // Wake from real foreground ownership changes, not an RAF polling loop;
      // semantic changes and a departing camera consumer still cancel it.
      await new Promise<void>((resolve, reject) => {
        const close = () => {
            signal.removeEventListener("abort", abort);
            readingLane.removeEventListener("change", changed);
          },
          changed = () => {
            close();
            resolve();
          },
          abort = () => {
            close();
            reject(signal.reason);
          };
        signal.addEventListener("abort", abort, { once: true });
        readingLane.addEventListener("change", changed, { once: true });
        if (signal.aborted) abort();
      });
    }
  };
  const warmViewport = async (target?: Element | null, signal?: AbortSignal) => {
    if (activeReadingSurface() !== "document") return;
    if (target?.isConnected && target.closest("[data-logical-gap]")) return;
    for (;;) {
      signal?.throwIfAborted();
      lifetime.signal.throwIfAborted();
      const writes = stateWrites;
      await writes;
      signal?.throwIfAborted();
      lifetime.signal.throwIfAborted();
      if (writes !== stateWrites) continue;
      if (target instanceof HTMLElement && target.id) {
        const destination = await source!.location(target.id, signal ?? lifetime.signal);
        if (writes !== stateWrites) continue;
        if (destination) {
          const row = await geometry.location(destination.from, signal ?? lifetime.signal);
          if (!mountedCovers(row.top, row.top + row.height)) {
            await run(pageStart + row.top, destination, false, signal);
            continue;
          }
        }
      }
      if (viewportReady()) return;
      if (pending) await pending.settled;
      else await run(current(), undefined, false, signal, undefined, true, true);
    }
  };
  const changeDisclosures = (
    changes: AsyncIterable<ReadingStateChange> | Iterable<ReadingStateChange>,
    signal: AbortSignal,
    manual = true,
    beforePlacement?: () => void,
  ): Promise<string | null> => {
    const requested = performance.now();
    const change = async () => {
      let stage = requested;
      const report = (phase: string) => {
        if (!trace) return;
        const now = performance.now();
        console.debug(
          "[reader timing] disclosure",
          JSON.stringify({ phase, totalMs: now - requested, stageMs: now - stage, owner: lastKey }),
        );
        stage = now;
      };
      signal.throwIfAborted();
      mapPreparation?.abort();
      pending?.abort();
      checkpoint = snapshot();
      stateChanging++;
      const previous = stateReference,
        revision = geometry.revision,
        projection = geometry.fork(),
        paths = source!.createReadPaths(),
        readingPosition = current(),
        dimensions = readerGeometry(),
        reading = captureReadingAnchor(
          content,
          (dimensions.content.left + dimensions.content.right) / 2,
          dimensions.top + 24,
        );
      let view: Awaited<ReturnType<typeof prepare>> | undefined,
        mapTransition: PreparedLogicalMapTransition | undefined,
        nativeParticipants: LogicalMapNativeParticipant[] = [],
        lastKey: string | null = null,
        saved = false,
        committed = false,
        reference: string | undefined;
      const liveFolds = new Map<HTMLElement, { hidden: boolean; open?: boolean }>(),
        liveOwners = new Map<string, { row: LogicalLayoutRow; node: HTMLElement }>();
      let local =
        loadedStateReference === previous &&
        loadedProfile === presentation() &&
        loadedFontRevision === fontRevision &&
        loadedPresentationRevision === presentationRevision;
      report("started");
      try {
        const readingOwner = reading.point ? mountedReadingOwner(find(article!, reading.point.owner)) : null,
          readingPlacement = readingOwner?.row ?? readingOwner?.placement,
          readingLocation = readingPlacement
            ? { from: readingPlacement.from, to: readingPlacement.to }
            : reading.point
              ? await source!.location(reading.point.owner, signal)
              : null,
          readingRow = readingLocation
            ? await geometry.location(readingLocation.from, signal)
            : await geometry.at(Math.max(0, readingPosition - pageStart), signal),
          readingTop = readingRow
            ? article!
                .querySelector<HTMLElement>(`[data-logical-node="${readingRow.key}"]`)
                ?.getBoundingClientRect().top
            : undefined;
        report("anchor-resolved");
        async function* mutations(): AsyncGenerator<LogicalStateMutation> {
          let inspected = false;
          for await (const change of changes) {
            const inspect = trace && !inspected;
            inspected = true;
            signal.throwIfAborted();
            const key = "sources" in change ? change.key : change.address.key,
              control = !("sources" in change) ? source!.committedDisclosure(change.address) : null,
              mounted = key
                ? mountedReadingOwner(article!.querySelector(`[data-logical-node="${key}"]`))
                : null;
            let node =
              control?.node ??
              (mounted?.row
                ? await source!.nodeAlongPath(
                    await source!.node(mounted.row.key, signal, paths),
                    mounted.keys.slice(1),
                    signal,
                    paths,
                  )
                : null);
            node ??=
              "sources" in change
                ? await source!.node(change.key, signal, paths)
                : key
                  ? await source!.node(key, signal, paths)
                  : await source!.resolve(change.address.id, signal, paths);
            if (!node) continue;
            lastKey = node.key;
            if (inspect) report("owner-resolved");
            const known = (await state.read([node.key], signal, previous)).get(node.key) as Fold | undefined;
            if ("sources" in change) {
              if ((known?.sources ?? false) === change.sources) continue;
              local = false;
              yield [node.key, { hidden: false, ...known, sources: change.sources } satisfies Fold];
              continue;
            }
            const { expanded } = change,
              attributes =
                control?.attributes ??
                (node.kind === "logical-node" ? await source!.attributes(node, signal) : []);
            if (inspect) report("authored-state-read");
            const authored =
                !attributes.some((row) => row.name === "hidden") &&
                (node.tag !== "details" || attributes.some((row) => row.name === "open")),
              open = known ? !known.hidden && known.open !== false : authored,
              intent = manual && !expanded,
              value: Fold | undefined =
                expanded === authored && !intent && !known?.sources
                  ? undefined
                  : {
                      hidden: node.tag === "details" ? false : !expanded,
                      manual: intent,
                      ...(known?.sources !== undefined ? { sources: known.sources } : {}),
                      ...(node.tag === "details" ? { open: expanded } : {}),
                    };
            // Returning to the author's state removes the override. A depth
            // reset can then restore the certified empty-state fast path.
            if (!value && !known) continue;
            if (
              value &&
              known &&
              value.hidden === known.hidden &&
              value.open === known.open &&
              intent === (known.manual ?? !!known.hidden)
            )
              continue;
            const range = control?.range ?? (await foldRange(node.key, signal, paths));
            if (inspect) report("range-resolved");
            if (!range) continue;
            const live = article!.querySelector<HTMLElement>(`[data-logical-node="${node.key}"]`),
              owner = live && mountedReadingOwner(live)?.row,
              host = owner && windowHost.node(owner.key),
              ordinary =
                local &&
                live &&
                owner &&
                host instanceof HTMLElement &&
                host.matches(".context-host") &&
                range.from >= owner.from &&
                range.to <= owner.to &&
                !host.querySelector("[data-logical-gap]") &&
                (await source!.ordinaryReadingUnits([owner], signal, paths)).has(owner.key);
            if (ordinary && live && owner && host instanceof HTMLElement) {
              liveFolds.set(live, {
                hidden: node.tag === "details" ? false : !expanded,
                ...(node.tag === "details" ? { open: expanded } : {}),
              });
              liveOwners.set(owner.key, { row: owner, node: host });
              // An interior fold changes this complete native owner, not the
              // visibility or measurement proof of unrelated reading rows.
              if (open !== expanded)
                await projection.correct([], signal, [], measurementConfiguration(), [owner.ordinal]);
            } else {
              local = false;
              if (open !== expanded)
                await projection.visibility(range.from, range.to, node.key, expanded, signal);
            }
            if (inspect) report("geometry-prepared");
            yield value ? [node.key, value] : [node.key];
            if (open !== expanded) {
              const input = await logicalComponentInputChange(source!, node, signal, control?.range);
              if (inspect) report("component-input-read");
              if (input) {
                local = false;
                yield [input, randomUUID()];
              }
            }
          }
        }
        const draft = await state.prepare(mutations(), signal, previous);
        report("state-prepared");
        if (!draft.changed) return lastKey;
        nativeParticipants = [...mapNativePreparations].map((prepare) =>
          prepare(
            {
              stateView: draft.view,
              layoutConfigKey: layoutConfiguration(),
              appearanceRevision: mapAppearanceRevision,
            },
            signal,
          ),
        );
        if (local && liveFolds.size) {
          const profile = presentation(),
            fonts = fontRevision,
            presentationBranch = presentationRevision,
            before = new Map(
              [...liveFolds.keys()].map((node) => [
                node,
                { hidden: node.hidden, ...(node instanceof HTMLDetailsElement ? { open: node.open } : {}) },
              ]),
            ),
            boxes = new Map([...liveOwners].map(([key, { node }]) => [key, measureVirtualBox(node)])),
            valid = () =>
              revision === geometry.revision &&
              profile === presentation() &&
              fonts === fontRevision &&
              presentationBranch === presentationRevision &&
              [...liveOwners].every(
                ([key, { node }]) => windowHost.node(key) === node && article!.contains(node),
              );
          if (valid()) {
            // Keep the same durable state transaction. Only after its head is
            // ready does the already mounted component apply the new fold.
            reference = await draft.commit(signal);
            saved = true;
            report("state-committed");
            committing = true;
            try {
              if (valid()) {
                beforePlacement?.();
                for (const [node, value] of liveFolds) {
                  node.hidden = value.hidden;
                  if (node instanceof HTMLDetailsElement && value.open !== undefined) node.open = value.open;
                }
                const advances = new Map<number, { key: string; before: number; after: number }>();
                let exteriorUnchanged = true;
                for (const [key, { row, node }] of liveOwners) {
                  const previous = boxes.get(key)!,
                    box = measureVirtualBox(node);
                  exteriorUnchanged &&= box.before === previous.before && box.after === previous.after;
                  advances.set(row.ordinal, {
                    key,
                    before: row.height,
                    after: Math.max(0, row.height + box.height - previous.height),
                  });
                }
                if (exteriorUnchanged) {
                  await projection.correct(
                    [...advances].map(([ordinal, value]) => ({ ordinal, height: value.after })),
                    signal,
                    [],
                    measurementConfiguration(profile, fonts),
                    advances.keys(),
                  );
                  for (const participant of nativeParticipants) participant.prepare(projection);
                  mapTransition = prepareMapStateTransition(
                    { root: article!, projection, profile, fontRevision: fonts },
                    reference,
                    draft.changes,
                    mapAppearanceRevision,
                    signal,
                  );
                  const hiddenAnchor = [...liveFolds].some(
                      ([node, value]) =>
                        (value.hidden || value.open === false) &&
                        reading.point &&
                        node.contains(find(article!, reading.point.owner)),
                    ),
                    rowAnchor = readingRow && windowHost.node(readingRow.key),
                    anchor =
                      hiddenAnchor && rowAnchor instanceof HTMLElement && readingTop !== undefined
                        ? { screenY: readingTop, resolveY: () => rowAnchor.getBoundingClientRect().top }
                        : {
                            screenY: reading.screenY,
                            resolveY: () => (reading.point ? reading.resolveY() : null),
                          };
                  committed = await commitRemoteGeometry(projection, signal, undefined, advances, {
                    anchor,
                    transition: mapTransition,
                    current: valid,
                    committed() {
                      recordStateReference(reference!);
                      loadedStateReference = reference!;
                      stampFolds(liveFolds.keys());
                      for (const node of liveFolds.keys()) {
                        if (node.hasAttribute("data-section-body")) syncSectionFoldControls(node);
                        for (const control of article!.querySelectorAll<HTMLElement>(
                          `[aria-controls="${CSS.escape(node.id)}"][data-section-toggle],[aria-controls="${CSS.escape(node.id)}"][data-context-collapse]`,
                        ))
                          control.setAttribute(
                            "aria-expanded",
                            String(!node.hidden && !(node instanceof HTMLDetailsElement && !node.open)),
                          );
                      }
                      for (const participant of nativeParticipants) participant.commit(mapProfile());
                      for (const { row } of liveOwners.values()) {
                        releaseInstalledReadingMeasurement(row.key);
                        const current = committedUnits.find((unit) => unit.key === row.key);
                        if (current) observeInstalledReading(current);
                      }
                    },
                  });
                  if (committed) {
                    for (const body of liveFolds.keys())
                      dispatchEvent(new CustomEvent("airi:section-visibility", { detail: { body } }));
                    report("reading-committed-live");
                    return lastKey;
                  }
                }
              }
            } finally {
              if (!committed) {
                for (const [node, value] of before) {
                  node.hidden = value.hidden;
                  if (node instanceof HTMLDetailsElement && value.open !== undefined) node.open = value.open;
                }
                stampFolds(before.keys());
                mapTransition?.release();
                mapTransition = undefined;
              }
              committing = false;
            }
          }
        }
        let mapped = readingRow ? await projection.location(readingRow.from, signal) : null,
          position =
            mapped && readingRow
              ? pageStart +
                mapped.top +
                (readingTop === undefined ? readingPosition - pageStart - readingRow.top : -readingTop)
              : readingPosition;
        let forced: LogicalDocumentInterval | undefined = readingLocation ?? undefined;
        if (mapped?.height === 0) {
          // A bulk fold can hide the current word as well. Preserve the nearest
          // visible predecessor, exposing its heading above the reading area.
          mapped = await projection.at(Math.max(0, mapped.top - 1), signal);
          if (mapped) {
            const top = article!
              .querySelector<HTMLElement>(`[data-logical-node="${mapped.key}"]`)
              ?.getBoundingClientRect().top;
            position = pageStart + mapped.top - Math.max(dimensions.top + 12, top ?? dimensions.top + 12);
            forced = { from: mapped.from, to: mapped.to };
          }
        }
        if (revision !== geometry.revision) throw new DOMException("阅读状态已经改变", "AbortError");
        view = await prepare(position, signal, forced, projection, { read: draft.read });
        report("reading-prepared");
        for (const participant of nativeParticipants) participant.prepare(view.projection);
        signal.throwIfAborted();
        reference ??= await draft.commit(signal);
        report("state-committed");
        saved = true;
        // State persistence yields after native preparation. Fonts or a style
        // publication can settle in that interval, just as during navigation.
        for (;;) {
          while (view.fontRevision !== fontRevision || view.presentationRevision !== presentationRevision) {
            view.components.release();
            view.sandbox.dispose();
            view = undefined;
            view = await prepare(position, signal, forced, projection, { read: draft.read });
            for (const participant of nativeParticipants) participant.prepare(view.projection);
          }
          mapTransition = await prepareMapStateTransition(
            view,
            reference,
            draft.changes,
            mapAppearanceRevision,
            signal,
          );
          report("map-reuse-started");
          if (view.fontRevision === fontRevision && view.presentationRevision === presentationRevision) {
            mapTransition.validate();
            break;
          }
          mapTransition.release();
          mapTransition = undefined;
        }
        signal.throwIfAborted();
        // The old-window anchor protects asynchronous preparation, but must
        // relinquish placement before layout events expose the new geometry.
        beforePlacement?.();
        const publish = commitView(
          view,
          lifetime.signal,
          undefined,
          false,
          true,
          true,
          mapTransition,
          reference,
        );
        committed = true;
        view = undefined;
        recordStateReference(reference);
        for (const participant of nativeParticipants) participant.commit(mapProfile());
        mapTransition.commit();
        publish?.();
        report("reading-committed");
        return lastKey;
      } catch (error) {
        report(signal.aborted || (error as Error)?.name === "AbortError" ? "aborted" : "failed");
        if (saved) recordStateReference(await state.adopt(previous, namespace, lifetime.signal));
        throw error;
      } finally {
        view?.components.release();
        view?.sandbox.dispose();
        mapTransition?.release();
        for (const participant of nativeParticipants) participant.release();
        stateChanging--;
        notifyReadingLane();
        checkpoint = snapshot();
        if (committed) announceState();
        queue();
      }
    };
    const task = stateWrites.then(change, change);
    stateWrites = task.then(
      () => {},
      () => {},
    );
    return task;
  };
  /** Domain controls prepare their new state and native geometry together.
   * Camera-only edits retain the ordinary scalar owner above. */
  const changeComponentPresentation = (
    key: string,
    value: unknown,
    component: string,
    caller: AbortSignal,
    branch: number,
    options?: Pick<LogicalComponentPresentation, "input">,
  ): Promise<void> => {
    const signal = AbortSignal.any([caller, lifetime.signal]);
    const change = async () => {
      signal.throwIfAborted();
      if (branch !== componentBranch) throw new DOMException("组件所属阅读分支已经退休", "AbortError");
      mapPreparation?.abort();
      pending?.abort();
      checkpoint = snapshot();
      stateChanging++;
      const previous = stateReference,
        position = current(),
        projection = geometry.fork();
      let view: Awaited<ReturnType<typeof prepare>> | undefined,
        mapTransition: PreparedLogicalMapTransition | undefined,
        saved = false,
        placed = false;
      try {
        const node = await source!.node(component, signal),
          forced = await source!.position(node, signal),
          input = logicalComponentInputAddress(component),
          inputChange = options?.input ?? "changed",
          draft = await state.prepare(
            key === input || inputChange === "unchanged"
              ? [[key, value]]
              : [
                  [key, value],
                  [input, randomUUID()],
                ],
            signal,
            previous,
          );
        const preview: ReadingStatePreview = {
          read: draft.read,
          componentPresentation: { owner: component, key, input: inputChange },
        };
        view = await prepare(position, signal, forced, projection, preview);
        signal.throwIfAborted();
        const reference = await draft.commit(signal);
        saved = true;
        for (;;) {
          while (view.fontRevision !== fontRevision || view.presentationRevision !== presentationRevision) {
            view.components.release();
            view.sandbox.dispose();
            view = undefined;
            view = await prepare(position, signal, forced, projection, preview);
          }
          mapTransition = await prepareMapStateTransition(
            view,
            reference,
            draft.changes,
            mapAppearanceRevision,
            signal,
          );
          if (view.fontRevision === fontRevision && view.presentationRevision === presentationRevision) {
            mapTransition.validate();
            break;
          }
          mapTransition.release();
          mapTransition = undefined;
        }
        signal.throwIfAborted();
        if (branch !== componentBranch) throw new DOMException("组件所属阅读分支已经退休", "AbortError");
        // Position was captured before source/state preparation. A domain
        // presentation retains that input origin just like an ordinary window.
        view.inputPosition = position;
        const publish = commitView(
          view,
          lifetime.signal,
          undefined,
          false,
          true,
          true,
          mapTransition,
          reference,
        );
        placed = true;
        view = undefined;
        recordStateReference(reference);
        mapTransition.commit();
        publish?.();
      } catch (error) {
        if (saved) recordStateReference(await state.adopt(previous, namespace, lifetime.signal));
        throw error;
      } finally {
        view?.components.release();
        view?.sandbox.dispose();
        mapTransition?.release();
        stateChanging--;
        notifyReadingLane();
        checkpoint = snapshot();
        if (placed) announceState();
        queue();
      }
    };
    const task = stateWrites.then(change, change);
    stateWrites = task.then(
      () => {},
      () => {},
    );
    return task;
  };

  const setDisclosure = async (
    address: ReadingDisclosureAddress,
    expanded: boolean,
    signal: AbortSignal,
    beforePlacement?: () => void,
  ) => {
    const action = readingExperienceAction(expanded ? "disclosure-open" : "disclosure-close", address.id);
    let status = "cancelled";
    try {
      const key = await changeDisclosures([{ address, expanded }], signal, true, beforePlacement);
      const target = key ? article!.querySelector<HTMLElement>(`[data-logical-node="${key}"]`) : null;
      status = signal.aborted ? "cancelled" : target ? "ready" : "not-mounted";
      return target;
    } catch (error) {
      status =
        signal.aborted || (error instanceof Error && error.name === "AbortError") ? "cancelled" : "failed";
      throw error;
    } finally {
      action?.finish(status);
    }
  };
  const setSectionFolds = async (
    changes: SectionFoldChanges,
    signal: AbortSignal,
    beforePlacement?: () => void,
  ) => {
    async function* disclosures() {
      for await (const { id, folded } of changes) yield { address: { id: `${id}-body` }, expanded: !folded };
    }
    await changeDisclosures(disclosures(), signal, false, beforePlacement);
  };
  const rememberFold = (node?: HTMLElement) => {
    if (!node || !article!.contains(node) || committing) return;
    const key = nativeKey(node);
    if (!key) return;
    const value: Fold = {
        hidden: node.hidden,
        ...(node instanceof HTMLDetailsElement ? { open: node.open } : {}),
      },
      raw = JSON.stringify(value);
    if (folds.get(node) === raw) return;
    folds.set(node, raw);
    mapPreparation?.abort();
    pending?.abort();
    // Native details and visibility notifications enter the same transaction
    // as disclosure buttons. Advancing a separate state head here skipped the
    // map's local change authorization, even for an unchanged authored fold.
    void changeDisclosures(
      [{ address: { id: node.id, key }, expanded: !value.hidden && value.open !== false }],
      lifetime.signal,
      !!node.dataset.sectionBody,
    ).catch((error) => {
      if (!lifetime.signal.aborted) console.error("[logical fold]", error);
    });
  };
  const acceptsCheckpoint = (value: unknown) => {
    const saved = value as Partial<FoldCheckpoint> | undefined;
    return (
      !!saved &&
      saved.kind === "logical-folds" &&
      (saved.generation === source!.manifest.root || saved.page === readerWorkspacePage()) &&
      typeof saved.namespace === "string" &&
      (saved.reference === null || typeof saved.reference === "string")
    );
  };
  function restoreCheckpoint(
    value: unknown,
    signal: AbortSignal,
    initial = false,
    destination?: ReaderFoldDestination,
  ): Promise<{ changed: boolean; placed: boolean }> {
    const restore = async () => {
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      // A first visit has no history checkpoint, but its route and consumer
      // decisions still belong to the first native preparation transaction.
      // The current empty reader is the real departure state in that case.
      const saved = acceptsCheckpoint(value) ? (value as FoldCheckpoint) : initial ? snapshot() : null;
      if (!saved) return { changed: false, placed: false };
      const route = window.location.href;
      const sameDocument = saved.generation === source!.manifest.root;
      const savedProjection = sameDocument ? saved.visibility : undefined;
      const resolution = await resolveReadingProjection({
        source: source!,
        route,
        reference: savedProjection ?? null,
        initial,
        signal,
      });
      try {
        const draft = await state.prepareAdoption(saved.reference, saved.namespace, signal, saved.components),
          savedVisibility = await LogicalVisibility.open(source!, signal, savedProjection),
          nextVisibility = await LogicalVisibility.open(source!, signal, resolution.reference ?? undefined),
          currentVisibility = visibility ?? (await LogicalVisibility.open(source!, signal)),
          visibilityChanged = nextVisibility.identity !== currentVisibility.identity;
        // History entries can carry different measurement roots while sharing
        // exactly the same folds. Keep the current, more recently measured
        // geometry; the following logical navigation prepares its destination.
        if (!draft.changed && !visibilityChanged) {
          if (window.location.href !== route) throw new DOMException("阅读路由已经改变", "AbortError");
          resolution.validate();
          resolution.commit(visibility?.reference ?? null);
          resolution.notify();
          return { changed: false, placed: false };
        }
        mapPreparation?.abort();
        pending?.abort();
        checkpoint = snapshot();
        stateChanging++;
        const previous = stateReference,
          previousBranch = componentBranch,
          projection = geometry.fork(),
          revision = geometry.revision,
          readingPosition = current(),
          dimensions = readerGeometry(),
          reading =
            !initial &&
            captureReadingAnchor(
              content,
              (dimensions.content.left + dimensions.content.right) / 2,
              dimensions.top + 24,
            );
        let view: Awaited<ReturnType<typeof prepare>> | undefined,
          peers: Awaited<ReturnType<typeof prepareReadingProjectionParticipants>> | undefined,
          destinationRange: LogicalDocumentInterval | undefined,
          preparation: Parameters<typeof prepare> | undefined,
          published = false,
          committed = false;
        try {
          const location =
              reading && reading.point ? await source!.location(reading.point.owner, signal) : null,
            row = !initial
              ? location
                ? await geometry.location(location.from, signal)
                : await geometry.at(Math.max(0, readingPosition - pageStart), signal)
              : null,
            top = row
              ? article!
                  .querySelector<HTMLElement>(`[data-logical-node="${row.key}"]`)
                  ?.getBoundingClientRect().top
              : undefined;
          if (
            sameDocument &&
            saved.geometry &&
            saved.layout === source!.manifest.layout!.digest &&
            saved.runtime === (document.documentElement.dataset.pageRuntime ?? "")
          ) {
            await projection.restore(saved.geometry, signal);
            // Saved geometry contains the saved selection. Durable consumer
            // decisions may have advanced; remove that actual mask before
            // applying the resolved one, even when it matches the live reader.
            if (nextVisibility.identity !== savedVisibility.identity)
              await projection.project(nextVisibility, savedVisibility, signal);
          } else {
            // Keep this generation's measured geometry. A different runtime's
            // saved measurements cannot be adopted, but its fold state can be
            // applied by comparing immutable roots and skipping unchanged pages.
            if (visibilityChanged) await projection.project(nextVisibility, currentVisibility, signal);
            for await (const { key, after } of draft.changes(signal)) {
              // Named component choices do not describe native disclosure masks.
              if (!/^[a-f0-9]{64}$/u.test(key)) continue;
              // User choices follow surviving logical identities. Removed
              // controls have no geometry in this content generation.
              if (!sameDocument && !(await source!.hasNode(key, signal))) continue;
              const node = await source!.node(key, signal),
                attributes = after === undefined ? await source!.attributes(node, signal) : [],
                fold = after as Fold | undefined,
                open = fold
                  ? !fold.hidden && fold.open !== false
                  : !attributes.some((row) => row.name === "hidden") &&
                    (node.tag !== "details" || attributes.some((row) => row.name === "open")),
                range = await foldRange(key, signal);
              if (range) await projection.visibility(range.from, range.to, key, open, signal);
            }
          }
          if (!initial && destination) {
            const location = await source!.location(destination.owner, signal),
              row = location && (await projection.location(location.from, signal));
            if (location && row && row.height > 0) {
              const options: ReadingTargetOptions = {
                  screenOffset: destination.screenOffset,
                  reading: destination.reading,
                },
                position = Math.max(
                  0,
                  Math.min(
                    Math.max(0, pageStart + projection.total - innerHeight),
                    pageStart +
                      row.top -
                      dimensions.top -
                      (destination.reading?.screenOffset ?? destination.screenOffset),
                  ),
                );
              // State and the final history destination use one private window.
              // Preparing the departing region first would lay out a graph that
              // the next navigation immediately evicts again.
              preparation = [
                position,
                signal,
                location,
                projection,
                { read: draft.read },
                undefined,
                [],
                { target: { kind: "owner", id: destination.owner }, options },
                false,
                [destination.owner],
                undefined,
                undefined,
                nextVisibility,
              ];
              view = await prepare(...preparation);
              if (view.positionReady) destinationRange = location;
              else {
                view.components.release();
                view.sandbox.dispose();
                view = undefined;
              }
            }
          }
          if (!initial && !view) {
            let mapped = row ? await projection.location(row.from, signal) : null,
              position =
                mapped && row
                  ? pageStart +
                    mapped.top +
                    (top === undefined ? readingPosition - pageStart - row.top : -top)
                  : readingPosition,
              forced: LogicalDocumentInterval | undefined = location ?? undefined;
            if (mapped?.height === 0) {
              mapped = await projection.at(Math.max(0, mapped.top - 1), signal);
              if (mapped) {
                const top = article!
                  .querySelector<HTMLElement>(`[data-logical-node="${mapped.key}"]`)
                  ?.getBoundingClientRect().top;
                position = pageStart + mapped.top - Math.max(dimensions.top + 12, top ?? dimensions.top + 12);
                forced = { from: mapped.from, to: mapped.to };
              }
            }
            preparation = [
              position,
              signal,
              forced,
              projection,
              { read: draft.read },
              undefined,
              [],
              undefined,
              false,
              [],
              undefined,
              undefined,
              nextVisibility,
            ];
            view = await prepare(...preparation);
          }
          signal.throwIfAborted();
          if (geometry.revision !== revision) throw new DOMException("阅读状态已经改变", "AbortError");
          const reference = await draft.commit(signal);
          published = true;
          signal.throwIfAborted();
          for (;;) {
            while (
              view &&
              preparation &&
              (view.presentationRevision !== presentationRevision || view.fontRevision !== fontRevision)
            ) {
              view.components.release();
              view.sandbox.dispose();
              view = undefined;
              view = await prepare(...preparation);
              if (!view.positionReady) destinationRange = undefined;
            }
            if (!initial)
              peers = await prepareReadingProjectionParticipants(nextVisibility, signal, {
                sections: new LogicalSectionState(source!, state, reference, namespace, nextVisibility),
              });
            if (
              !view ||
              (view.presentationRevision === presentationRevision && view.fontRevision === fontRevision)
            )
              break;
            peers?.release();
            peers = undefined;
          }
          signal.throwIfAborted();
          if (geometry.revision !== revision) throw new DOMException("阅读状态已经改变", "AbortError");
          if (window.location.href !== route) throw new DOMException("阅读路由已经改变", "AbortError");
          resolution.validate();
          peers?.validate();
          const previousVisibility = visibility;
          visibility = nextVisibility;
          componentBranch++;
          try {
            let publish: (() => void) | undefined;
            if (view) {
              const prepared = view;
              view = undefined;
              publish = commitView(
                prepared,
                lifetime.signal,
                destinationRange,
                false,
                true,
                true,
                null,
                reference,
              );
            } else geometry.commit(projection);
            recordStateReference(reference);
            peers?.commit();
            resolution.commit(nextVisibility.reference);
            publish?.();
          } catch (error) {
            visibility = previousVisibility;
            throw error;
          }
          peers?.notify();
          resolution.notify();
          committed = true;
          return { changed: true, placed: !!destinationRange };
        } catch (error) {
          if (published) {
            componentBranch = previousBranch;
            recordStateReference(await state.adopt(previous, namespace, lifetime.signal));
          }
          throw error;
        } finally {
          view?.components.release();
          view?.sandbox.dispose();
          peers?.release();
          stateChanging--;
          notifyReadingLane();
          checkpoint = snapshot();
          if (committed) announceState();
          queue();
        }
      } finally {
        resolution.release();
      }
    };
    const task = stateWrites.then(restore, restore);
    stateWrites = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  await restoreCheckpoint(initialFolds, lifetime.signal, true);
  let first: PreparedReadingTarget | null = null;
  for (const id of new Set([initialId, initialPosition?.fallback].filter((id): id is string => !!id))) {
    first = await prepareOwner(id, lifetime.signal, true, { reading: initialPosition?.reading });
    if (first) break;
  }
  if (first)
    try {
      await first.commit();
    } finally {
      first.release();
    }
  else await run(0, undefined, true);
  configureDocumentScroll(
    {
      enabled: () => activeReadingSurface() === "document",
      position: current,
      maximum,
      fromWindow: (position) => origin + position,
      request,
    },
    lifetime.signal,
  );
  configureLogicalReadingState(
    {
      root: source.manifest.root,
      apply: restoreFolds,
      sources: async (key, sources, signal) => {
        await changeDisclosures([{ key, sources }], AbortSignal.any([signal, lifetime.signal]));
      },
      sections: () => new LogicalSectionState(source, state, snapshot().reference, namespace, visibility),
      text: async (generation, signal) => {
        if (generation !== source.manifest.root)
          throw new DOMException("正文与阅读状态属于不同版本", "AbortError");
        const committed = snapshot(),
          // Copy consumes the committed in-memory projection. History may
          // omit geometry while its derived pages are still being persisted.
          measured = geometry.fork(),
          [saved, selected] = await Promise.all([
            state.view(signal, committed.reference),
            committed.visibility ? LogicalVisibility.open(source, signal, committed.visibility) : undefined,
          ]);
        return {
          apply: (root, signal) => restoreFolds(root, signal, saved.read),
          hiddenEnd: (from, signal) => measured.hiddenEnd(from, signal),
          ...(selected
            ? {
                retain: (ranges: LogicalDocumentInterval[], signal: AbortSignal) =>
                  selected.retain(ranges, signal),
              }
            : {}),
        };
      },
      // Public visibility follows the committed checkpoint, not a durable
      // private draft whose DOM/font preparation has not committed yet.
      openStates: (signal, baseline) =>
        createLogicalOwnerStateReader(source, state, signal, baseline, snapshot().reference, visibility),
      states: async (owners, signal, baseline, proofs) =>
        (
          await createLogicalOwnerStateReader(
            source,
            state,
            signal,
            baseline,
            snapshot().reference,
            visibility,
          )
        )(owners, proofs),
    },
    lifetime.signal,
  );
  configureReadingProjection(
    { current: () => visibility?.reference ?? null, prepare: prepareProjection },
    lifetime.signal,
  );
  const disclosureReturn = async (id: string, signal: AbortSignal) => {
    const body = await source!.resolve(id, signal);
    if (!body) return null;
    for await (const component of source!.ancestors(body, signal)) {
      const attributes = await source!.attributes(component, signal);
      if (!attributes.some((row) => row.name === "data-context-return-selector" && row.value === "pre"))
        continue;
      if (!component.parent) return null;
      const parent = await source!.node(component.parent, signal);
      let following = false;
      for await (const child of source!.children(parent, 0, parent.children.count, signal)) {
        if (following && child.type === "shard") return "airi-shard-" + child.shard;
        if (following && child.tag === "pre")
          return (await source!.attributes(child, signal)).find((row) => row.name === "id")?.value ?? null;
        following ||= child.key === component.key;
      }
      return null;
    }
    return null;
  };
  const unbind = configureReaderNavigation({
    prepareAddress: (address, signal, options) => prepareAddress(address, signal, false, options),
    prepareOwner: navigationOwner,
    prepareOwners: (ids, signal) => prepareOwners(ids, signal, true),
    revealOwner,
    warmViewport,
    setDisclosure,
    setSectionFolds,
    disclosureReturn,
  });
  const warmedDisclosures = new WeakSet<HTMLElement>();
  let disclosureWarm: { control: HTMLElement; task: AbortController } | undefined;
  const cancelDisclosureWarm = () => {
    disclosureWarm?.task.abort();
    disclosureWarm = undefined;
  };
  const warmDisclosure = (event: Event) => {
    const target = event.target instanceof Element ? event.target : null,
      control = target?.closest<HTMLElement>(
        "[data-context-collapse],summary.ctx-card-summary,summary.ctx-phase-head,summary.reader-block-toggle",
      );
    if (disclosureWarm?.control === control) return;
    cancelDisclosureWarm();
    if (!control || !canScheduleViewport() || pending?.purpose === "reading") return;
    const body = control.hasAttribute("data-context-collapse")
      ? document.getElementById(control.getAttribute("aria-controls") ?? "")
      : control.parentElement;
    if (
      !body ||
      !article!.contains(body) ||
      (body instanceof HTMLDetailsElement ? body.open : !body.hidden) ||
      warmedDisclosures.has(body)
    )
      return;
    const task = new AbortController();
    disclosureWarm = { control, task };
    void (async () => {
      // Hover/focus warms only the opening frontier through the normal source
      // adapter. It neither measures a hidden layout nor commits disclosure
      // state. The shared byte/descriptor caches own any completed work.
      const node = body.dataset.logicalNode
        ? await source.node(body.dataset.logicalNode, task.signal)
        : await source.resolve(body.id, task.signal);
      if (!node) return;
      const bounds = await source.position(node, task.signal),
        first = await source.layout!.locate(bounds.from, task.signal);
      let end = bounds.from;
      for await (const row of source.layout!.range(
        first.ordinal,
        Math.min(source.layout!.root.count, first.ordinal + 16),
        task.signal,
      )) {
        if (row.value.from >= bounds.to) break;
        end = Math.min(bounds.to, row.value.to);
      }
      if (end <= bounds.from) return;
      const preview = await source.prepareReadingRanges([{ from: bounds.from, to: end }], task.signal, {
        componentShells: true,
      });
      preview.replaceChildren();
      task.signal.throwIfAborted();
      warmedDisclosures.add(body);
    })()
      .catch(() => {
        // Actual expansion retains the normal resource/error contract. A
        // cancelled speculative subscriber must not report a reader failure.
      })
      .finally(() => {
        if (disclosureWarm?.task === task) disclosureWarm = undefined;
      });
  };
  content.addEventListener("pointerover", warmDisclosure, { passive: true, signal: lifetime.signal });
  content.addEventListener("focusin", warmDisclosure, { signal: lifetime.signal });
  for (const type of ["scroll", "wheel", "pointerdown", "touchstart", "keydown"])
    addEventListener(type, cancelDisclosureWarm, { capture: true, passive: true, signal: lifetime.signal });
  lifetime.signal.addEventListener("abort", cancelDisclosureWarm, { once: true });
  addEventListener("airi:reader-ready", queue, { signal: lifetime.signal });
  addEventListener(
    "airi:workspace-restoring",
    () => {
      workspaceRestoring = true;
      clearReadingPrefetch();
      mapPreparation?.abort();
      pending?.abort();
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "airi:workspace-restored",
    () => {
      workspaceRestoring = false;
      queue();
      notifyReadingLane();
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "airi:reader-navigation",
    (event) => {
      navigationActive = Boolean((event as CustomEvent).detail?.active);
      if (navigationActive) {
        presentationReading = undefined;
        clearReadingPrefetch();
      }
      if (!navigationActive) queue();
      notifyReadingLane();
    },
    { signal: lifetime.signal },
  );
  addEventListener(
    "scroll",
    () => {
      const time = performance.now(),
        position = current(),
        elapsed = time - scrollSample.time,
        coordinateCommit =
          committedScrollPosition !== undefined && Math.abs(position - committedScrollPosition) <= 0.5;
      committedScrollPosition = undefined;
      if (!coordinateCommit && elapsed > 0) {
        scrollVelocity = elapsed > 250 ? 0 : (position - scrollSample.position) / elapsed;
        if (readingFrontier && (position - scrollSample.position) * readingFrontier.direction < 0)
          readingFrontier = undefined;
      }
      if (!coordinateCommit) scrollSample = { position, time };
      // A native scrollbar can move without a DOM pointer event. A committed
      // presentation anchor must then relinquish the reading point as well.
      if (
        presentationReading &&
        !presentationReading.pending &&
        Math.abs(current() - presentationReading.position) > 0.5
      )
        presentationReading = undefined;
      queue();
    },
    { passive: true, signal: lifetime.signal },
  );
  const beginPresentation = (event: Event) => {
    if (activeReadingSurface() !== "document") return;
    readingFrontier = undefined;
    presentationReading ??= {
      anchor:
        (event as CustomEvent).detail?.anchor ??
        captureReadingAnchor(content, innerWidth / 2, innerHeight / 2),
      viewports: captureNativeListViewports(article!),
      position: current(),
      pending: true,
    };
    presentationReading.pending = true;
    mapPreparation?.abort();
    pending?.abort();
  };
  for (const type of ["airi:typography-start", "airi:presentation-start"])
    addEventListener(type, beginPresentation, { signal: lifetime.signal });
  const commitPresentation = () => {
    presentationValue = undefined;
    if (!presentationReading) return;
    if (loadedProfile === presentation()) {
      presentationReading.pending = false;
      presentationReading.position = current();
    } else loadedFrom = loadedTo = -1;
    queue();
  };
  for (const type of ["airi:typography-commit", "airi:presentation-commit"])
    addEventListener(type, commitPresentation, { signal: lifetime.signal });
  const interruptPresentation = (event: Event) => {
    if (!presentationReading) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("#font-scale,#code-font-scale,#dsl-font-scale")) return;
    if (
      event instanceof KeyboardEvent &&
      [SHORTCUTS.fontSizeUp, SHORTCUTS.fontSizeDown, SHORTCUTS.fontSizeReset].some((shortcut) =>
        matches(shortcut, event),
      )
    )
      return;
    presentationReading = undefined;
    mapPreparation?.abort();
    pending?.abort();
    queue();
  };
  for (const type of ["wheel", "pointerdown", "touchstart", "keydown"])
    addEventListener(type, interruptPresentation, { capture: true, passive: true, signal: lifetime.signal });
  for (const type of ["wheel", "pointerdown", "touchstart", "keydown"])
    addEventListener(type, () => mapNavigation?.abort(), {
      capture: true,
      passive: true,
      signal: lifetime.signal,
    });
  content.addEventListener(
    "focusin",
    (event) => {
      if (!committing) {
        // A native fragment jump can focus its already mounted destination
        // while that same target's reader transaction is preparing. It is
        // the requested focus, not a new reading intent. Pointer/key steering
        // still cancels the transaction, as does focus on any other element.
        if (
          navigationFocus &&
          navigationFocus.task === pending &&
          !navigationFocus.task.signal.aborted &&
          event.target instanceof HTMLElement &&
          navigationFocus.targets.has(event.target)
        ) {
          navigationFocus.accepted = event.target;
          return;
        }
        mapPreparation?.abort();
        pending?.abort();
      }
    },
    { signal: lifetime.signal },
  );
  for (const type of ["resize", "airi:reader-resume", "airi:reader-surface"])
    addEventListener(
      type,
      () => {
        presentationValue = undefined;
        if (activeReadingSurface() !== "document") {
          clearReadingPrefetch();
          mapPreparation?.abort();
          pending?.abort();
        }
        loadedFrom = -1;
        loadedTo = -1;
        queue();
      },
      { signal: lifetime.signal },
    );
  function presentation() {
    return (presentationValue ??= readPresentation());
  }
  // The article's typography and width belong to its presentation, not each
  // appended native unit. Read them once until their existing change channels
  // invalidate them; checking a retained window must not repeatedly flush CSS.
  function readPresentation() {
    const style = getComputedStyle(article!),
      root = getComputedStyle(document.documentElement);
    return JSON.stringify([
      contextOutlineLayoutKey(),
      style.width,
      style.fontFamily,
      style.fontSize,
      style.lineHeight,
      style.paddingInlineStart,
      style.paddingInlineEnd,
      style.getPropertyValue("--section-indent"),
      root.getPropertyValue("--font-scale"),
      root.getPropertyValue("--code-font-scale"),
      root.getPropertyValue("--dsl-font-scale"),
      innerHeight,
      style.getPropertyValue("--topbar-h"),
    ]);
  }
  function layoutConfiguration(profile = presentation(), fonts = fontRevision) {
    return JSON.stringify([
      document.documentElement.dataset.pageRuntime ?? "",
      profile,
      fonts,
      document.documentElement.dataset.theme ?? "",
    ]);
  }
  function sameNativeMapLayout(before: string, after: string, root: HTMLElement) {
    if (before === after) return true;
    const [beforeRuntime, beforeProfile, beforeFonts, beforeTheme] = JSON.parse(before);
    const [afterRuntime, afterProfile, afterFonts, afterTheme] = JSON.parse(after);
    if (beforeRuntime !== afterRuntime || beforeFonts !== afterFonts || beforeTheme !== afterTheme)
      return false;
    const [beforeOutline, ...beforeMetrics] = JSON.parse(beforeProfile) as [
      ContextOutlineLayoutKey,
      ...(string | number)[],
    ];
    const [afterOutline, ...afterMetrics] = JSON.parse(afterProfile) as [
      ContextOutlineLayoutKey,
      ...(string | number)[],
    ];
    if (
      beforeMetrics.length !== afterMetrics.length ||
      beforeMetrics.some((value, i) => value !== afterMetrics[i])
    )
      return false;
    // The reader needs a new placement proof after Context reflows. A retained
    // native unit without those open columns still has the same layout inputs.
    return changedContextOutlineKinds(beforeOutline, afterOutline).every(
      (kind) => !root.querySelector(openContextOutlineSelector(kind)),
    );
  }
  function measurementConfiguration(profile = presentation(), fonts = fontRevision) {
    return JSON.stringify([layoutConfiguration(profile, fonts), mapAppearanceRevision]);
  }
  let presentationKey = presentation();
  const mapAppearance = () => {
    const filtered = visibility?.filtered ? visibility.reference.root.digest : null;
    return committedAppearanceRoot || filtered ? JSON.stringify([committedAppearanceRoot, filtered]) : null;
  };
  const mapProfile = () =>
    [source.manifest.root, presentationKey, mapAppearance(), document.documentElement.dataset.theme].join(
      "/",
    );
  const mapPlacementIdentity = () => ({
    profile: mapProfile(),
    geometry: geometry.snapshot().digest,
    total: geometry.total,
  });
  function prepareMapStateTransition(
    view: Pick<Awaited<ReturnType<typeof prepare>>, "root" | "projection" | "profile" | "fontRevision">,
    reference: string | null,
    changes: import("./state/logical-state-store").LogicalStateDraft["changes"],
    appearanceRevision: number,
    signal: AbortSignal,
    geometryOnly = false,
    continuation?: MapTransitionContext,
  ): PreparedLogicalMapTransition & { settled: Promise<boolean> } {
    signal.throwIfAborted();
    mapStateTransition?.abort();
    const task = new AbortController(),
      taskSignal = AbortSignal.any([lifetime.signal, task.signal]),
      abort = () => task.abort(),
      { projection, profile: readingProfile, fontRevision: preparedFonts } = view,
      prepared: PreparedLogicalMapTransition[] = [];
    mapStateTransition = task;
    signal.addEventListener("abort", abort, { once: true });
    let nativeTree: HTMLElement | undefined = view.root,
      committed = false,
      finished = false,
      finishSettlement!: (accepted: boolean) => void;
    const settled = new Promise<boolean>((resolve) => {
      finishSettlement = resolve;
    });
    const appearanceRoot =
        geometryOnly || continuation ? committedAppearanceRoot : (state.headIdentity() ?? null),
      filtered = visibility?.filtered ? visibility.reference.root.digest : null,
      appearance = appearanceRoot || filtered ? JSON.stringify([appearanceRoot, filtered]) : null,
      profile = [
        source!.manifest.root,
        readingProfile,
        appearance,
        document.documentElement.dataset.theme,
      ].join("/"),
      targetGeometry = projection.snapshot().digest,
      current = () =>
        stateReference === reference &&
        geometry.snapshot().digest === targetGeometry &&
        mapProfile() === profile &&
        fontRevision === preparedFonts &&
        mapAppearanceRevision === appearanceRevision;
    const context: MapTransitionContext = continuation ?? {
      previous: mapPlacementIdentity(),
      reference,
      profile,
      fontRevision: preparedFonts,
      appearanceRevision,
      changes,
      geometryOnly,
      committed: false,
    };
    context.committed = false;
    mapTransitionContext = context;
    for (const event of [
      "airi:logical-state-committed",
      "airi:reader-layout",
      "airi:typography-commit",
      "airi:presentation-commit",
    ])
      addEventListener(
        event,
        () => {
          if (committed && !current()) task.abort();
        },
        { signal: taskSignal },
      );
    let mask: Promise<LogicalRange<null>> | undefined, preparedState: Promise<LogicalStateView> | undefined;
    const currentState = () => (preparedState ??= state.view(taskSignal, reference));
    const owners = [...mapAppearanceOwners],
      unknown = mapUnknownAppearance || !!visibility?.filtered,
      next = {
        get committed() {
          return committed;
        },
        geometryOnly,
        previous: context.previous,
        geometry: projection.fork(),
        profile,
        layoutConfigKey: layoutConfiguration(readingProfile, preparedFonts),
        appearanceRevision,
        inspectNativePaint(inspect: (root: HTMLElement) => void) {
          taskSignal.throwIfAborted();
          if (committed) {
            if (!current()) throw new DOMException("地图复用所属阅读状态已经退休", "AbortError");
            inspect(article!);
          } else {
            if (!nativeTree) throw new DOMException("阅读绘制事务已释放", "AbortError");
            inspect(nativeTree);
          }
        },
        stateChanges: changes,
        async *stateChangesSince(previous: LogicalStateView, readSignal: AbortSignal) {
          readSignal.throwIfAborted();
          taskSignal.throwIfAborted();
          const current = await currentState();
          yield* current.changes(previous, AbortSignal.any([readSignal, taskSignal]));
        },
        baselineAppearance: (readSignal: AbortSignal) => {
          readSignal.throwIfAborted();
          taskSignal.throwIfAborted();
          mask ??= currentState().then((draft) =>
            buildLogicalMapAppearance(source!, draft, taskSignal, { owners, unknown }),
          );
          return mask;
        },
      },
      // Each listener captures its previous pixel identity before the body
      // commits. Directory reads and optional authorization finish separately;
      // the reader never holds its prepared native window waiting for them.
      preparing = Promise.allSettled(
        [...mapTransitionPreparations].map(async (listener) => listener(next, taskSignal)),
      );
    const finish = async (publish: boolean) => {
      if (finished) return;
      finished = true;
      let accepted = false;
      try {
        const results = await preparing;
        for (const result of results) {
          if (result.status === "fulfilled") {
            if (result.value) prepared.push(result.value);
          } else if (!taskSignal.aborted && (result.reason as Error)?.name !== "AbortError")
            console.warn("地图当前区域的像素复用暂不可用", result.reason);
        }
        taskSignal.throwIfAborted();
        if (!publish || !current()) return;
        for (const result of prepared) result.validate();
        for (const result of prepared) result.commit();
        accepted = results.every((result) => result.status === "fulfilled");
      } catch (error) {
        if (!taskSignal.aborted && (error as Error)?.name !== "AbortError")
          console.warn("地图当前区域的像素复用暂不可用", error);
      } finally {
        nativeTree = undefined;
        for (const result of prepared) result.release();
        task.abort();
        if (mapStateTransition === task) {
          mapStateTransition = undefined;
          mapTransitionContext = undefined;
        }
        finishSettlement(accepted);
      }
    };
    return {
      settled,
      validate() {
        signal.throwIfAborted();
      },
      commit() {
        committed = true;
        context.committed = true;
        nativeTree = undefined;
        signal.removeEventListener("abort", abort);
        void finish(true);
      },
      release() {
        if (committed) return;
        nativeTree = undefined;
        signal.removeEventListener("abort", abort);
        task.abort();
        void finish(false);
      },
    };
  }
  function prepareMapGeometryTransition(
    view: Pick<Awaited<ReturnType<typeof prepare>>, "root" | "projection" | "profile" | "fontRevision">,
    signal: AbortSignal,
  ) {
    const continuation =
      mapTransitionContext?.committed &&
      !mapStateTransition?.signal.aborted &&
      mapTransitionContext.reference === stateReference &&
      mapTransitionContext.profile === mapProfile() &&
      mapTransitionContext.fontRevision === view.fontRevision &&
      mapTransitionContext.appearanceRevision === mapAppearanceRevision
        ? mapTransitionContext
        : undefined;
    if (
      !mapTransitionPreparations.size ||
      view.projection.snapshot().digest === geometry.snapshot().digest ||
      // A disclosure publishes its state reference just after commitView.
      // Its pending pixel context owns that completed new-state native body,
      // even while the ordinary retained-window token still names departure.
      (loadedStateReference !== stateReference && !continuation) ||
      loadedProfile !== view.profile ||
      loadedFontRevision !== view.fontRevision ||
      view.profile !== presentation() ||
      view.fontRevision !== fontRevision ||
      loadedPresentationRevision !== presentationRevision
    )
      return undefined;
    return prepareMapStateTransition(
      view,
      stateReference,
      continuation?.changes ??
        async function* (readSignal) {
          readSignal.throwIfAborted();
          yield* [];
        },
      mapAppearanceRevision,
      signal,
      continuation?.geometryOnly ?? true,
      continuation,
    );
  }
  const commitRemoteGeometry = async (
    projection: LogicalGeometry,
    signal: AbortSignal,
    validate?: () => void,
    measuredChanges?: ReadonlyMap<number, { key: string; before: number; after: number }>,
    stateCommit?: {
      anchor: { screenY: number; resolveY(): number | null };
      transition: PreparedLogicalMapTransition;
      current(): boolean;
      committed(): void;
    },
  ) => {
    const reject = (reason: string, detail?: Record<string, unknown>) => {
      if (trace)
        console.debug(
          "[reader timing] remote-map-placement",
          JSON.stringify({
            reason,
            current: geometry.snapshot().digest.slice(0, 12),
            prepared: projection.snapshot().digest.slice(0, 12),
            ...detail,
          }),
        );
      return false;
    };
    if (!committedRows.length || loadedFrom < 0 || loadedTo < 0 || loadedProfile !== presentation())
      return reject("reading-window", { rows: committedRows.length, loadedFrom, loadedTo });
    const revision = geometry.revision,
      profile = mapProfile(),
      from = loadedFrom,
      to = loadedTo,
      before = geometry.directory(),
      after = projection.directory(),
      gaps = committedGaps,
      end = Math.min(projection.total, bandStart + BAND),
      nextUnits = new Map(committedUnits.map((row) => [row.ordinal, row]));
    if (end < bandStart) return reject("band", { end, bandStart });
    // Remote corrections need not reconstruct the native reading window.
    // Keep every mounted native advance, including focused/selected support.
    // Changed prefixes only move these same boxes; they do not require another
    // hidden copy of the reading window.
    for (const run of committedRows) {
      const previous = before.range(run.from, run.to, signal)[Symbol.asyncIterator]();
      for await (const next of after.range(run.from, run.to, signal)) {
        const old = await previous.next(),
          measured = measuredChanges?.get(next.ordinal),
          measuredAdvance =
            measured &&
            !old.done &&
            measured.key === next.value.key &&
            measured.before === old.value.extent &&
            measured.after === next.extent;
        if (
          old.done ||
          old.value.ordinal !== next.ordinal ||
          (old.value.extent !== next.extent && !measuredAdvance) ||
          old.value.value.key !== next.value.key
        )
          return reject("mounted-advance", {
            previous: old.done ? null : old.value,
            next,
            mounted: nextUnits.get(next.ordinal),
          });
        const unit = nextUnits.get(next.ordinal);
        if (unit) nextUnits.set(next.ordinal, { ...unit, top: next.start, height: next.extent });
      }
      if (!(await previous.next()).done) return reject("mounted-range", { run });
    }
    const coordinate = async (flow: number) =>
        flow === source.manifest.flow!.count
          ? projection.total
          : (await projection.location(flow, signal)).top,
      heights = [];
    for (const gap of gaps) {
      const size = await clippedLogicalGap(projection, gap, { from: bandStart, to: end }, coordinate, signal);
      // An omitted zero-height gap may have acquired content. That requires
      // the ordinary preparation to create its native placeholder first.
      if ((!gap.node && size.height) || (gap.node && !article.contains(gap.node)))
        return reject("gap", { from: gap.from, to: gap.to, node: !!gap.node, size });
      heights.push(size);
    }
    signal.throwIfAborted();
    if (
      revision !== geometry.revision ||
      profile !== mapProfile() ||
      from !== loadedFrom ||
      to !== loadedTo ||
      loadedProfile !== presentation()
    )
      return reject("superseded", { revision, currentRevision: geometry.revision });
    if (stateCommit && !stateCommit.current()) return reject("state-layout");
    validate?.();
    const beforePosition = current(),
      dimensions = readerGeometry(),
      anchor =
        retainedReadingAnchor() ??
        captureReadingAnchor(
          content,
          (dimensions.content.left + dimensions.content.right) / 2,
          dimensions.top + 24,
        ),
      transition =
        stateCommit?.transition ??
        prepareMapGeometryTransition(
          { root: article, projection, profile: presentation(), fontRevision },
          signal,
        );
    try {
      geometry.commit(projection);
      for (let index = 0; index < gaps.length; index++) {
        const gap = gaps[index],
          size = heights[index];
        gap.extent = size.extent;
        gap.height = size.height;
        gap.cutBefore = size.cutBefore;
        gap.cutAfter = size.cutAfter;
        if (gap.node) gap.node.style.height = size.height + "px";
      }
      fitNativeFlowGaps(gaps, 1, measurementConfiguration());
      bandEnd = end;
      committedUnits = [...nextUnits.values()];
      loadedFrom = committedUnits.length ? Math.min(...committedUnits.map((row) => row.top)) : 0;
      loadedTo = committedUnits.length ? Math.max(...committedUnits.map((row) => row.top + row.height)) : 0;
      const readingAnchor = stateCommit?.anchor ?? anchor,
        resolved = stateCommit ? readingAnchor.resolveY() : anchor.point ? anchor.resolveY() : null;
      if (resolved !== null)
        scrollTo({ top: Math.max(0, scrollY + resolved - readingAnchor.screenY), behavior: "instant" });
      const shift = current() - beforePosition;
      scrollSample.position += shift;
      if (readingFrontier) readingFrontier.edge += shift;
      committedScrollPosition = current();
      stateCommit?.committed();
      transition?.commit();
      dispatchEvent(new Event("airi:document-scroll-range"));
      notifyReaderLayout("logical-window");
      return true;
    } finally {
      transition?.release();
    }
  };
  function queueCameraFlowGeometry() {
    if (cameraFlowQueued || !changedCameraFlows.size) return;
    cameraFlowQueued = true;
    const change = async () => {
      stateChanging++;
      try {
        while (changedCameraFlows.size) {
          lifetime.signal.throwIfAborted();
          const owners = [...changedCameraFlows];
          changedCameraFlows.clear();
          const revision = geometry.revision,
            profile = presentation(),
            fonts = fontRevision,
            branch = componentBranch,
            observations = owners.flatMap((owner) => {
              const previous = cameraFlowBoxes.get(owner),
                row = previous && committedUnits.find((row) => row.key === previous.key);
              if (
                !previous ||
                !row ||
                !article!.contains(previous.node) ||
                previous.profile !== profile ||
                previous.fonts !== fonts ||
                !virtualBoxIsMeasurable(previous.node)
              )
                return [];
              const box = measureVirtualBox(previous.node);
              // Camera scaling preserves exterior margins. Other formatting
              // changes belong to the existing presentation preparation.
              if (box.before !== previous.box.before || box.after !== previous.box.after) {
                loadedFrom = loadedTo = -1;
                return [];
              }
              const height = row.height + box.height - previous.box.height;
              return Math.abs(height - row.height) >= 1 / 64 ? [{ owner, previous, box, row, height }] : [];
            });
          if (!observations.length) continue;
          const projection = geometry.fork(),
            changes = new Map(
              observations.map(({ row, height }) => [
                row.ordinal,
                { key: row.key, before: row.height, after: height },
              ]),
            ),
            valid = () =>
              revision === geometry.revision &&
              branch === componentBranch &&
              profile === presentation() &&
              fonts === fontRevision &&
              observations.every(({ owner, previous, box }) => {
                if (cameraFlowBoxes.get(owner) !== previous || !article!.contains(previous.node))
                  return false;
                const current = measureVirtualBox(previous.node);
                return (
                  current.height === box.height &&
                  current.before === box.before &&
                  current.after === box.after
                );
              });
          let placed = false;
          try {
            // Preserve the existing row's measurement proof. A camera delta
            // is exact, but it cannot turn an earlier boundary estimate into
            // a newly observed native margin advance.
            await projection.correct(
              observations.map(({ row, height }) => ({ ordinal: row.ordinal, height })),
              lifetime.signal,
              [],
            );
            if (valid())
              placed = await commitRemoteGeometry(
                projection,
                lifetime.signal,
                () => {
                  if (!valid()) throw new DOMException("图形相机所属正文已经改变", "AbortError");
                },
                changes,
              );
          } catch (error) {
            if ((error as Error)?.name !== "AbortError") throw error;
          }
          if (placed) {
            for (const { previous, box } of observations) previous.box = box;
            checkpoint = snapshot();
          } else if (!valid() && branch === componentBranch) {
            // The same live owner can receive another zoom while its local
            // range page is being prepared. Fold those newer coordinates into
            // this one scalar write; retired/replaced owners keep their own
            // newly committed measurement instead.
            for (const { owner, previous } of observations)
              if (cameraFlowBoxes.get(owner) === previous && article!.contains(previous.node))
                changedCameraFlows.add(owner);
          } else loadedFrom = loadedTo = -1;
        }
      } finally {
        stateChanging--;
        notifyReadingLane();
        cameraFlowQueued = false;
        queue();
      }
    };
    const task = stateWrites.then(change, change);
    stateWrites = task.then(
      () => {},
      (error) => {
        if (!lifetime.signal.aborted) console.error("图形相机正文位置更新失败", error);
      },
    );
  }
  addEventListener(
    "airi:presentation-commit",
    (event) => {
      const detail = (event as CustomEvent<FigurePresentation>).detail,
        figure = detail?.root?.closest<HTMLElement>("[data-diagram]"),
        owner = figure?.dataset.logicalNode;
      if (
        committing ||
        detail?.kind !== "view" ||
        !detail.flowChanged ||
        !figure ||
        !owner ||
        !article!.contains(figure) ||
        cameraFlowBoxes.get(owner)?.figure !== figure
      )
        return;
      changedCameraFlows.add(owner);
      queueCameraFlowGeometry();
    },
    { signal: lifetime.signal },
  );
  const commitMapGeometry = async (
    projection: LogicalGeometry,
    signal: AbortSignal,
    validate?: () => void,
  ) => {
    signal.throwIfAborted();
    if (projection.snapshot().digest === geometry.snapshot().digest) {
      validate?.();
      geometry.commit(projection);
      return;
    }
    if (await commitRemoteGeometry(projection, signal, validate)) return;
    const dimensions = readerGeometry(),
      reading =
        retainedReadingAnchor() ??
        captureReadingAnchor(
          content,
          (dimensions.content.left + dimensions.content.right) / 2,
          dimensions.top + 24,
        ),
      location = reading.point ? await source.location(reading.point.owner, signal) : null,
      before = location
        ? await geometry.location(location.from, signal)
        : await geometry.at(current() - pageStart, signal),
      mapped = before && (await projection.location(before.from, signal)),
      inputPosition = current(),
      position =
        mapped && before ? pageStart + mapped.top + inputPosition - pageStart - before.top : inputPosition;
    let view: Awaited<ReturnType<typeof prepare>> | undefined;
    try {
      // This is a coordinate correction at the same reading state, not a
      // navigation that retires the visited neighbourhood. The forced anchor
      // keeps the read point; retain the same mounted units as ordinary scroll
      // while their positions are rebuilt in the corrected geometry.
      const retained =
        loadedProfile === presentation() && loadedFontRevision === fontRevision
          ? retainedWindowRanges(current())
          : [];
      view = await prepare(
        position,
        signal,
        location ?? undefined,
        projection,
        undefined,
        undefined,
        retained,
        undefined,
        false,
        [],
        undefined,
        undefined,
        visibility,
        false,
        true,
      );
      validate?.();
      view.inputPosition = inputPosition;
      commitView(view, signal);
      view = undefined;
      requestAnimationFrame(() => setTimeout(queue, 0));
    } finally {
      view?.components.release();
      view?.sandbox.dispose();
    }
  };
  async function mergeMapObservations(
    view: Awaited<ReturnType<typeof prepare>>,
    baseline: LogicalGeometry,
    signal: AbortSignal,
  ) {
    const revision = geometry.revision,
      projection = geometry.fork(),
      proof = projection.measurement(),
      originalProof = baseline.measurement();
    // The usual idle capture already owns exactly this base. Its prepared
    // projection is the same finite observation patch, so do not replay it.
    if (
      projection.snapshot().digest === baseline.snapshot().digest &&
      proof?.configuration === originalProof?.configuration &&
      proof?.unknown.digest === originalProof?.unknown.digest &&
      proof?.mask?.digest === originalProof?.mask?.digest
    )
      return { projection: view.projection, revision };
    const configuration = measurementConfiguration(view.profile, view.fontRevision),
      uncertaintyOf = (candidate: LogicalGeometry) => {
        const proof = candidate.measurement(),
          root = proof?.configuration === configuration ? proof.unknown : proof?.mask;
        return root
          ? new LogicalRange<null>(root, document.baseURI, undefined, null, readLogicalStatePage<null>)
          : undefined;
      },
      unknown = uncertaintyOf(projection),
      originalUnknown = uncertaintyOf(baseline),
      ordinals = [...view.selected.keys()].sort((left, right) => left - right),
      runs: { from: number; to: number }[] = [];
    for (const ordinal of ordinals) {
      const previous = runs.at(-1);
      if (previous?.to === ordinal) previous.to++;
      else runs.push({ from: ordinal, to: ordinal + 1 });
    }
    const read = async <T>(range: LogicalRange<T>) => {
      const rows = new Map<number, { value: T; extent: number }>();
      for (const run of runs)
        for await (const row of range.range(run.from, run.to, signal)) rows.set(row.ordinal, row);
      return rows;
    };
    const [before, current, uncertainty, originalUncertainty] = await Promise.all([
      read(baseline.directory()),
      read(projection.directory()),
      unknown ? read(unknown) : undefined,
      originalUnknown ? read(originalUnknown) : undefined,
    ]);
    const changes: { ordinal: number; height: number }[] = [],
      measured: number[] = [],
      uncertain: number[] = [];
    for (const [ordinal, row] of view.selected) {
      const original = before.get(ordinal)!,
        placed = current.get(ordinal)!,
        observation = view.observations?.get(ordinal),
        height = observation?.height ?? row.height,
        exact = uncertainty?.get(ordinal)?.extent === 0,
        originalExact = originalUncertainty?.get(ordinal)?.extent === 0,
        newer = placed.extent !== original.extent || (exact && !originalExact);
      if (
        original.value.key !== row.key ||
        placed.value.key !== row.key ||
        // Boundary support can retain an earlier placement while another
        // window measures it. Only this tree's actual observations may
        // contradict a newer height; an unmeasured estimate has no authority
        // to revoke completed native pixels inside the requested range.
        (observation && newer && placed.extent !== height)
      ) {
        if (trace)
          console.debug(
            "[reader timing] remote-map-observation",
            JSON.stringify({
              ordinal,
              key: row.key,
              before: original.extent,
              current: placed.extent,
              height,
              exact,
            }),
          );
        throw new DOMException("地图原生范围已有不同的阅读测量", "AbortError");
      }
      if (!observation || (exact && !observation.exact)) continue;
      if (placed.extent !== height) changes.push({ ordinal, height });
      if (observation.exact) measured.push(ordinal);
      // A boundary lower bound cannot revoke a newer complete observation.
      else if (!exact) uncertain.push(ordinal);
    }
    if (changes.length || measured.length || uncertain.length)
      await projection.correct(changes, signal, measured, configuration, uncertain);
    return { projection, revision };
  }
  function prepareMapFragment(
    requested: LogicalMapRow,
    signal: AbortSignal,
    staged: LogicalGeometry,
    through?: number,
  ): Promise<void>;
  function prepareMapFragment(
    requested: LogicalMapRow,
    signal: AbortSignal,
    staged?: undefined,
    through?: number,
    range?: LogicalDocumentInterval,
    inspectNativePaint?: InspectLogicalNativePaint,
  ): Promise<PreparedLogicalMapFragment>;
  async function prepareMapFragment(
    requested: LogicalMapRow,
    signal: AbortSignal,
    staged?: LogicalGeometry,
    through = requested.group,
    range?: LogicalDocumentInterval,
    inspectNativePaint?: InspectLogicalNativePaint,
  ): Promise<void | PreparedLogicalMapFragment> {
    signal.throwIfAborted();
    // Source interaction owns this lane. A map may use idle native layout,
    // but its cold work cannot replace an in-flight scroll or navigation.
    if (mapLaneBlocked()) throw new DOMException("正文正在准备阅读位置", "AbortError");
    const task = new ReaderTask("map"),
      abort = () => task.abort();
    mapPreparation?.abort();
    mapPreparation = task;
    signal.addEventListener("abort", abort, { once: true });
    lifetime.signal.addEventListener("abort", abort, { once: true });
    // Actual reading preparation, state and presentation changes preempt this
    // task. Input within an already mounted window does not consume its native
    // lane and must not repeatedly discard a map region nearing completion.
    let view: Awaited<ReturnType<typeof prepare>> | undefined,
      repaired = false;
    try {
      const captureProfile = mapProfile(),
        captureAppearance = mapAppearanceRevision,
        stateView = await state.view(task.signal, stateReference),
        layout = geometry.source.layout!,
        rangeFirst = range ? await layout.locate(range.from, task.signal) : undefined,
        rangeLast = range ? await layout.locate(range.to - 1, task.signal) : undefined,
        rangeRow = async (projection = staged ?? geometry) => {
          const first = await projection.location(rangeFirst!.value.from, task.signal),
            last = await projection.location(rangeLast!.value.from, task.signal);
          return {
            group: Math.floor(rangeFirst!.ordinal / LOGICAL_MAP_ROWS),
            from: first.from,
            to: last.to,
            top: first.top,
            height: last.top + last.height - first.top,
          };
        },
        row = range ? await rangeRow() : await (staged ?? geometry).mapRow(requested.group, task.signal);
      if (!row) throw new DOMException("地图范围已折叠", "AbortError");
      let last = row;
      for (let group = range ? row.group : through; group > row.group; group--) {
        const candidate = await (staged ?? geometry).mapRow(group, task.signal);
        if (candidate) {
          last = candidate;
          break;
        }
      }
      // Measurement, sparse repair and painting must retain the same native
      // ancestor/margin context. A single-group paint can otherwise change a
      // paragraph's advance after the four-group measurement already settled.
      // Keep this bounded preparation window while clipping only row..last.
      const firstGroup = range ? row.group : Math.floor(row.group / 4) * 4,
        endGroup = range
          ? row.group + 1
          : Math.min(
              Math.ceil(geometry.source.layout!.root.count / LOGICAL_MAP_ROWS),
              Math.ceil((last.group + 1) / 4) * 4,
            );
      let nativeFirst = row,
        nativeLast = last;
      for (let group = firstGroup; group < row.group; group++) {
        const candidate = await (staged ?? geometry).mapRow(group, task.signal);
        if (candidate) {
          nativeFirst = candidate;
          break;
        }
      }
      for (let group = endGroup - 1; group > last.group; group--) {
        const candidate = await (staged ?? geometry).mapRow(group, task.signal);
        if (candidate) {
          nativeLast = candidate;
          break;
        }
      }
      const projection = (staged ?? geometry).fork(),
        baseline = projection.fork(),
        firstOrdinal = rangeFirst?.ordinal ?? nativeFirst.group * LOGICAL_MAP_ROWS,
        endOrdinal = rangeLast
          ? rangeLast.ordinal + 1
          : Math.min(layout.root.count, (nativeLast.group + 1) * LOGICAL_MAP_ROWS),
        firstLayout = await layout.get(firstOrdinal, task.signal),
        lastLayout = await layout.get(endOrdinal - 1, task.signal),
        firstPosition = await projection.locationOf(source!, firstOrdinal, firstLayout, task.signal),
        lastPosition = await projection.locationOf(source!, endOrdinal - 1, lastLayout, task.signal);
      let previousLayout = firstOrdinal ? await layout.get(firstOrdinal - 1, task.signal) : undefined,
        followingLayout =
          endOrdinal < layout.root.count ? await layout.get(endOrdinal, task.signal) : undefined;
      // Whitespace is a source record but supplies no following native box.
      // Keep every intervening record and extend support to the nearest
      // advancing neighbour, so the edge row can observe its real margin strut.
      if (previousLayout)
        for await (const neighbour of projection.between(0, firstPosition.top, task.signal, true)) {
          if (neighbour.ordinal >= firstOrdinal || neighbour.height <= 0 || neighbour.ignored) continue;
          previousLayout = neighbour;
          break;
        }
      if (followingLayout)
        for await (const neighbour of projection.between(
          lastPosition.top + lastPosition.height,
          projection.total,
          task.signal,
        )) {
          if (neighbour.ordinal < endOrdinal || neighbour.height <= 0 || neighbour.ignored) continue;
          followingLayout = neighbour;
          break;
        }
      const previous = previousLayout
          ? await projection.location(previousLayout.from, task.signal)
          : undefined,
        following = followingLayout
          ? await projection.location(followingLayout.from, task.signal)
          : undefined;
      // Ordinal checks above keep the support outside the requested source
      // interval even when estimated pixel boundaries meet after rounding.
      // Coordinates place this complete source support, including zero rows.
      view = await prepare(
        pageStart + nativeFirst.top,
        task.signal,
        undefined,
        projection,
        { read: stateView.read },
        {
          from: previous?.top ?? nativeFirst.top,
          to: following ? following.top + following.height : nativeLast.top + nativeLast.height,
          measure: { from: firstLayout.from, to: lastLayout.to },
          support: {
            from: previousLayout?.from ?? firstLayout.from,
            to: followingLayout?.to ?? lastLayout.to,
          },
          checkpoint: () => waitForMapReadingTurn(task.signal),
        },
      );
      await waitForMapReadingTurn(task.signal);
      task.signal.throwIfAborted();
      if (staged && view.revision !== geometry.revision)
        throw new DOMException("阅读排版已经改变", "AbortError");
      const validateCapture = () => {
        if (
          mapProfile() !== captureProfile ||
          mapAppearanceRevision !== captureAppearance ||
          view!.profile !== presentation() ||
          view!.fontRevision !== fontRevision ||
          view!.fontSettlement?.unchanged() === false
        )
          throw new DOMException("绘制范围的阅读状态已经改变", "AbortError");
      };
      validateCapture();
      const publication = staged
        ? { projection: view.projection, revision: geometry.revision }
        : await mergeMapObservations(view, baseline, task.signal);
      validateCapture();
      if (
        publication.projection.snapshot().digest !== (staged ?? geometry).snapshot().digest ||
        publication.projection.measurement()?.unknown.digest !==
          (staged ?? geometry).measurement()?.unknown.digest
      ) {
        // Publish remote coordinates only when the mounted native boxes stay
        // unchanged. Capturing pixels never rebuilds the foreground window;
        // the fragment retains its own measured geometry when publication waits.
        if (staged) staged.commit(view.projection);
        else if (publication.revision === geometry.revision) {
          const measured = new Map<number, { key: string; before: number; after: number }>(),
            mounted: { key: string; node: HTMLElement; box: VirtualBox; width: number }[] = [],
            reference = stateReference,
            branch = presentationRevision,
            sameBox = (left: VirtualBox, right: VirtualBox) =>
              (["height", "before", "after"] as const).every(
                (key) => Math.abs(left[key] - right[key]) < 1 / 64,
              );
          // Mounting a complete owner does not certify its estimated advance.
          // A map window can see its real successor while the reader ends at
          // that owner. Transfer that exact boundary observation only when the
          // same complete native box is already present in the reader; an
          // established reading measurement keeps its original authority.
          if (
            loadedStateReference === reference &&
            loadedProfile === view.profile &&
            loadedFontRevision === view.fontRevision &&
            loadedPresentationRevision === branch
          )
            for (const row of committedUnits) {
              const observation = view.observations?.get(row.ordinal);
              if (
                !row.ordinary ||
                !observation?.exact ||
                observation.key !== row.key ||
                observation.height === row.height ||
                !windowHost.hasComplete(row.key)
              )
                continue;
              const precision = await geometry.precision(
                row.from,
                row.to,
                measurementConfiguration(view.profile, view.fontRevision),
                task.signal,
              );
              if (precision.localExact) continue;
              const node = windowHost.node(row.key),
                prepared = view.root.querySelector<HTMLElement>(`[data-logical-node="${row.key}"]`);
              if (
                !(node instanceof HTMLElement) ||
                !article!.contains(node) ||
                !prepared ||
                !virtualBoxIsMeasurable(node)
              )
                continue;
              const box = measureVirtualBox(node),
                width = node.getBoundingClientRect().width;
              if (
                !sameBox(box, measureVirtualBox(prepared)) ||
                Math.abs(width - prepared.getBoundingClientRect().width) >= 1 / 64
              )
                continue;
              mounted.push({ key: row.key, node, box, width });
              measured.set(row.ordinal, { key: row.key, before: row.height, after: observation.height });
            }
          const validatePublication = () => {
            validateCapture();
            if (publication.revision !== geometry.revision)
              throw new DOMException("地图测量所属的阅读几何已经改变", "AbortError");
            if (
              mounted.length &&
              (stateReference !== reference ||
                loadedStateReference !== reference ||
                presentationRevision !== branch ||
                mounted.some(
                  ({ key, node, box, width }) =>
                    windowHost.node(key) !== node ||
                    !windowHost.hasComplete(key) ||
                    !article!.contains(node) ||
                    !sameBox(box, measureVirtualBox(node)) ||
                    Math.abs(width - node.getBoundingClientRect().width) >= 1 / 64,
                ))
            )
              throw new DOMException("地图测量所属的原生正文已经改变", "AbortError");
          };
          validatePublication();
          repaired = await commitRemoteGeometry(
            publication.projection,
            task.signal,
            validatePublication,
            measured,
          );
        }
      }
      // Measurement consumes only the prepared geometry and observation root.
      // Its ordinary native window is released by finally; do not walk every
      // source/geometry path again to build a paint receipt or preview tree
      // that this caller would immediately discard.
      if (staged) return;
      const drawingGeometry = view.projection.fork(),
        chunk = range
          ? await rangeRow(drawingGeometry)
          : await drawingGeometry.mapRow(row.group, task.signal);
      if (!chunk) throw new DOMException("地图范围已折叠", "AbortError");
      const final =
        range || last.group === row.group ? chunk : await drawingGeometry.mapRow(last.group, task.signal);
      if (!final) throw new DOMException("地图范围已折叠", "AbortError");
      const height = final.top + final.height - chunk.top;
      const first = await drawingGeometry.location(chunk.from, task.signal),
        node = view.root.querySelector<HTMLElement>(`[data-logical-node="${first.key}"]`);
      if (!node) throw Error("地图排版范围缺少原生起点");
      const configuration = measurementConfiguration(),
        drawingRows: LogicalLayoutRow[] = [],
        drawingBatch: Promise<LogicalLayoutRow>[] = [];
      for (const row of view.selected.values()) {
        drawingBatch.push(drawingGeometry.locationOf(source!, row.ordinal, row, task.signal));
        if (drawingBatch.length === LOGICAL_MAP_ROWS) {
          drawingRows.push(...(await Promise.all(drawingBatch)));
          drawingBatch.length = 0;
        }
      }
      if (drawingBatch.length) drawingRows.push(...(await Promise.all(drawingBatch)));
      const precision = await drawingGeometry.precision(chunk.from, final.to, configuration, task.signal),
        paint = logicalPaintInputs({
          source: geometry.source,
          range: { from: chunk.from, to: final.to },
          top: chunk.top,
          origin: first.key,
          rows: drawingRows,
          nodes: view.sourceNodes,
          nativeEmptyText: view.nativeEmptyText,
          element: node,
          root: view.root,
          precision,
        });
      if (trace && !precision.localExact) {
        const measurement = drawingGeometry.measurement(),
          samples = [];
        if (measurement) {
          const unknown = new LogicalRange<null>(
              measurement.unknown,
              document.baseURI,
              undefined,
              null,
              readLogicalStatePage<null>,
            ),
            start = (await source!.layout!.locate(chunk.from, task.signal)).ordinal,
            end = (await source!.layout!.locate(final.to - 1, task.signal)).ordinal + 1,
            from = await unknown.prefix(start, task.signal),
            to = await unknown.prefix(end, task.signal);
          for await (const item of unknown.byExtent(from, to, task.signal)) {
            if (item.ordinal < start || item.ordinal >= end || !item.extent) continue;
            const layout = await source!.layout!.get(item.ordinal, task.signal),
              row = await drawingGeometry.location(layout.from, task.signal),
              binding = view.traceBindings?.get(row.key),
              parent = binding?.parentElement;
            samples.push({
              ordinal: item.ordinal,
              key: row.key,
              from: row.from,
              to: row.to,
              height: row.height,
              ignored: row.ignored === true,
              model: view.sourceNodes.has(row.key),
              binding: binding?.nodeType ?? null,
              tag: binding instanceof Element ? binding.localName : null,
              textLength: binding instanceof Text ? binding.length : null,
              parent: parent?.localName ?? null,
              attached: !!binding && view.root.contains(binding),
              hidden: !!parent?.closest("[hidden],details:not([open]) > :not(summary)"),
            });
            if (samples.length === 8) break;
          }
        }
        console.debug(
          "[map cold]",
          JSON.stringify({
            phase: "paint-precision",
            range: { from: chunk.from, to: final.to },
            configurationMatches: measurement?.configuration === configuration,
            precision,
            samples,
          }),
        );
      }
      task.signal.throwIfAborted();
      if (
        mapProfile() !== captureProfile ||
        mapAppearanceRevision !== captureAppearance ||
        measurementConfiguration() !== configuration
      )
        throw new DOMException("绘制范围的准备已经改变", "AbortError");
      await waitForMapReadingTurn(task.signal);
      await inspectNativePaint?.(view.root, paint, task.signal);
      task.signal.throwIfAborted();
      if (
        mapProfile() !== captureProfile ||
        mapAppearanceRevision !== captureAppearance ||
        measurementConfiguration() !== configuration
      )
        throw new DOMException("绘制范围的取证已经改变", "AbortError");
      const offset = node.getBoundingClientRect().top - view.root.getBoundingClientRect().top,
        root = view.root,
        host = document.createElement("div");
      host.dataset.readingRenderSandbox = "";
      host.inert = true;
      host.ariaHidden = "true";
      host.style.cssText = `position:absolute;left:0;width:100%;height:${height}px;overflow:clip;contain:layout style;pointer-events:none`;
      root.style.position = "relative";
      root.style.top = -offset + "px";
      root.style.width = "100%";
      root.style.margin = "0";
      stripMinimapPreviewMetadata(root);
      projectCodeViews(root);
      namespaceMirror(root);
      host.append(root);
      const nativeRange = {
          from: previousLayout?.from ?? firstLayout.from,
          to: followingLayout?.to ?? lastLayout.to,
        },
        nativeOrdinals = {
          from: previous?.ordinal ?? firstOrdinal,
          to: following ? following.ordinal + 1 : endOrdinal,
        },
        gaps = view.gaps,
        paths = view.paths,
        sourceWidth = article!.getBoundingClientRect().width,
        sourceVisibility = visibility?.identity,
        boundary = drawingRows
          .filter((candidate) => candidate.from >= final.to && candidate.height > 0 && !candidate.ignored)
          .sort((left, right) => left.ordinal - right.ordinal)
          .map((candidate) => root.querySelector<HTMLElement>(`[data-logical-node="${candidate.key}"]`))
          .find((candidate) => candidate !== null);
      const nativeSupports: { from: number; to: number }[] = [];
      for (const scope of [
        nativeOrdinals,
        ...drawingRows.map(({ ordinal }) => ({ from: ordinal, to: ordinal + 1 })),
      ].sort((left, right) => left.from - right.from)) {
        const previous = nativeSupports.at(-1);
        if (previous && scope.from <= previous.to) previous.to = Math.max(previous.to, scope.to);
        else nativeSupports.push({ ...scope });
      }
      let retired = false;
      const viewProjections = new Map<
        string,
        {
          figure: HTMLElement;
          layoutRevision?: number;
          sync: (changed?: HTMLElement) => boolean;
        }
      >();
      const fragment: PreparedLogicalMapFragment = {
        element: host,
        content: root,
        top: chunk.top,
        geometry: drawingGeometry.directory(),
        profile: captureProfile,
        layoutConfigKey: layoutConfiguration(view.profile, view.fontRevision),
        appearanceRevision: captureAppearance,
        fontSettlement: view.fontSettlement,
        stateView,
        paths: view.paths,
        height,
        origin: 0,
        paint,
        syncView(changed) {
          if (retired) return false;
          if (!changed)
            return [...viewProjections.values()].every(
              (projection) => !projection.figure.isConnected || projection.sync(),
            );
          const key = changed.dataset.logicalNode,
            code = changed.matches("pre,[data-review-diff]"),
            presentation = figurePresentation(changed);
          if (!key || (!code && !presentation) || !article!.contains(changed)) return false;
          const mirror = root.querySelector<HTMLElement>(`[data-logical-node="${key}"]`);
          if (!mirror?.matches(code ? "pre,[data-review-diff]" : "[data-diagram],[data-figure]"))
            return false;
          let projection = viewProjections.get(key);
          if (projection?.figure === changed && projection.layoutRevision !== presentation?.layoutRevision)
            return false;
          if (!projection || projection.figure !== changed) {
            // A newly mounted source can bind only to this same committed
            // native layout. Existing bindings follow view-only commits; a
            // new layout/input generation needs its own bounded preparation.
            if (
              fragment.profile !== mapProfile() ||
              fragment.layoutConfigKey !== layoutConfiguration() ||
              fragment.appearanceRevision !== mapAppearanceRevision
            )
              return false;
            projection = {
              figure: changed,
              layoutRevision: presentation?.layoutRevision,
              sync: captureMinimapFigureProjection(changed)(mirror, () => {
                fragment.viewFlowChanged = true;
              }),
            };
            viewProjections.set(key, projection);
          }
          return projection.sync(changed);
        },
        prepareNative:
          typeof __AIRI_MINIMAP_BUILD__ !== "undefined" && __AIRI_MINIMAP_BUILD__
            ? async () => null
            : async (draft, signal) => {
                signal.throwIfAborted();
                const started = performance.now();
                if (
                  retired ||
                  sourceVisibility !== visibility?.identity ||
                  !sameNativeMapLayout(fragment.layoutConfigKey, draft.layoutConfigKey, root) ||
                  fragment.appearanceRevision !== draft.appearanceRevision ||
                  fragment.fontSettlement?.unchanged() === false
                )
                  return null;
                const nextState = draft.stateView,
                  foldUpdates = new Map<HTMLElement, Fold>();
                // Native disclosure changes can reflow the complete content already
                // held by this unit. Opening an omitted body still needs preparation.
                // Programmatic components keep their own preparation path.
                for await (const change of nextState.changes(fragment.stateView, signal)) {
                  // The component owner explicitly certifies these persisted cameras
                  // as its authored view. Recording that reading position does not
                  // change the native picture, matching the reader's appearance key.
                  if (
                    (change.before === undefined || isBaselineDiagramView(change.key, change.before)) &&
                    (change.after === undefined || isBaselineDiagramView(change.key, change.after))
                  )
                    continue;
                  const owner = logicalMapStateOwner(change.key);
                  if (!owner) return null;
                  const model = /^[a-f0-9]{64}$/u.test(owner.owner)
                    ? await source!.node(owner.owner, signal, paths)
                    : await source!.resolve(owner.owner, signal);
                  if (!model) return null;
                  const interval = await source!.position(model, signal, paths);
                  if (interval.from >= nativeRange.to || interval.to <= nativeRange.from) continue;
                  if (
                    owner.kind === "diagram-view" ||
                    owner.kind === "analytic-view" ||
                    owner.kind === "code-view"
                  ) {
                    const figure = article!.querySelector<HTMLElement>(`[data-logical-node="${model.key}"]`);
                    // The mounted renderer owns this current view independently of
                    // the durable state's head. A later scalar write must not retire
                    // a newer visible camera or code layout.
                    if (!figure || !fragment.syncView(figure)) return null;
                    continue;
                  }
                  if (owner.kind !== "fold") return null;
                  const fold = root.querySelector<HTMLElement>(`[data-logical-node="${model.key}"]`);
                  if (!fold?.matches("details,[data-section-body],[data-context-body]")) return null;
                  let value = change.after as Fold | undefined;
                  if (!value) {
                    const attributes = await source!.attributes(model, signal);
                    value = {
                      hidden: attributes.some((attribute) => attribute.name === "hidden"),
                      ...(model.tag === "details"
                        ? { open: attributes.some((attribute) => attribute.name === "open") }
                        : {}),
                    };
                  }
                  if (value.sources !== (change.before as Fold | undefined)?.sources) return null;
                  const opening =
                    (!value.hidden && fold.hidden) ||
                    (fold instanceof HTMLDetailsElement && !fold.open && value.open === true);
                  if (
                    opening &&
                    (interval.from < nativeRange.from ||
                      interval.to > nativeRange.to ||
                      gaps.some((gap) => gap.from < interval.to && gap.to > interval.from))
                  )
                    return null;
                  foldUpdates.set(fold, value);
                }
                const stateReady = performance.now();
                return {
                  async place(projection, signal) {
                    signal.throwIfAborted();
                    type GapPlacement = Awaited<ReturnType<typeof clippedLogicalGap>> & { gap: FlowGap };
                    const preserve = (top = fragment.top, updates?: readonly GapPlacement[]) => ({
                      validate: () =>
                        !signal.aborted &&
                        !retired &&
                        sourceVisibility === visibility?.identity &&
                        draft.layoutConfigKey === layoutConfiguration() &&
                        draft.appearanceRevision === mapAppearanceRevision &&
                        fragment.fontSettlement?.unchanged() !== false &&
                        !fragment.viewFlowChanged,
                      attach() {},
                      measure: () => true,
                      restore(profile?: string) {
                        if (!profile) return;
                        // Full extents and clipping distances remain current
                        // placement facts. Keep the actually presented heights
                        // as the precision baseline until a real reflow; tiny
                        // changes must not accumulate behind unchanged DOM.
                        if (updates)
                          for (const placement of updates) {
                            placement.gap.extent = placement.extent;
                            placement.gap.cutBefore = placement.cutBefore;
                            placement.gap.cutAfter = placement.cutAfter;
                          }
                        fragment.top = top;
                        fragment.geometry = projection.directory();
                        fragment.profile = profile;
                        fragment.layoutConfigKey = draft.layoutConfigKey;
                        fragment.stateView = nextState;
                        if (trace)
                          console.debug(
                            "[map native]",
                            JSON.stringify({
                              phase: "reconcile",
                              from: nativeRange.from,
                              to: nativeRange.to,
                              reflow: false,
                              stateMs: stateReady - started,
                              totalMs: performance.now() - started,
                              committed: true,
                            }),
                          );
                      },
                    });
                    // The complete-root equality remains the cheapest sufficient
                    // proof. A changed root below is compared at the native window's
                    // actual rows, support and already-clipped ancestor gaps.
                    if (
                      !foldUpdates.size &&
                      !fragment.viewFlowChanged &&
                      fragment.geometry.root.digest === projection.snapshot().digest
                    )
                      return preserve();
                    const placementStarted = performance.now(),
                      nextFirst = await projection.mapRow(row.group, signal),
                      nextLast = await projection.mapRow(last.group, signal);
                    if (!nextFirst || !nextLast) return null;
                    const nextHeight = nextLast.top + nextLast.height - nextFirst.top;
                    if (!boundary && Math.abs(nextHeight - fragment.height) >= 1 / 64) return null;
                    const nextAnchor = await projection.location(nextFirst.from, signal),
                      anchorNode = root.querySelector<HTMLElement>(`[data-logical-node="${nextAnchor.key}"]`);
                    if (!anchorNode) return null;
                    const rowsReady = performance.now();
                    const start = Math.max(0, Math.min(nextFirst.top - BAND / 2, projection.total - BAND)),
                      end = Math.min(projection.total, start + BAND),
                      coordinate = async (point: number) =>
                        point === source!.manifest.flow!.count
                          ? projection.total
                          : (await projection.location(point, signal)).top,
                      planned: GapPlacement[] = [];
                    for (const gap of gaps) {
                      const value = await clippedLogicalGap(
                        projection,
                        gap,
                        { from: start, to: end },
                        coordinate,
                        signal,
                      );
                      if (!gap.node && value.height > 0) return null;
                      planned.push({ gap, ...value });
                    }
                    const gapsReady = performance.now();
                    const gapChange = planned.find(
                      ({ gap, height, cutBefore, cutAfter }) =>
                        Math.abs(gap.height - height) >= 1 / 64 ||
                        Boolean(gap.cutBefore) !== Boolean(cutBefore) ||
                        Boolean(gap.cutAfter) !== Boolean(cutAfter),
                    );
                    const previousGap = gapChange
                      ? [
                          gapChange.gap.height,
                          gapChange.gap.extent,
                          gapChange.gap.cutBefore ?? 0,
                          gapChange.gap.cutAfter ?? 0,
                        ]
                      : undefined;
                    const reflowReason = foldUpdates.size
                      ? "fold"
                      : fragment.viewFlowChanged
                        ? "view"
                        : Math.abs(nextHeight - fragment.height) >= 1 / 64
                          ? "height"
                          : gapChange
                            ? "gaps"
                            : "local-rows";
                    let unchanged =
                      !foldUpdates.size &&
                      !fragment.viewFlowChanged &&
                      Math.abs(nextHeight - fragment.height) < 1 / 64 &&
                      !gapChange;
                    if (unchanged) {
                      const before = fragment.geometry,
                        after = projection.directory();
                      for (const scope of nativeSupports)
                        if (!(await sameNativeGeometryRows(before, after, scope.from, scope.to, signal))) {
                          unchanged = false;
                          break;
                        }
                    }
                    if (unchanged) return preserve(nextFirst.top, planned);

                    let placement: Comment | null = null,
                      previousStyle = "",
                      attached = false,
                      measured = false,
                      inPlace = false,
                      nativeScale = 1,
                      nextOffset = 0,
                      foldsReady = 0;
                    return {
                      validate() {
                        if (
                          signal.aborted ||
                          retired ||
                          sourceVisibility !== visibility?.identity ||
                          draft.layoutConfigKey !== layoutConfiguration() ||
                          draft.appearanceRevision !== mapAppearanceRevision ||
                          fragment.fontSettlement?.unchanged() === false
                        )
                          return false;
                        const plane = host.parentElement;
                        inPlace = false;
                        nativeScale = 1;
                        if (plane?.isConnected && plane.hasAttribute("data-minimap-plane")) {
                          const style = getComputedStyle(plane),
                            transform = new DOMMatrixReadOnly(plane.style.transform || undefined);
                          // The runtime's plane applies only camera scale/translation.
                          // Its live trees already have the real source width; native
                          // reflow can stay there and measured distances undo scale.
                          inPlace =
                            transform.is2D &&
                            transform.b === 0 &&
                            transform.c === 0 &&
                            transform.d > 0 &&
                            Math.abs(parseFloat(style.width) - sourceWidth) < 1 / 64;
                          if (inPlace) nativeScale = transform.d;
                        }
                        return true;
                      },
                      attach(stage) {
                        signal.throwIfAborted();
                        // Every sibling can enter this same layout batch. Keep its
                        // exact original slot, not a pointer to another moved host.
                        placement =
                          !inPlace && host.parentNode ? document.createComment("native-map-reflow") : null;
                        if (placement) host.replaceWith(placement);
                        previousStyle = host.style.cssText;
                        // The immutable state diff already identifies every changed native
                        // fold. Re-reading all controls in every retained unit serializes
                        // unrelated state-directory work before a local disclosure can paint.
                        for (const [body, value] of foldUpdates) {
                          body.hidden = value.hidden;
                          if (body instanceof HTMLDetailsElement && value.open !== undefined)
                            body.open = value.open;
                          if (body.hasAttribute("data-section-body")) syncSectionFoldControls(body);
                          for (const control of root.querySelectorAll<HTMLElement>(
                            `[aria-controls="${CSS.escape(body.id)}"][data-section-toggle],[aria-controls="${CSS.escape(body.id)}"][data-context-collapse]`,
                          ))
                            control.setAttribute(
                              "aria-expanded",
                              String(!body.hidden && !(body instanceof HTMLDetailsElement && !body.open)),
                            );
                        }

                        if (!inPlace) {
                          host.style.width = sourceWidth + "px";
                          host.style.left = "-100000px";
                          host.style.visibility = "hidden";
                          host.style.removeProperty("content-visibility");
                          stage.append(host);
                        }
                        for (const { gap, height, extent, cutBefore, cutAfter } of planned) {
                          if (gap.node) gap.node.style.height = height + "px";
                          gap.height = height;
                          gap.extent = extent;
                          gap.cutBefore = cutBefore;
                          gap.cutAfter = cutAfter;
                        }
                        fitNativeFlowGaps(gaps, nativeScale, measurementConfiguration());
                        attached = true;
                        foldsReady = performance.now();
                      },
                      measure() {
                        if (!attached || retired) return false;
                        const anchor = anchorNode.getBoundingClientRect();
                        nextOffset = (anchor.top - root.getBoundingClientRect().top) / nativeScale;
                        measured =
                          !boundary ||
                          Math.abs(
                            (boundary.getBoundingClientRect().top - anchor.top) / nativeScale - nextHeight,
                          ) <
                            1 / 64;
                        return measured;
                      },
                      restore(profile) {
                        if (!attached) return;
                        if (profile && measured) {
                          root.style.top = -nextOffset + "px";
                          fragment.top = nextFirst.top;
                          fragment.height = nextHeight;
                          fragment.profile = profile;
                          fragment.layoutConfigKey = draft.layoutConfigKey;
                          fragment.geometry = projection.directory();
                          fragment.stateView = nextState;
                        }
                        if (!inPlace) host.style.cssText = previousStyle;
                        host.style.height = fragment.height + "px";
                        if (placement) placement.replaceWith(host);
                        else if (!inPlace) host.remove();
                        placement = null;
                        attached = false;
                        if (trace)
                          console.debug(
                            "[map native]",
                            JSON.stringify({
                              phase: "reconcile",
                              from: nativeRange.from,
                              to: nativeRange.to,
                              reflow: true,
                              reflowReason,
                              ...(gapChange
                                ? {
                                    gapChange: {
                                      from: gapChange.gap.from,
                                      to: gapChange.gap.to,
                                      before: previousGap,
                                      after: [
                                        gapChange.height,
                                        gapChange.extent,
                                        gapChange.cutBefore,
                                        gapChange.cutAfter,
                                      ],
                                    },
                                  }
                                : {}),
                              stateMs: stateReady - started,
                              waitingForReadingMs: placementStarted - stateReady,
                              rowsMs: rowsReady - placementStarted,
                              gapsMs: gapsReady - rowsReady,
                              foldsMs: foldsReady - gapsReady,
                              layoutMs: performance.now() - foldsReady,
                              totalMs: performance.now() - started,
                              committed: !!profile && measured,
                              inPlace,
                            }),
                          );
                      },
                    };
                  },
                };
              },
        reconcileNative:
          typeof __AIRI_MINIMAP_BUILD__ !== "undefined" && __AIRI_MINIMAP_BUILD__
            ? async () => false
            : async (stage, signal) => {
                const profile = mapProfile(),
                  draft = {
                    stateView: await state.view(signal, stateReference),
                    layoutConfigKey: layoutConfiguration(),
                    appearanceRevision: mapAppearanceRevision,
                  },
                  prepared = await fragment.prepareNative(draft, signal),
                  placed = await prepared?.place(geometry.fork(), signal);
                if (!placed || profile !== mapProfile() || !placed.validate()) return false;
                let measured = false;
                try {
                  placed.attach(stage);
                  measured = placed.measure();
                } finally {
                  placed.restore(measured ? profile : undefined);
                }
                return measured;
              },
        dispose() {
          retired = true;
          viewProjections.clear();
          host.remove();
        },
      };
      for (const mirror of root.querySelectorAll<HTMLElement>(
        "[data-diagram][data-logical-node],[data-figure][data-logical-node],pre[data-logical-node],[data-review-diff][data-logical-node]",
      )) {
        const figure = article!.querySelector<HTMLElement>(
            `[data-logical-node="${mirror.dataset.logicalNode}"]`,
          ),
          presentation = figure && figurePresentation(figure);
        // Capture the source binding without changing this prepared tree.
        // Raster consumers retain the immutable state they inspected; only
        // the native mirror runtime activates its current camera projection.
        if (figure && (presentation || figure.matches("pre,[data-review-diff]")))
          viewProjections.set(mirror.dataset.logicalNode!, {
            figure,
            layoutRevision: presentation?.layoutRevision,
            sync: captureMinimapFigureProjection(figure)(mirror, () => {
              fragment.viewFlowChanged = true;
            }),
          });
      }
      return fragment;
    } finally {
      view?.components.release();
      view?.sandbox.dispose();
      signal.removeEventListener("abort", abort);
      lifetime.signal.removeEventListener("abort", abort);
      if (mapPreparation === task) {
        mapPreparation = undefined;
        if (repaired || (!staged && refineWindow)) queue();
      }
      task.abort();
      task.complete();
    }
  }
  type MapFontSettlement = {
    profile: string;
    configuration: string;
    environment?: string;
    appearanceRevision: number;
    proof: ReturnType<typeof captureNativeFontSettlement>;
  };
  let mapFontSettlement: MapFontSettlement | undefined;
  const mapFontEvents = new WeakMap<FontFaceSetLoadEvent, boolean>(),
    settleMapFonts = (environment?: string) => {
      mapFontSettlement = {
        profile: mapProfile(),
        configuration: measurementConfiguration(),
        environment,
        appearanceRevision: mapAppearanceRevision,
        // A completed native layout has requested its own glyphs. With no
        // pending load, settled faces are a sufficient dependency superset;
        // an unused file-tree/editor face must not retire the document map
        // merely because another surface later asks for its first glyph.
        proof: captureNativeFontSettlement(
          document.fonts.status === "loaded"
            ? new Set(
                [...document.fonts].filter((face) => face.status === "loaded" || face.status === "error"),
              )
            : undefined,
        ),
      };
    },
    fontCompletionAccounted = (event: FontFaceSetLoadEvent) => {
      const previous = mapFontEvents.get(event);
      if (previous !== undefined) return previous;
      const accounted =
        mapFontSettlement?.profile === mapProfile() &&
        mapFontSettlement.appearanceRevision === mapAppearanceRevision &&
        mapFontSettlement.proof.accountsFor(event);
      mapFontEvents.set(event, accounted);
      return accounted;
    };
  const mapGeometries = new WeakMap<
    LogicalRange<{ key: string }>,
    {
      profile: string;
      fontRevision: number;
      appearanceRevision: number;
      settlement?: MapFontSettlement;
      measurement: LogicalGeometryMeasurement | null;
    }
  >();
  configureLogicalReadingMap(
    {
      onPrepareNative(prepare, signal) {
        if (signal.aborted || lifetime.signal.aborted) return () => {};
        mapNativePreparations.add(prepare);
        const release = () => mapNativePreparations.delete(prepare);
        signal.addEventListener("abort", release, { once: true });
        return () => {
          signal.removeEventListener("abort", release);
          release();
        };
      },
      onPrepareTransition(prepare, signal) {
        if (signal.aborted || lifetime.signal.aborted) return () => {};
        mapTransitionPreparations.add(prepare);
        const release = () => mapTransitionPreparations.delete(prepare);
        signal.addEventListener("abort", release, { once: true });
        return () => {
          signal.removeEventListener("abort", release);
          release();
        };
      },
      snapshot() {
        const dimensions = readerGeometry();
        return {
          ...mapPlacementIdentity(),
          presentationReady:
            loadedFontRevision === fontRevision &&
            loadedProfile === presentationKey &&
            loadedProfile === presentation(),
          revision: geometry.revision,
          state: stateReference,
          stateRoot: committedStateRoot,
          appearance: mapAppearance(),
          projection: visibility?.identity ?? null,
          viewportTop: Math.max(0, current() - pageStart + dimensions.top),
          viewportHeight: dimensions.content.bottom - dimensions.top,
          sourceWidth: article.getBoundingClientRect().width,
          layoutConfigKey: layoutConfiguration(presentationKey),
          appearanceRevision: mapAppearanceRevision,
          totalExact: geometry.totalExact(measurementConfiguration()),
          measurement: geometry.durableMeasurement(),
        };
      },
      async prepareAddress(address, signal) {
        const location = await source.readingLocation(address, signal);
        if (!location) throw Error("当前逻辑文档没有该绘制地址");
        const selection = visibility;
        if (selection && !(await selection.visible(location.from, signal)))
          throw Error("当前绘制地址已被隐藏");
        const ordinal = (await source.layout!.locate(location.from, signal)).ordinal,
          row = await geometry.mapRow(Math.floor(ordinal / LOGICAL_MAP_ROWS), signal);
        if (!row) throw Error("当前绘制地址已被隐藏");
        const fragment = await prepareMapFragment(row, signal);
        try {
          const frozen = geometry.fork(),
            revision = geometry.revision,
            configuration = measurementConfiguration(),
            precision = await frozen.precision(row.from, row.to, configuration, signal);
          signal.throwIfAborted();
          if (
            geometry.revision !== revision ||
            measurementConfiguration() !== configuration ||
            visibility?.identity !== selection?.identity
          )
            throw new DOMException("绘制地址的几何已经改变", "AbortError");
          return { ...fragment, range: { from: row.from, to: row.to }, precision };
        } catch (error) {
          fragment.dispose();
          throw error;
        }
      },
      geometry: () => geometry.fork(),
      captureGeometry() {
        const directory = geometry.directory(),
          measurement = geometry.measurement();
        mapGeometries.set(directory, {
          profile: mapProfile(),
          fontRevision,
          appearanceRevision: mapAppearanceRevision,
          settlement: mapFontSettlement,
          measurement: measurement?.configuration === measurementConfiguration() ? measurement : null,
        });
        return directory;
      },
      fontCompletionAccounted,
      async discoverFonts(signal, progress) {
        const groups = Math.ceil(source.layout!.root.count / LOGICAL_MAP_ROWS);
        for (let group = 0; group < groups;) {
          signal.throwIfAborted();
          const next = Math.min(groups, group + 4);
          try {
            // A later window may load another font subset. Discover it without
            // discarding the already visited prefix or publishing geometry
            // measured across different font epochs. The following strict
            // measurement starts after all these real native windows settle.
            const staged = geometry.fork();
            let row: LogicalMapRow | null = null;
            for (let first = group; first < next && !row; first++) row = await staged.mapRow(first, signal);
            if (row) await prepareMapFragment(row, signal, staged, next - 1);
            group = next;
            progress?.(group, groups);
          } catch (error) {
            if (signal.aborted || !(error instanceof DOMException) || error.name !== "AbortError")
              throw error;
            await yieldLogicalMapTask(signal, true);
          }
          await yieldLogicalMapTask(signal);
        }
      },
      async measure(signal, progress, environment, range) {
        const expected = mapProfile(),
          configuration = measurementConfiguration(),
          groups = Math.ceil(source.layout!.root.count / LOGICAL_MAP_ROWS),
          bounds = async (projection: LogicalGeometry) => {
            if (!range) return { first: 0, end: groups };
            const from = Math.max(0, Math.min(projection.total, range.from)),
              to = Math.max(from, Math.min(projection.total, range.to));
            if (!(to > from)) return { first: 0, end: 0 };
            const first = await projection.at(from, signal),
              last = await projection.at(to - Math.max(Number.MIN_VALUE, to * Number.EPSILON), signal);
            return first && last
              ? {
                  // Use the cold pixel owner's existing four-group window.
                  // A camera edge must not create a shorter measurement tree
                  // that its next native paint would immediately extend.
                  first: Math.floor(first.ordinal / (LOGICAL_MAP_ROWS * 4)) * 4,
                  end: Math.min(groups, (Math.floor(last.ordinal / (LOGICAL_MAP_ROWS * 4)) + 1) * 4),
                }
              : { first: 0, end: 0 };
          };
        let baseline = geometry.snapshot().digest,
          observation = geometry.measurement()?.unknown.digest,
          staged = geometry.fork(),
          window = await bounds(staged),
          group = window.first,
          reusable =
            environment !== undefined &&
            mapFontSettlement?.profile === expected &&
            mapFontSettlement?.environment === environment &&
            mapFontSettlement.configuration === configuration &&
            mapFontSettlement.proof.unchanged()
              ? mapFontSettlement
              : undefined;
        for (;;) {
          signal.throwIfAborted();
          if (mapProfile() !== expected || measurementConfiguration() !== configuration)
            throw new DOMException("阅读配置已经改变", "AbortError");
          // Foreground reading may refine geometry or its observation without
          // changing heights. Start from both current roots instead of losing
          // a newly uncertain/confirmed range when publishing this candidate.
          if (
            geometry.snapshot().digest !== baseline ||
            geometry.measurement()?.unknown.digest !== observation
          ) {
            baseline = geometry.snapshot().digest;
            observation = geometry.measurement()?.unknown.digest;
            staged = geometry.fork();
            window = await bounds(staged);
            group = window.first;
          }
          if (group < window.end) {
            try {
              if (reusable) {
                const next = await nextUnmeasuredMapGroup(staged, group, configuration, signal);
                if (next === null || next >= window.end) {
                  group = window.end;
                  progress?.(group - window.first, window.end - window.first);
                  continue;
                }
                group = next;
              }
              // Cold layout amortizes preparation across four pixel owners.
              // A sparse repair includes only adjacent unknown groups; a
              // known neighbour still travels as ordinary boundary support.
              const bound = Math.min(window.end, group + 4);
              let next = reusable ? group + 1 : bound;
              while (
                next < bound &&
                (await nextUnmeasuredMapGroup(staged, next, configuration, signal)) === next
              )
                next++;
              let row: LogicalMapRow | null = null;
              for (let first = group; first < next && !row; first++) row = await staged.mapRow(first, signal);
              if (row) await prepareMapFragment(row, signal, staged, next - 1);
              group = next;
              progress?.(group - window.first, window.end - window.first);
            } catch (error) {
              if (signal.aborted || !(error instanceof DOMException) || error.name !== "AbortError")
                throw error;
              // A foreground owner may itself need presentation/font tasks.
              // Do not poll its occupied lane with an always-ready task chain.
              await yieldLogicalMapTask(signal, true);
            }
            await yieldLogicalMapTask(signal);
            continue;
          }
          if (range) {
            // Corrected cold estimates can expose another source group inside
            // this same camera. Finish that frontier before committing, rather
            // than requesting a new presentation frame for each correction.
            const next = await bounds(staged);
            if (next.first < window.first) {
              window = { first: next.first, end: Math.max(window.end, next.end) };
              group = window.first;
              continue;
            }
            if (next.end > window.end) {
              group = window.end;
              window.end = next.end;
              continue;
            }
          }
          if (reusable && !reusable.proof.unchanged()) {
            // Font status may change before loadingdone is delivered. Retain
            // strict native preparation instead of certifying skipped rows.
            reusable = undefined;
            window = await bounds(staged);
            group = window.first;
            continue;
          }
          if (mapLaneBlocked()) {
            await yieldLogicalMapTask(signal, true);
            continue;
          }
          if (
            staged.snapshot().digest === baseline &&
            staged.measurement()?.unknown.digest === geometry.measurement()?.unknown.digest
          ) {
            settleMapFonts(environment);
            return;
          }
          const task = new ReaderTask("map"),
            combined = AbortSignal.any([signal, task.signal, lifetime.signal]);
          pending = task;
          let interrupted = false;
          const input = (event: Event) => {
            if (event.target instanceof Element && event.target.closest("[data-reader-minimap]")) return;
            interrupted = true;
            task.abort();
          };
          for (const type of ["wheel", "pointerdown", "touchstart", "keydown"])
            addEventListener(type, input, { capture: true, passive: true, signal: task.signal });
          try {
            // Publish this prepared range through the ordinary reader and
            // readpoint transaction, including a full observation when asked.
            await commitMapGeometry(staged, combined);
            settleMapFonts(environment);
            if (!range || geometry.snapshot().digest === staged.snapshot().digest) return;
            // The committed visible window may refine another boundary of
            // this camera. Rebase it here before handing the camera back to
            // its presentation frame; keep the ordinary transaction/lifetime.
            baseline = geometry.snapshot().digest;
            observation = geometry.measurement()?.unknown.digest;
            staged = geometry.fork();
            window = await bounds(staged);
            group = window.first;
            reusable =
              environment !== undefined && mapFontSettlement?.profile === expected
                ? mapFontSettlement
                : undefined;
          } catch (error) {
            if (signal.aborted || !(error instanceof DOMException) || error.name !== "AbortError")
              throw error;
          } finally {
            if (pending === task) pending = undefined;
            task.abort();
            task.complete();
            notifyReadingLane();
            if (interrupted) queue();
          }
          await yieldLogicalMapTask(signal);
        }
      },
      async baselineAppearance(signal) {
        const profile = mapProfile(),
          appearanceRevision = mapAppearanceRevision,
          reference = stateReference,
          unknown = mapUnknownAppearance || !!visibility?.filtered,
          identity = JSON.stringify([mapAppearance(), appearanceRevision, unknown]);
        let changed =
          baselineAppearanceCache?.identity === identity ? baselineAppearanceCache.changed : undefined;
        if (!changed) {
          const view = await state.view(signal, reference);
          changed = await buildLogicalMapAppearance(source, view, signal, {
            owners: [...mapAppearanceOwners],
            unknown,
          });
          signal.throwIfAborted();
          if (profile !== mapProfile() || appearanceRevision !== mapAppearanceRevision)
            throw new DOMException("地图外观已经改变", "AbortError");
          baselineAppearanceCache = { identity, changed };
        }
        return { profile, appearanceRevision, changed };
      },
      async hasDefaultFolds(signal) {
        if (visibility?.filtered) return false;
        // Fold masks, component inputs and all other named choices remain
        // appearance changes. Only the explicit baseline camera protocol can
        // preserve published pixels; pan/zoom and legacy views cannot.
        const reference = stateReference;
        for (const range of [
          { gte: "", lt: diagramViewAddressPrefix, limit: 1 },
          { gte: diagramViewAddressLimit, limit: 1 },
        ])
          if ((await state.range(range, signal, reference)).entries.length) return false;
        let after: string | undefined;
        for (;;) {
          const page = await state.range(
            { gte: diagramViewAddressPrefix, lt: diagramViewAddressLimit, after, limit: 128 },
            signal,
            reference,
          );
          if (page.entries.some(([key, value]: [string, unknown]) => !isBaselineDiagramView(key, value)))
            return false;
          if (!page.next) return true;
          after = page.next;
        }
      },
      async adoptGeometry(directory, expectedProfile, signal, measurement) {
        signal.throwIfAborted();
        if (mapLaneBlocked() || mapProfile() !== expectedProfile)
          throw new DOMException("阅读配置正在改变", "AbortError");
        const task = new ReaderTask("map"),
          combined = AbortSignal.any([signal, task.signal, lifetime.signal]),
          revision = geometry.revision,
          fonts = fontRevision,
          presentation = presentationRevision;
        pending = task;
        try {
          const known = mapGeometries.get(directory),
            validateRestore = () => {
              combined.throwIfAborted();
              if (
                mapProfile() !== expectedProfile ||
                geometry.revision !== revision ||
                fontRevision !== fonts ||
                presentationRevision !== presentation
              )
                throw new DOMException("阅读配置已经改变", "AbortError");
              if (
                known &&
                (known.profile !== expectedProfile ||
                  known.fontRevision !== fontRevision ||
                  known.appearanceRevision !== mapAppearanceRevision ||
                  (known.settlement && !known.settlement.proof.unchanged()))
              )
                // A retired local observation is not an authored publication
                // baseline. Let its cache owner measure again, without retrying
                // this permanently stale snapshot as a transient busy lane.
                throw Error("本地地图观察证明已经过期");
            };
          validateRestore();
          const projection = geometry.fork();
          await projection.restore(directory.root, combined, directory);
          validateRestore();
          const proof = measurement ?? known?.measurement;
          if (proof) await projection.adoptMeasurement(proof, measurementConfiguration(), combined);
          if (!known) {
            // Authenticated published geometry describes the authored baseline.
            // Reader-issued local roots already carry this exact committed
            // appearance; restoring them must not replay every saved decision.
            if (visibility?.filtered)
              await projection.project(visibility, await LogicalVisibility.open(source, combined), combined);
            await applyReaderFolds(projection, combined);
          }
          await commitMapGeometry(projection, combined, validateRestore);
          mapFontSettlement = known?.settlement;
        } finally {
          if (pending === task) pending = undefined;
          task.abort();
          task.complete();
          notifyReadingLane();
        }
      },
      async reconcileMapPixels(signal) {
        signal.throwIfAborted();
        if (stateChanging || loadedProfile !== presentation() || loadedFontRevision !== fontRevision)
          return false;
        // The durable reference is published after native state commits.
        // The scrolling coverage token may still name the preceding window;
        // pixel reuse is authorized from its own state view and this live tree.
        const profile = presentation(),
          reference = stateReference,
          geometryIdentity = geometry.snapshot().digest,
          fonts = fontRevision,
          appearance = mapAppearanceRevision,
          transition = prepareMapStateTransition(
            { root: article, projection: geometry.fork(), profile, fontRevision: fonts },
            reference,
            async function* (readSignal) {
              readSignal.throwIfAborted();
              yield* [];
            },
            appearance,
            signal,
            true,
          );
        try {
          transition.commit();
          const accepted = await transition.settled;
          signal.throwIfAborted();
          return (
            accepted &&
            stateReference === reference &&
            presentation() === profile &&
            geometry.snapshot().digest === geometryIdentity &&
            fontRevision === fonts &&
            mapAppearanceRevision === appearance
          );
        } finally {
          transition.release();
        }
      },
      prepare: (row, signal, through, inspectNativePaint) =>
        prepareMapFragment(row, signal, undefined, through, undefined, inspectNativePaint),
      prepareRange: async (range, signal, inspectNativePaint) => {
        const first = await geometry.location(range.from, signal),
          fragment = await prepareMapFragment(
            {
              group: Math.floor(first.ordinal / LOGICAL_MAP_ROWS),
              ...range,
              top: first.top,
              height: first.height,
            },
            signal,
            undefined,
            undefined,
            range,
            inspectNativePaint,
          );
        return Object.assign(fragment, { range: fragment.paint!.range });
      },
      cancelNavigation() {
        mapNavigation?.abort();
      },
      async navigate(center, frozen, edge) {
        mapNavigation?.abort();
        const task = new AbortController();
        mapNavigation = task;
        const signal = AbortSignal.any([lifetime.signal, task.signal]);
        // Cancelling a map target also retires its in-flight native window.
        const moveTo = (position: number) => request(position, "instant", undefined, signal);
        if (edge) {
          moveTo(edge === "end" ? maximum() : 0);
          return;
        }
        if (!frozen || frozen.snapshot().digest === geometry.snapshot().digest) {
          const dimensions = readerGeometry(),
            offset = dimensions.top + (dimensions.content.bottom - dimensions.top) / 2;
          // The camera already speaks these exact current coordinates. Do not
          // put a logical-directory read before every frame of a held drag.
          moveTo(pageStart + center - offset);
          return;
        }
        const before = await frozen.at(center, signal);
        if (!before) return;
        const row = await geometry.location(before.from, signal),
          fraction = before.height ? Math.max(0, Math.min(1, (center - before.top) / before.height)) : 0,
          dimensions = readerGeometry();
        signal.throwIfAborted();
        const offset = dimensions.top + (dimensions.content.bottom - dimensions.top) / 2;
        // Dragging is a continuously changing view demand, not an explicit
        // component destination. Move within the physical band immediately;
        // the ordinary visible-window queue prepares only its latest demand.
        moveTo(pageStart + row.top + row.height * fraction - offset);
      },
    },
    lifetime.signal,
  );
  const invalidatePresentation = (event?: Event) => {
    presentationValue = undefined;
    if (event?.type === "loadingdone" || event?.type === "loadingerror") {
      if (readerFontSettlement?.accountsFor(event as FontFaceSetLoadEvent)) return;
      mapFontSettlement = undefined;
      fontRevision++;
    }
    presentationRevision++;
    if (presentationReading) presentationReading.pending = true;
    // Font delivery and component measurements refine the same requested
    // destination. Retry its private preparation instead of cancelling the
    // user's navigation and leaving only the URL at the new anchor.
    loadedFrom = -1;
    loadedTo = -1;
    queue();
  };
  addEventListener(
    "airi:reader-layout",
    (event) => {
      if (activeReadingSurface() !== "document") return;
      const reasons = (event as CustomEvent).detail?.reasons;
      if (Array.isArray(reasons) && reasons.every((reason) => reason === "logical-window")) return;
      presentationValue = undefined;
      const next = presentation();
      if (next !== presentationKey) {
        presentationKey = next;
        invalidatePresentation();
      }
    },
    { signal: lifetime.signal },
  );
  document.fonts.addEventListener("loadingdone", invalidatePresentation, { signal: lifetime.signal });
  document.fonts.addEventListener("loadingerror", invalidatePresentation, { signal: lifetime.signal });
  addEventListener(
    "airi:logical-component-layout",
    (event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.root === source.manifest.root) {
        if (typeof detail.key === "string" && /^[a-f0-9]{64}$/u.test(detail.key)) {
          mapAppearanceOwners.add(detail.key);
          // A native component invalidates its own input generation. Prepare
          // the new owner and geometry through the same state transaction as
          // a domain control, rather than publishing a whole-page epoch first.
          presentationRevision++;
          const branch = componentBranch;
          if (componentLayoutUpdates.get(detail.key) === branch) return;
          componentLayoutUpdates.set(detail.key, branch);
          void changeComponentPresentation(
            logicalComponentInputAddress(detail.key),
            randomUUID(),
            detail.key,
            lifetime.signal,
            branch,
          )
            .catch((error) => {
              if (!lifetime.signal.aborted && error?.name !== "AbortError")
                console.error("组件排版更新失败", error);
            })
            .finally(() => {
              if (componentLayoutUpdates.get(detail.key) === branch)
                componentLayoutUpdates.delete(detail.key);
            });
        } else {
          mapUnknownAppearance = true;
          mapAppearanceRevision++;
          invalidatePresentation();
        }
      }
    },
    { signal: lifetime.signal },
  );
  for (const type of ["airi:reading-render-styles", "compiler:patch-committed"])
    addEventListener(
      type,
      () => {
        presentationValue = undefined;
        mapAppearanceRevision++;
        // An already prepared native mirror still contains the former sheets.
        // Retire its observation as well as cached pixels before any pending
        // navigation, disclosure or projection can publish that old layout.
        presentationRevision++;
      },
      { signal: lifetime.signal },
    );
  for (const type of ["airi:typography-style-change", "airi:reading-theme"])
    addEventListener(type, () => (presentationValue = undefined), {
      capture: true,
      signal: lifetime.signal,
    });
  content.addEventListener(
    "toggle",
    (event) => {
      if (event.target instanceof HTMLDetailsElement) rememberFold(event.target);
    },
    { capture: true, signal: lifetime.signal },
  );
  addEventListener(
    "airi:section-visibility",
    (event) => {
      if ((event as CustomEvent).detail?.reason === "logical-state") return;
      const body = (event as CustomEvent).detail?.body;
      if (body) rememberFold(body);
      else for (const node of foldNodes(article!)) rememberFold(node);
    },
    {
      signal: lifetime.signal,
    },
  );
  addEventListener("airi:context-visibility", (event) => rememberFold((event as CustomEvent).detail?.body), {
    signal: lifetime.signal,
  });
  bindDocumentEdgeNavigation(lifetime.signal, async (end, signal) => {
    await stateWrites;
    signal.throwIfAborted();
    await runEdge(end, signal);
    signal.throwIfAborted();
  });
  let width = article!.getBoundingClientRect().width;
  const resize = new ResizeObserver(() => {
    const next = article!.getBoundingClientRect().width;
    if (next !== width) {
      width = next;
      invalidatePresentation();
    }
  });
  resize.observe(article!);
  for (const type of ["wheel", "pointerdown", "touchstart", "keydown"])
    addEventListener(type, () => scrollRequest?.abort(), {
      capture: true,
      passive: true,
      signal: lifetime.signal,
    });
  const dispose = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    heldCodeOwners.clear();
    mapPreparation?.abort();
    pending?.abort();
    mapNavigation?.abort();
    scrollRequest?.abort();
    cancelAnimationFrame(frame);
    resize.disconnect();
    cameraFlowBoxes.clear();
    changedCameraFlows.clear();
    releaseReadingPaths?.();
    releaseReadingPaths = undefined;
    document.documentElement.style.overflowAnchor = overflowAnchor;
    unbind();
  };
  addEventListener(
    "pagehide",
    (event) => {
      if (!event.persisted) dispose();
    },
    { signal: lifetime.signal },
  );
  return {
    readingWindow: { ready: viewportReady },
    prepareOwner: navigationOwner,
    revealOwner,
    warmViewport,
    dispose,
    foldWorkspace: {
      snapshot,
      accepts: acceptsCheckpoint,
      async restore(value, signal = lifetime.signal, destination) {
        return restoreCheckpoint(value, signal, false, destination);
      },
    },
  };
}
