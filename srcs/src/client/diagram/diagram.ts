import { randomUUID } from "../../shared/random-uuid.mjs";
import { settleLayout } from "../reader/presence";
import { readingLayoutIdentity } from "../reading/reading-experience";
import { commitFigurePresentation, figureCameraIsBaseline } from "../figures/figure-presentation";
import { relationLabelStem, relationWirePieces } from "../../shared/figures/relation-label-layout.mjs";
import { orthogonalShapeBoundary } from "../../shared/figures/figure-geometry.mjs";
import {
  mutateSearchGeometry,
  mutateSearchViewportStyle,
  placeLogicalReadingNode,
  releaseLogicalReadingNode,
  releaseSearchProjectionBindings,
  wrapSearchPresentation,
} from "../search/ui/presentation-mutations.mjs";
import { waitForLayoutFonts, observeLayoutTypography } from "../reading/layout/layout-font-readiness";
import { decodeReadingImages } from "../reading/windows/reading-images";
import { readerFontPreviewIdentity } from "../reader/preferences/reader-font-preview";
import { prepareDiagramLayoutWorker, requestDiagramLayout, requestNativeLayout } from "./diagram-layout";
import { needsDiagramPartitions } from "./layout/diagram-partition-layout";
import { prepareQuadrantNativeWidths, quadrantNativeLabelCap } from "./layout/diagram-quadrant-native";
import { DEFAULTS } from "../reader/preferences/defaults";
import { PUBLIC_CONFIG } from "../../shared/public-config";
import {
  observeDeferredVisualLayouts,
  partitionVisualLayouts,
  registerDeferredVisualLayout,
} from "../reading/layout/deferred-layout";
import { createFigureViewState } from "../figures/figure-view-state";
import {
  diagramNodeRecord,
  diagramEdgeRecord,
  diagramGaugeRecord,
} from "../../shared/figures/diagram-records.mjs";
import {
  DiagramRecordSource,
  type DiagramNativeRecord,
  type DiagramRecordKind,
  type DiagramNativeReference,
} from "./scene/diagram-record-source";
import { DiagramEdgeScene, type DiagramEdgePaint, type DiagramEdgeStyle } from "./scene/diagram-edge-scene";
import { DiagramMemberScene, routeClearTitleX, type DiagramMemberPaint } from "./scene/diagram-member-scene";
import { diagramFocusables } from "./scene/diagram-focus";
import {
  measureDiagramRecords,
  fitEventmodelShapes,
  diagramMemberSignature,
  type DiagramMeasurements,
} from "./layout/diagram-measurement";
import { registerFigureTarget } from "../figures/figure-target";
import {
  logicalComponentState,
  restoreLogicalComponentFolds,
  logicalComponentInputAddress,
  observeLogicalComponentSnapshots,
} from "../logical/state/logical-component-state";
import { logicalNodeAddress } from "../../shared/logical/logical-document.mjs";
import { DiagramViewStore, type DiagramLogicalView, type DiagramViewMode } from "./scene/diagram-view-state";
import type { DiagramPreparationOptions, PreparedDiagrams } from "./scene/diagram-preparation";
import {
  ReadingComponentLayoutChanged,
  type RetainedReadingComponent,
} from "../reading/windows/reading-component";
import {
  logicalDocumentFromPage,
  type LogicalDocument,
  type LogicalDocumentNode,
} from "../logical/logical-document";
import { nativeFoldSelector } from "../logical/state/logical-native-state";
import { minimapAuthorClasses, minimapAuthorInlineStyle } from "../minimap/capture/minimap-environment";
import { DiagramFrameStore, type DiagramFrame } from "./scene/diagram-frame-state";
import { FigureScrollCamera } from "../figures/figure-scroll";
import { readArticleViewport, readerLayoutChangesGeometry } from "../reading/layout/reader-geometry";
import { DiagramLayoutInput, type DiagramInputNode } from "./layout/diagram-layout-input";
import type { DiagramPagedResult } from "./layout/diagram-paged-layout";
import type { FigureScrollPoint } from "../figures/figure-scroll";
import { diagramPathWindow } from "./scene/diagram-path-window";
import { diagramFontEnvironment, diagramEnvironmentMatches } from "./layout/diagram-font-environment";
import {
  diagramContainsOpenContext,
  diagramCssEnvironment,
  observeDiagramCssEnvironment,
} from "./scene/diagram-css-environment";
import { bindDiagramMemberBrowser } from "./scene/diagram-member-browser";
import { projectGanttMember } from "../figures/gantt/gantt-native-projection";
import { bindGanttNativeControls } from "../figures/gantt/gantt-native-controls";
import {
  defaultGanttPresentation,
  ganttPresentationAddress,
  readGanttPresentation,
  type GanttPresentation,
} from "../figures/gantt/gantt-native-state";

type Point = { x: number; y: number };
type Box = import("./layout/diagram-layout-types").DiagramBox;
type DiagramSpec = {
  profile: "statechart" | "topology";
  title: string;
  direction: "down" | "right";
  nodes: Array<{ id: string; groupId?: string; attributes?: { shape?: string; color?: string } }>;
  groups: Array<{ id: string; nodeIds: string[] }>;
  edges: Array<{
    id: string;
    ordinal: number;
    source: string;
    target: string;
    label?: string;
    arrow: "->" | "=>" | "-->" | "<->";
    kind: "normal" | "emphasis" | "weak" | "bidirectional";
    hot?: boolean;
    noArrow?: boolean;
    attributes?: { color?: string };
    native?: DiagramNativeReference;
  }>;
};
type LayoutResult = {
  layout?: { kind: "partitioned"; tasks: number; reused: number; maxNodes: number; maxEdges: number };
  width: number;
  height: number;
  nodes: Array<{ id: string } & Box>;
  groups: Array<{ id: string } & Box>;
  edges: Array<{ id: string; points: Point[]; label?: Box }>;
};

const SVG_NS = "http://www.w3.org/2000/svg";
const controllers = new Set<DiagramController>();
const traceLayout = new URL(location.href).searchParams.has("reader-timing");
const relationPageSize = 32;
let typographyRevision = 0;
type ScaleMode = DiagramViewMode;
type DiagramView = { scale: number; mode: ScaleMode; left: number; top: number; relations?: number };
type DiagramPresentation = {
  scale: number;
  mode: ScaleMode;
  authored: boolean;
  anchor: Point;
  reading?: DiagramLogicalView["anchor"];
};
const diagramScaleLabel = (scale: number): string => {
  const percent = scale * 100;
  return `${percent < 1 ? Number(percent.toPrecision(2)) : Math.round(percent)}%`;
};
function readPaintView(figure: HTMLElement): DiagramView | undefined {
  try {
    const value = JSON.parse(figure.dataset.dgView ?? "null");
    if (
      value &&
      ["readable", "fit", "actual", "manual"].includes(value.mode) &&
      Number.isFinite(value.scale) &&
      value.scale > 0 &&
      value.scale <= 2 &&
      Number.isFinite(value.left) &&
      value.left >= 0 &&
      Number.isFinite(value.top) &&
      value.top >= 0 &&
      (value.relations === undefined || (Number.isSafeInteger(value.relations) && value.relations >= 0))
    )
      return value;
  } catch {
    /* An invalid preview projection is not an authored view. */
  }
}

declare global {
  interface Window {
    __airiDiagramReady?: Promise<void>;
    __airiDiagramMount?: (
      root: ParentNode,
      options?: { once?: boolean; signal?: AbortSignal },
    ) => Promise<void>;
    __airiDiagramUnmount?: (root: HTMLElement) => void;
    __airiDiagramPrepareWorker?: () => Promise<void>;
  }
}

function elementBox(element: Element, scale = 1): { width: number; height: number } {
  const rect = element.getBoundingClientRect();
  const normalized = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return {
    width: Math.ceil(rect.width / normalized),
    height: Math.ceil(rect.height / normalized),
  };
}

// The reservation supplies exterior height/margin struts, not a second graph.
// Equal exterior width and insets preserve the retained viewport's available
// width. Compare the actual candidate's inherited formatting as well: a live
// controller alone cannot certify a different ancestor environment.
function reservationEnvironment(figure: HTMLElement): string {
  const style = getComputedStyle(figure),
    rect = figure.getBoundingClientRect();
  return JSON.stringify([
    rect.width,
    rect.height,
    ...[
      "display",
      "position",
      "float",
      "transform",
      "padding-top",
      "padding-right",
      "padding-bottom",
      "padding-left",
      "border-top-width",
      "border-right-width",
      "border-bottom-width",
      "border-left-width",
      "font-family",
      "font-size",
      "font-weight",
      "font-stretch",
      "font-style",
      "font-variant",
      "font-feature-settings",
      "font-variation-settings",
      "line-height",
      "letter-spacing",
      "word-spacing",
      "white-space",
      "word-break",
      "overflow-wrap",
      "text-transform",
      "writing-mode",
      "direction",
    ].map((name) => style.getPropertyValue(name)),
    [...style]
      .filter((name) => name.startsWith("--"))
      .sort()
      .map((name) => [name, readerFontPreviewIdentity(name, style.getPropertyValue(name))]),
  ]);
}

function pathData(points: Point[]): string {
  return points.map((point, index) => `${index ? "L" : "M"}${point.x} ${point.y}`).join(" ");
}

function createPath(className: string, data: string): SVGPathElement {
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("class", className);
  path.setAttribute("d", data);
  path.setAttribute("fill", "none");
  return path;
}

class DiagramController {
  readonly figure: HTMLElement;
  private readonly completeNative: boolean;
  spec: DiagramSpec;
  readonly stage: HTMLElement;
  readonly sizer: HTMLElement;
  readonly viewport: HTMLElement;
  readonly svg: SVGSVGElement;
  readonly edgeLayer: SVGGElement;
  readonly status: HTMLElement;
  private readonly camera: FigureScrollCamera;
  private nativeBoxes = new WeakMap<HTMLElement, Box>();
  private scale = 1;
  private graphWidth = 1;
  private graphHeight = 1;
  private viewportBudget = 1;
  private appliedScaleProfile = "";
  private publishedView = "";
  private publishedAuthored: boolean | undefined;
  private scaleMode: ScaleMode = "readable";
  private viewState: ReturnType<typeof createFigureViewState> | undefined;
  private pendingScroll: { left: number; top: number } | undefined;
  private preparedScroll: { left: number; top: number } | undefined;
  private logicalView?: DiagramViewStore;
  private logicalViewLoaded = false;
  private layoutEnvironment = "";
  private layoutFonts?: string;
  private frameValid = false;
  private frameStore?: DiagramFrameStore;
  private componentInput: string | null = null;
  private ganttPresentation: GanttPresentation = defaultGanttPresentation();
  private ganttControls?: ReturnType<typeof bindGanttNativeControls>;
  private borrowedFrame?: DiagramFrame;
  private retainedNative?: DiagramController;
  private preparedMemberKeys = new Set<string>();
  private preparedTargetKeys = new Set<string>();
  private preparedRelationIds = new Map<string, number>();
  private relationFrom = 0;
  private relationDestination?: number;
  private visibleEdges: DiagramEdgePaint[] = [];
  private pendingLogicalView?: DiagramLogicalView;
  private lastLogicalView?: DiagramLogicalView;
  private viewSaveTimer = 0;
  private viewWriting?: Promise<void>;
  private scaleIntent?: { scale: number; mode: ScaleMode };
  private presentationFrame = 0;
  private presentationRequest?: { task: AbortController; adopted: boolean };
  private typographyAfterLayout = false;
  private laidOut = false;
  private layoutGeneration = 0;
  private committingLayout = 0;
  private cameraPaints = 0;
  /* 测量会把成员（尤其边标签）复位到 transform:none。任何一条布局路径提交时，
     只要测量之后相机还没重画过，就必须补画一次；否则标签停在左上角原点。 */
  private membersDetransformed = false;
  private layoutJob: Promise<void> | null = null;
  private layoutCancellation?: AbortController;
  private resizeObserver: ResizeObserver | null = null;
  private nativeResizePending = false;
  private visibleRelayout: IntersectionObserver | null = null;
  private releaseVisibleRelayout?: () => void;
  private visibleRelayoutFrame = 0;
  private viewportWidth = 0;
  private measuredSizes = new WeakMap<Element, string>();
  private titleInsets = new WeakMap<Element, NonNullable<DiagramMemberPaint["titleInset"]>>();
  private nodeModels = new Map<string, DiagramSpec["nodes"][number]>();
  private edgeModels = new Map<string, DiagramEdgeStyle>();
  private layoutEdges?: Map<string, DiagramEdgeStyle>;
  private adjacent = new Map<string, Set<string>>();
  private nodeElements = new Map<string, HTMLElement>();
  private labelElements = new Map<string, HTMLElement>();
  private groupElements = new Map<string, HTMLElement>();
  private edgeElements = new Map<string, SVGGElement>();
  private relationElements = new Map<string, HTMLElement>();
  private activeEdges = new Set<string>();
  private activeNodes = new Map<string, number>();
  private highlights = { pointer: new Set<string>(), focus: new Set<string>() };
  private relayoutTimer = 0;
  private layoutVisibilityDepth = 0;
  private priorVisibility = { value: "", priority: "" };
  private priorLayoutMinHeight = { value: "", priority: "" };
  private events = new AbortController();
  private readonly markerIds: { normal: string; emphasis: string };
  private recordSource: DiagramRecordSource | null | undefined;
  private readonly nodeCount: number;
  private readonly edgeCount: number;
  private edgeScene: DiagramEdgeScene | null = null;
  private memberScene: DiagramMemberScene | null = null;
  private unregisterTarget?: () => void;
  private targetMembers: { key: string; release: () => void }[] = [];
  private mountedMembers = new Map<string, DiagramMemberPaint>();
  private completeMemberScene: DiagramMemberScene | null = null;
  private sceneForce = false;
  private focusRequest?: AbortController;
  private focusMove?: { key?: string; index: number; delta: number };
  private paintedScene: DiagramEdgeScene | null = null;
  private residentCamera?: Box;
  private sceneRequest?: AbortController;
  private sceneFrame = 0;
  private sceneJob: Promise<void> | null = null;
  private cameraRequest?: AbortController;
  private cameraDestination?: FigureScrollPoint;
  private scaleDestination?: DiagramPresentation;
  private cameraFrame = 0;
  private sceneHighlights: Record<"pointer" | "focus", { node?: string; edge?: string }> = {
    pointer: {},
    focus: {},
  };

  constructor(
    figure: HTMLElement,
    index: number,
    private readonly once = false,
    private preparation?: DiagramPreparationOptions,
    private preparationRoot?: HTMLElement,
  ) {
    this.figure = figure;
    this.completeNative = figure.dataset.readingCompleteComponent === "diagram";
    if (once && figure.dataset.gnPresentation) {
      try {
        this.ganttPresentation = readGanttPresentation(JSON.parse(figure.dataset.gnPresentation));
      } catch {
        /* An incomplete paint projection uses the authored time range. */
      }
    }
    this.stage = figure.querySelector<HTMLElement>(".dg-stage")!;
    this.sizer = figure.querySelector<HTMLElement>(".dg-sizer")!;
    this.viewport = figure.querySelector<HTMLElement>(".dg-viewport")!;
    this.camera = new FigureScrollCamera(
      this.viewport,
      this.sizer,
      () => this.repaintCamera(),
      (point) => this.requestCamera(point),
    );
    this.svg = figure.querySelector<SVGSVGElement>(".dg-svg")!;
    this.edgeLayer = figure.querySelector<SVGGElement>(".dg-edge-layer")!;
    this.status = figure.querySelector<HTMLElement>(".dg-status")!;
    for (const [selector, attribute, output] of [
      ["[data-dg-node]", "data-dg-node", this.nodeElements],
      ["[data-dg-edge-label]", "data-dg-edge-label", this.labelElements],
      ["[data-dg-group]", "data-dg-group", this.groupElements],
    ] as const)
      for (const node of figure.querySelectorAll<HTMLElement>(selector))
        output.set(node.getAttribute(attribute)!, node);
    for (const row of figure.querySelectorAll<HTMLElement>("[data-dg-edge-record]"))
      this.relationElements.set(row.dataset.dgEdgeRecord!, row);
    const json = figure.querySelector<HTMLScriptElement>(".dg-spec")?.textContent;
    if (json) this.spec = JSON.parse(json);
    else {
      if (figure.dataset.dgRecords !== "1") throw Error("图形原生记录缺失");
      const nodes = [...this.nodeElements.values()].map((node) =>
          diagramNodeRecord((name: string) => node.getAttribute(name)),
        ),
        groups = [...this.groupElements.keys()].map((id) => ({ id, nodeIds: [] as string[] })),
        byGroup = new Map(groups.map((group) => [group.id, group]));
      for (const node of nodes) if (node.groupId) byGroup.get(node.groupId)!.nodeIds.push(node.id);
      this.spec = {
        profile: figure.dataset.dgProfile as DiagramSpec["profile"],
        direction: figure.dataset.dgDirection as DiagramSpec["direction"],
        title: figure.querySelector(".cb-head-text")?.textContent?.trim() ?? "图形",
        nodes,
        groups,
        edges: [...figure.querySelectorAll<HTMLElement>("[data-dg-edge-record]")].map((edge) =>
          diagramEdgeRecord((name: string) => edge.getAttribute(name)),
        ) as DiagramSpec["edges"],
      };
    }
    this.spec.edges.forEach((edge, ordinal) => {
      edge.ordinal = ordinal;
    });
    this.nodeModels = new Map(this.spec.nodes.map((node) => [node.id, node]));
    this.edgeModels = new Map(this.spec.edges.map((edge) => [edge.id, edge]));
    this.layoutEdges = this.edgeModels;
    this.nodeCount = Number(figure.dataset.dgNodeCount ?? this.spec.nodes.length);
    this.edgeCount = Number(figure.dataset.dgEdgeCount ?? this.spec.edges.length);
    for (const edge of this.spec.edges)
      for (const id of new Set([edge.source, edge.target])) {
        let adjacent = this.adjacent.get(id);
        if (!adjacent) this.adjacent.set(id, (adjacent = new Set()));
        adjacent.add(edge.id);
      }
    this.viewState = once || preparation ? undefined : createFigureViewState(figure, "diagram");
    // A live minimap projection carries explicit paint state. Static authored
    // captures have no such marker, and never consult the source WeakMap.
    const priorView = once ? readPaintView(figure) : this.viewState?.read();
    if (priorView) {
      this.scale = priorView.scale;
      this.scaleMode = priorView.mode as ScaleMode;
      this.pendingScroll = { left: priorView.left, top: priorView.top };
      this.relationFrom =
        "relations" in priorView && typeof priorView.relations === "number" ? priorView.relations : 0;
    }
    this.markerIds = { normal: `dg-arrow-normal-${index}`, emphasis: `dg-arrow-emphasis-${index}` };
    const markers = this.svg.querySelectorAll("marker");
    markers[0]?.setAttribute("id", this.markerIds.normal);
    markers[1]?.setAttribute("id", this.markerIds.emphasis);
    this.updateViewportBudget();
    if (!this.viewport.hasAttribute("tabindex")) this.viewport.tabIndex = 0;
    this.viewport.setAttribute("role", "region");
    this.viewport.setAttribute(
      "aria-label",
      `${this.figure.dataset.dgRegionLabel ?? this.spec.title}，可横向和纵向滚动`,
    );
    const readable = figure.querySelector<HTMLButtonElement>('[data-dg-zoom="readable"]');
    const fit = figure.querySelector<HTMLButtonElement>('[data-dg-zoom="fit"]');
    if (readable) readable.title = "保持文字大小，在图内滚动阅读";
    if (fit) fit.title = "缩小到完整图形可见；阅读细节可切回可读";
    if (!this.once && !this.preparation) this.activate();
  }

  private activate(): void {
    if (!this.once) {
      this.camera.activate(this.events.signal);
      addEventListener(
        "airi:reader-layout",
        (event) => {
          if (
            !this.figure.isConnected ||
            !this.laidOut ||
            !this.viewport.clientWidth ||
            !readerLayoutChangesGeometry(event)
          )
            return;
          const occlusion = this.cameraOcclusion();
          if (occlusion === this.camera.occlusion) return;
          const anchor = figureCameraIsBaseline({
            mode: this.scaleMode,
            scale: this.scale,
            left: this.camera.left,
            top: this.camera.top,
            relations: this.relationFrom,
          })
            ? undefined
            : this.cameraAnchor();
          this.camera.reserveRight(occlusion);
          this.updateDefaultScale(anchor);
        },
        { signal: this.events.signal },
      );
      window.addEventListener(
        "resize",
        () => {
          if (!this.figure.isConnected || !this.laidOut) return;
          if (this.recordSource?.document.manifest.nativeWindow) void this.layout("viewport");
          else this.updateDefaultScale();
        },
        { signal: this.events.signal },
      );
      this.bindToolbar();
      if (this.semanticDomain === "gantt") this.bindGanttControls();
      this.bindMemberBrowser();
      this.bindRelationNavigation();
      this.bindHighlighting();
      this.bindMemberNavigation();
      const rememberBeforeDisclosure = (event: Event) => {
        if ((event.target as Element | null)?.closest("summary")) this.saveLogicalView();
      };
      this.figure.addEventListener("pointerdown", rememberBeforeDisclosure, {
        capture: true,
        signal: this.events.signal,
      });
      this.figure.addEventListener(
        "keydown",
        (event) => {
          if (event.key === "Enter" || event.key === " ") rememberBeforeDisclosure(event);
        },
        { capture: true, signal: this.events.signal },
      );
      addEventListener(
        "airi:search-clear",
        () => {
          for (const lease of [...this.targetMembers]) lease.release();
        },
        { signal: this.events.signal },
      );
      const scrolled = () => {
        this.camera.acceptScroll();
        if (this.laidOut) {
          if (this.semanticDomain === "eventmodel") this.updateEventStageCamera();
          if (this.layoutVisibilityDepth && this.committingLayout !== this.layoutGeneration)
            this.pendingLogicalView = this.captureLogicalView();
          if (this.edgeScene) this.queueSceneWindow();
          else this.publishView(false);
        }
      };
      for (const type of ["scroll", "airi:figure-camera"])
        this.viewport.addEventListener(type, scrolled, { signal: this.events.signal, passive: true });
    }
  }

  private nodeElement(id: string): HTMLElement | null {
    return this.nodeElements.get(id) ?? null;
  }

  private bindGanttControls(): void {
    this.ganttControls = bindGanttNativeControls(this.figure, {
      signal: this.events.signal,
      source: () => this.recordSource,
      prepare: (signal) => this.readSource(signal),
      state: () => this.ganttPresentation,
      hold: (key, signal) => {
        this.retainTarget(key, signal);
      },
      change: async (value, signal, geometry) => {
        await this.readSource(signal);
        const source = this.recordSource;
        if (source) {
          const state = logicalComponentState(source.document),
            key = ganttPresentationAddress(source.figure.key);
          if (geometry) {
            if (!state.present) throw Error("甘特图缺少共同呈现事务，请重新构建当前文档。");
            await state.present(key, value, source.figure.key, signal);
          } else await state.edit(key, value);
        } else {
          this.ganttPresentation = value;
          if (geometry) await this.layout("gantt-presentation", signal);
        }
        signal.throwIfAborted();
        this.ganttPresentation = value;
        this.refreshGanttControls();
        dispatchEvent(new CustomEvent("airi:presentation-commit", { detail: { root: this.figure } }));
      },
      reveal: async (key, signal) => {
        let member = await this.memberScene?.get(key, signal);
        if (member?.suppressed && this.recordSource) {
          const source = this.recordSource,
            state = logicalComponentState(source.document);
          if (!state.present) throw Error("甘特图缺少共同呈现事务");
          await state.present(
            ganttPresentationAddress(source.figure.key),
            this.ganttPresentation,
            source.figure.key,
            signal,
          );
          member = await this.memberScene?.get(key, signal);
        }
        if (member) await this.revealMember(member, signal);
        signal.throwIfAborted();
        return this.figure.querySelector<HTMLElement>(`[data-logical-node="${key}"]`);
      },
    });
  }

  private refreshGanttControls(): void {
    if (this.semanticDomain !== "gantt") return;
    this.figure.dataset.gnPresentation = JSON.stringify(this.ganttPresentation);
    this.ganttControls?.refresh();
  }

  private bindMemberBrowser(): void {
    const memberLabel = (element: HTMLElement) => {
      const label = element.querySelector(".dg-node-label,.gn-sample-value");
      // Gantt bars show identity/state and carry the full task name in aria-label.
      const parts = [
        element.querySelector(".tm-time")?.textContent,
        label?.textContent,
        label?.getAttribute("aria-label"),
      ]
        .map((part) => part?.trim())
        .filter(Boolean);
      return [...new Set(parts)].join(" · ");
    };
    bindDiagramMemberBrowser(this.figure, {
      ...(this.semanticDomain === "gantt" ? { title: "任务与采样" } : {}),
      signal: this.events.signal,
      count: this.nodeCount,
      read: async (from, to, signal) => {
        await this.readSource(signal);
        const source = this.recordSource;
        if (!source)
          return this.spec.nodes.slice(from, to).map(({ id }) => ({
            key: id,
            label: memberLabel(this.nodeElement(id)!),
          }));
        if (this.completeNative)
          return this.spec.nodes.slice(from, to).map(({ id }) => {
            const element = this.nodeElement(id)!;
            return {
              key: element.dataset.logicalNode!,
              label: memberLabel(element),
            };
          });
        const records = [];
        for await (const record of source.recordRange("node", from, to, signal)) records.push(record);
        const root = await source.prepareRecords(records, signal);
        return records.map((record) => {
          const element = root.querySelector<HTMLElement>(`[data-logical-node="${record.node.key}"]`);
          if (!element) throw Error("区间选择的原生记录缺失");
          return {
            key: record.node.key,
            label: memberLabel(element),
          };
        });
      },
      reveal: async (key, signal) => {
        this.retainTarget(key, signal);
        let member = await this.memberScene?.get(key, signal);
        if (this.semanticDomain === "gantt" && member?.suppressed && this.recordSource) {
          const source = this.recordSource,
            state = logicalComponentState(source.document);
          if (!state.present) throw Error("甘特图缺少共同呈现事务");
          await state.present(
            ganttPresentationAddress(source.figure.key),
            this.ganttPresentation,
            source.figure.key,
            signal,
          );
          member = await this.memberScene?.get(key, signal);
        }
        if (member) await this.revealMember(member, signal);
        signal.throwIfAborted();
        const element = this.recordSource
          ? this.figure.querySelector<HTMLElement>(`[data-logical-node="${key}"]`)
          : this.nodeElement(key);
        return element;
      },
    });
  }

  private labelElement(id: string): HTMLElement | null {
    return this.labelElements.get(id) ?? null;
  }

  private registerTarget(): void {
    const source = this.recordSource;
    if (this.preparation || !source || this.unregisterTarget) return;
    this.unregisterTarget = registerFigureTarget(
      source.document.manifest.root,
      source.figure.key,
      (member, owner, signal, hold) => this.prepareTargetOwner(member.key, owner, signal, hold),
    );
  }

  private async prepareTargetOwner(
    key: string,
    owner: string,
    signal: AbortSignal,
    hold = false,
  ): Promise<HTMLElement | null> {
    signal.throwIfAborted();
    const release = this.retainTarget(key, signal),
      find = () => this.figure.querySelector<HTMLElement>(`[id="${CSS.escape(owner)}"]`);
    if (hold) {
      const target = find(),
        member = target?.closest<HTMLElement>("[data-dg-node],[data-dg-group],[data-dg-edge-label]");
      // A compatibility article starts with authored native members. The
      // immutable owner demand certifies this member before its first paged
      // window, so that window can retain the actual search Range endpoint.
      if (member && this.figure.contains(member)) member.dataset.logicalNode = key;
      return target;
    }
    try {
      if (!this.memberScene && this.layoutJob) await this.layoutJob;
      const box = await this.memberScene?.get(key, signal);
      if (!box) {
        release();
        return find();
      }
      await this.revealMember(box, signal);
      signal.throwIfAborted();
      this.events.signal.throwIfAborted();
      return find();
    } catch (error) {
      release();
      throw error;
    }
  }

  private memberVisibilityPoint(box: Box): FigureScrollPoint {
    const inset = Math.max(0, (this.camera.width - this.graphWidth * this.scale) / 2);
    const reveal = (at: number, start: number, length: number, viewport: number) =>
      length > viewport || start < at ? start : Math.max(at, start + length - viewport);
    return {
      left: Math.max(
        0,
        Math.min(
          this.camera.horizontal.maximum,
          reveal(this.camera.left, box.x * this.scale + inset, box.width * this.scale, this.camera.width),
        ),
      ),
      top: Math.max(
        0,
        Math.min(
          this.camera.vertical.maximum,
          reveal(this.camera.top, box.y * this.scale, box.height * this.scale, this.viewport.clientHeight),
        ),
      ),
    };
  }

  private revealNativeFocus(target: EventTarget | null): void {
    if (this.memberScene || !(target instanceof HTMLElement)) return;
    const member = target.closest<HTMLElement>("[data-dg-node],[data-dg-group],[data-dg-edge-label]");
    const box = member && this.nativeBoxes.get(member);
    if (!box) return;
    const { left, top } = this.memberVisibilityPoint(box);
    if (left !== this.camera.left || top !== this.camera.top) this.camera.place(left, top);
  }

  private async revealMember(member: DiagramMemberPaint, signal: AbortSignal): Promise<void> {
    const { left, top } = this.memberVisibilityPoint(member.box),
      inset = Math.max(0, (this.camera.width - this.graphWidth * this.scale) / 2),
      width = this.camera.width / this.scale,
      height = this.viewport.clientHeight / this.scale;
    await this.renderSceneWindow(
      true,
      {
        x: (left - inset) / this.scale - width,
        y: top / this.scale - height,
        width: width * 3,
        height: height * 3,
      },
      signal,
      { left, top },
    );
    signal.throwIfAborted();
  }

  private viewPending(pending: boolean): void {
    const output = this.figure.querySelector<HTMLOutputElement>("[data-dg-scale]");
    if (output) {
      if (pending && output.getAttribute("aria-busy") !== "true") output.setAttribute("aria-busy", "true");
      else if (!pending && output.hasAttribute("aria-busy")) output.removeAttribute("aria-busy");
      const value = `${diagramScaleLabel(this.scale)}${pending ? " …" : ""}`;
      if (output.value !== value) output.value = value;
    }
  }

  private requestCamera(point: FigureScrollPoint, presentation?: DiagramPresentation): void {
    this.cameraDestination = point;
    this.scaleDestination = presentation;
    if (this.scaleIntent) {
      this.presentationRequest?.task.abort();
      cancelAnimationFrame(this.presentationFrame);
      this.presentationFrame = 0;
    }
    this.viewPending(Boolean(presentation || this.scaleIntent));
    this.cameraRequest?.abort();
    this.focusRequest?.abort();
    if (
      this.preparation ||
      this.once ||
      this.cameraFrame ||
      !this.laidOut ||
      this.figure.classList.contains("is-layout-pending")
    )
      return;
    this.cameraFrame = requestAnimationFrame(() => {
      this.cameraFrame = 0;
      const requested = this.cameraDestination,
        presentation = this.scaleDestination;
      if (!requested || !this.figure.isConnected || this.events.signal.aborted) return;
      if (!this.laidOut || this.figure.classList.contains("is-layout-pending")) return;
      if (!this.edgeScene) {
        this.camera.place(requested.left, requested.top);
        this.cameraDestination = undefined;
        this.scaleDestination = undefined;
        this.viewPending(Boolean(this.scaleIntent));
        if (this.scaleIntent) this.queueScalePresentation();
        return;
      }
      const task = new AbortController(),
        abort = () => task.abort(this.events.signal.reason);
      this.cameraRequest = task;
      this.events.signal.addEventListener("abort", abort, { once: true });
      void (async () => {
        let anchor = presentation?.anchor;
        if (presentation?.reading && this.memberScene) {
          const reading = presentation.reading,
            member = await this.memberScene.get(reading.key, task.signal);
          if (member)
            anchor = {
              x: member.box.x + member.box.width * reading.x,
              y: member.box.y + member.box.height * reading.y,
            };
        }
        task.signal.throwIfAborted();
        const scale = presentation
            ? presentation.mode === "fit"
              ? this.fitScale()
              : presentation.mode === "readable"
                ? this.readableScale()
                : presentation.scale
            : this.scale,
          width = this.camera.width / scale,
          height = (presentation ? this.viewportBudget : this.viewport.clientHeight) / scale,
          inset = Math.max(0, (this.camera.width - this.graphWidth * scale) / 2),
          maximumLeft = presentation
            ? Math.max(0, Math.ceil(this.graphWidth * scale) - this.camera.width)
            : this.camera.horizontal.maximum,
          maximumTop = presentation
            ? Math.max(0, Math.ceil(this.graphHeight * scale) - this.viewportBudget)
            : this.camera.vertical.maximum,
          destination = {
            left: Math.max(
              0,
              Math.min(
                maximumLeft,
                anchor ? anchor.x * scale + inset - this.camera.width / 2 : requested.left,
              ),
            ),
            top: Math.max(
              0,
              Math.min(maximumTop, anchor ? anchor.y * scale - this.viewportBudget / 2 : requested.top),
            ),
          };
        if (presentation) presentation.scale = scale;
        await this.renderSceneWindow(
          true,
          {
            x: (destination.left - inset) / scale - width,
            y: destination.top / scale - height,
            width: width * 3,
            height: height * 3,
          },
          task.signal,
          presentation ? undefined : destination,
          presentation && { ...presentation, scale, anchor: anchor! },
        );
      })()
        .then(() => {
          task.signal.throwIfAborted();
          if (this.cameraDestination === requested) {
            this.cameraDestination = undefined;
            this.scaleDestination = undefined;
            this.viewPending(false);
          }
        })
        .catch((error) => {
          if (!task.signal.aborted) {
            if (this.cameraDestination === requested) {
              this.cameraDestination = undefined;
              this.scaleDestination = undefined;
              this.viewPending(false);
            }
            console.error("[diagram camera]", error);
          }
        })
        .finally(() => {
          this.events.signal.removeEventListener("abort", abort);
          if (this.cameraRequest === task) {
            this.cameraRequest = undefined;
            if (this.scaleIntent && !this.cameraDestination) this.queueScalePresentation();
          }
        });
    });
  }

  private retainTarget(key: string, signal: AbortSignal): () => void {
    let released = false;
    const lease = {
      key,
      release: () => {
        if (released) return;
        released = true;
        signal.removeEventListener("abort", lease.release);
        const at = this.targetMembers.indexOf(lease);
        if (at >= 0) this.targetMembers.splice(at, 1);
        if (this.laidOut && this.figure.isConnected) this.queueSceneWindow(true);
      },
    };
    this.targetMembers.push(lease);
    signal.addEventListener("abort", lease.release, { once: true });
    // Two preparations can be the two endpoints of a restored selection.
    // Native focus and selection protection take ownership after commit.
    while (this.targetMembers.length > 2) this.targetMembers[0].release();
    return lease.release;
  }

  private async readSource(signal: AbortSignal, live?: DiagramController): Promise<void> {
    if (this.once) return;
    if (this.recordSource === undefined)
      this.recordSource = await DiagramRecordSource.forFigure(
        this.figure,
        signal,
        this.preparation?.document,
        this.preparation?.paths,
      );
    const source = this.recordSource;
    if (!source) return;
    this.frameStore ??= new DiagramFrameStore(source.document.manifest.root, source.figure.key);
    const state = logicalComponentState(source.document),
      read = this.preparation?.readState ?? state.read.bind(state),
      values = await read(
        [
          logicalComponentInputAddress(source.figure.key),
          ...(this.semanticDomain === "gantt" ? [ganttPresentationAddress(source.figure.key)] : []),
        ],
        signal,
      ),
      input = values.get(logicalComponentInputAddress(source.figure.key));
    this.componentInput = typeof input === "string" ? input : null;
    if (this.semanticDomain === "gantt")
      this.ganttPresentation = readGanttPresentation(values.get(ganttPresentationAddress(source.figure.key)));
    if (!this.logicalViewLoaded) {
      this.logicalView ??= new DiagramViewStore(source.figure.key, {
        edit: state.edit.bind(state),
        read: this.preparation?.readState ?? state.read.bind(state),
      });
      this.viewState = undefined;
      this.pendingScroll = undefined;
      const currentView = this.preparation && !this.draftOwnsView() && this.pendingLogicalView,
        saved = currentView || (await this.logicalView.read(signal)),
        mounted =
          currentView && live?.recordSource === source && live.mountedMemberElement(currentView.anchor.key);
      // This live anchor already belongs to an authenticated mounted member.
      // Stored or departed anchors still resolve through the document index.
      if (saved && (mounted || (await source.document.hasNode(saved.anchor.key, signal)))) {
        this.pendingLogicalView = saved;
        this.scale = saved.scale;
        this.scaleMode = saved.mode;
      }
      this.logicalViewLoaded = true;
    }
    if (!this.preparation) {
      await source.bindShell(this.figure, signal);
      this.registerTarget();
    }
    this.figure.dataset.dgSource = "logical";
  }

  private modelRecords() {
    const nodes: DiagramSpec["nodes"] = [],
      groups: DiagramSpec["groups"] = [],
      edges: DiagramSpec["edges"] = [];
    return {
      read: (kind: DiagramRecordKind, record: DiagramNativeRecord) => {
        if (kind === "node") {
          const node = diagramNodeRecord((name: string) => record.attributes.get(name));
          nodes.push(node);
          this.nodeElement(node.id)?.setAttribute("data-logical-node", record.node.key);
        } else if (kind === "group") {
          const id = record.attributes.get("data-dg-group")!;
          groups.push({ id, nodeIds: [] });
          this.groupElements.get(id)?.setAttribute("data-logical-node", record.node.key);
        } else if (kind === "edge")
          edges.push({
            ...diagramEdgeRecord((name: string) => record.attributes.get(name)),
            ordinal: edges.length,
            native: { key: record.node.key, ...(record.range ? { range: record.range } : {}) },
          } as DiagramSpec["edges"][number]);
        else
          this.labelElement(record.attributes.get("data-dg-edge-label")!)?.setAttribute(
            "data-logical-node",
            record.node.key,
          );
      },
      commit: () => {
        const byGroup = new Map(groups.map((group) => [group.id, group]));
        for (const node of nodes) if (node.groupId) byGroup.get(node.groupId)!.nodeIds.push(node.id);
        if (nodes.length !== this.nodeCount || edges.length !== this.edgeCount)
          throw Error("图形逻辑记录与当前原生内容不一致");
        this.spec = { ...this.spec, nodes, groups, edges };
        this.nodeModels = new Map(nodes.map((node) => [node.id, node]));
        this.layoutEdges = new Map(edges.map((edge) => [edge.id, edge]));
        if (!this.edgeScene) this.edgeModels = this.layoutEdges;
      },
    };
  }

  private async producePagedLayout(source: DiagramRecordSource, signal: AbortSignal) {
    const input = DiagramLayoutInput.create(source),
      availableWidth = this.viewport.clientWidth;
    try {
      const measuring = performance.now();
      const measure = await measureDiagramRecords(
        source,
        this.spec.profile,
        availableWidth,
        signal,
        this.componentStateRead(),
        undefined,
        (kind, record, value) => input.measured(kind, record, value, signal),
        this.semanticDomain === "gantt"
          ? (member) => projectGanttMember(member, this.figure, this.ganttPresentation)
          : undefined,
        this.preparation?.paths,
      );
      const measureMs = performance.now() - measuring,
        domainStarted = performance.now();
      for await (const record of source.records("edge", signal, true, this.preparation?.paths))
        await input.edge(record, signal);
      const reference = await input.close(
        source,
        {
          profile: this.spec.profile,
          ...(this.semanticDomain ? { domain: this.semanticDomain } : {}),
          direction: this.spec.direction,
          availableWidth,
          viewportHeight: this.viewportBudget,
          ...(this.semanticDomain === "gantt"
            ? { gantt: this.ganttPresentation, targets: [...this.preparedMemberKeys] }
            : {}),
        },
        signal,
      );
      const domainMs = performance.now() - domainStarted,
        workerStarted = performance.now();
      const result = await requestDiagramLayout<DiagramPagedResult>(
        { pagedInput: reference },
        signal,
        ({ phase, completed, total }) => {
          const label =
            (
              { placing: "分区布局", routing: "关系连线", labels: "标签放置", indexes: "几何目录" } as Record<
                string,
                string
              >
            )[phase] ?? "布局";
          this.status.textContent = `正在准备图形：${label} ${completed}${total === undefined ? "" : "/" + total}`;
        },
      );
      if (traceLayout) console.debug("[diagram timing] paged-production", JSON.stringify(result.phases));
      return {
        result,
        fonts: measure.fonts,
        availableWidth,
        measureMs,
        domainMs,
        workerMs: performance.now() - workerStarted,
      };
    } finally {
      await input.release();
    }
  }

  /** Complete components already own every native member. Domain algorithms
   * consume those measured records through their existing worker protocol. */
  private async produceNativePagedLayout(signal: AbortSignal) {
    const namespace = "staging-work:" + randomUUID(),
      input = new DiagramLayoutInput(
        {
          version: 1,
          kind: "diagram-layout-input",
          namespace,
          document: this.recordSource?.document.manifest.root ?? namespace,
          figure: this.recordSource?.figure.key ?? this.figure.id ?? namespace,
        },
        true,
      ),
      availableWidth = this.viewport.clientWidth;
    try {
      const started = performance.now(),
        measure = await this.measureNative(signal);
      for (const [kind, values, elements] of [
        ["node", measure.nodes, this.nodeElements],
        ["label", measure.labels, this.labelElements],
        ["group", measure.groupLabels, this.groupElements],
      ] as const)
        for (const value of values) {
          const element = elements.get(value.id)!;
          await input.measured(
            kind,
            { attributes: new Map([...element.attributes].map((attr) => [attr.name, attr.value])) },
            { ...value, key: value.key || "@native:" + kind + ":" + value.id },
            signal,
          );
        }
      for (const edge of this.spec.edges) await input.nativeEdge(edge, signal);
      const reference = await input.seal(
        {
          node: this.nodeCount,
          edge: this.edgeCount,
          group: measure.groupLabels.length,
          label: measure.labels.length,
        },
        {
          profile: this.spec.profile,
          domain: this.semanticDomain,
          direction: this.spec.direction,
          availableWidth,
          viewportHeight: this.viewportBudget,
          ...(this.semanticDomain === "gantt" ? { gantt: this.ganttPresentation } : {}),
        },
        signal,
      );
      const measureMs = performance.now() - started,
        workerStarted = performance.now(),
        result = await requestDiagramLayout<DiagramPagedResult>({ pagedInput: reference }, signal);
      return {
        result,
        fonts: measure.fonts,
        measureMs,
        workerMs: performance.now() - workerStarted,
        availableWidth,
      };
    } finally {
      await input.release();
    }
  }

  private async readModel(signal: AbortSignal): Promise<void> {
    if (!this.recordSource) return;
    const model = this.modelRecords();
    for (const kind of ["node", "group", "edge", "label"] as const)
      for await (const record of this.recordSource.records(kind, signal)) model.read(kind, record);
    model.commit();
  }

  private get semanticDomain():
    | "eventmodel"
    | "fishbone"
    | "mathmatrix"
    | "scale"
    | "quadrant"
    | "structure"
    | "intervals"
    | "gantt"
    | undefined {
    const domain = this.figure.dataset.dgDomain;
    return domain === "eventmodel" ||
      domain === "fishbone" ||
      domain === "mathmatrix" ||
      domain === "scale" ||
      domain === "quadrant" ||
      domain === "structure" ||
      domain === "intervals" ||
      domain === "gantt"
      ? domain
      : undefined;
  }

  /**
   * Topology cards carry prose rather than short state names. A single global
   * 260px cap makes a two-node row consume only half of a wide reader while
   * turning every responsibility into four or five lines. Measure each card's
   * intrinsic inline size first, then clamp it to a viewport-relative reading
   * width. ELK receives the resulting real boxes, so routing and empty-space
   * use are decided from the same geometry the reader sees.
   */
  private prepareTopologyWidths(): void {
    if (this.spec.profile !== "topology" || this.semanticDomain === "mathmatrix") return;
    const viewport = Math.max(320, this.viewport.clientWidth);
    const nodeCap =
      this.semanticDomain === "quadrant"
        ? quadrantNativeLabelCap(this.figure, viewport)
        : this.semanticDomain === "eventmodel"
          ? Math.max(
              180,
              Math.min(
                280,
                Math.floor(
                  (viewport - 180 - 128) / Math.min(3, Number(this.figure.dataset.eventStageCount) || 3),
                ) - 32,
              ),
            )
          : Math.min(440, Math.max(280, Math.round(viewport * 0.42)));
    prepareQuadrantNativeWidths(this.figure, viewport);
    const labelCap = Math.min(360, Math.max(220, Math.round(viewport * 0.34)));
    const nodes = [...this.figure.querySelectorAll<HTMLElement>(".dg-node")];
    const labels = [...this.figure.querySelectorAll<HTMLElement>(".dg-edge-label")];
    if (labels.length) this.membersDetransformed = true;
    for (const label of labels) {
      label.hidden = false;
      label.style.visibility = "hidden";
      label.style.transform = "none";
    }
    this.figure.classList.add("is-measuring-intrinsic");
    const scale = this.nativeScale();
    const intrinsicNodes = nodes.map((element) => Math.ceil(element.getBoundingClientRect().width / scale));
    const intrinsicLabels = labels.map((element) => Math.ceil(element.getBoundingClientRect().width / scale));
    this.figure.classList.remove("is-measuring-intrinsic");
    nodes.forEach((element, index) => {
      const width = Math.max(150, Math.min(nodeCap, intrinsicNodes[index]));
      element.style.setProperty("--dg-node-max-width", `${width}px`);
    });
    labels.forEach((element, index) => {
      const width = Math.max(120, Math.min(labelCap, intrinsicLabels[index]));
      element.style.setProperty("--dg-label-max-width", `${width}px`);
    });
    fitEventmodelShapes(nodes);
  }

  private async measureNative(signal: AbortSignal): Promise<DiagramMeasurements> {
    const fonts = diagramCssEnvironment() === null ? undefined : diagramFontEnvironment(),
      viewport = this.viewport.clientWidth;
    mutateSearchGeometry(this.figure, () => {
      if (this.semanticDomain === "intervals")
        this.figure.style.setProperty(
          "--tm-register-width",
          Math.max(180, Math.min(240, Math.round(viewport * 0.23))) + "px",
        );
      if (this.semanticDomain === "gantt") {
        this.figure.style.setProperty(
          "--gn-register-width",
          Math.max(280, Math.min(360, Math.round(viewport * 0.32))) + "px",
        );
        for (const element of [...this.groupElements.values(), ...this.nodeElements.values()])
          projectGanttMember(element, this.figure, this.ganttPresentation);
      }
      for (const element of [
        ...this.groupElements.values(),
        ...this.nodeElements.values(),
        ...this.labelElements.values(),
      ])
        element.hidden = false;
    });
    await waitForLayoutFonts(this.figure, undefined, signal);
    await decodeReadingImages(this.figure, signal, true);
    mutateSearchGeometry(this.figure, () => this.prepareTopologyWidths());
    await waitForLayoutFonts(this.figure, undefined, signal);
    const measure = mutateSearchGeometry(this.figure, () => {
      fitEventmodelShapes(this.nodeElements.values());
      return this.measurements();
    });
    if (
      fonts &&
      diagramFontEnvironment() === fonts &&
      !this.figure.querySelector('style,link[rel="stylesheet"]')
    )
      measure.fonts = fonts;
    return measure;
  }

  private measurements(): DiagramMeasurements {
    const scale = this.nativeScale();
    const measure = (element: HTMLElement) => {
      const rect = element.getBoundingClientRect();
      const box = { width: Math.ceil(rect.width / scale), height: Math.ceil(rect.height / scale) };
      const signature = diagramMemberSignature(element);
      this.measuredSizes.set(element, signature);
      const timeValues = element.querySelector<HTMLElement>(".tm-range-values");
      return {
        ...box,
        signature,
        ...(timeValues
          ? {
              timeValuesWidth:
                [...timeValues.children].reduce((sum, value) => sum + (value as HTMLElement).scrollWidth, 0) +
                8,
            }
          : {}),
      };
    };
    let labelOrdinal = 0;
    const labels = this.spec.edges.flatMap((edge) => {
      const element = this.labelElement(edge.id);
      if (!element) return [];
      element.hidden = false;
      element.style.visibility = "hidden";
      element.style.transform = "none";
      this.membersDetransformed = true;
      return [
        {
          id: edge.id,
          key: element.dataset.logicalNode ?? "",
          ordinal: labelOrdinal++,
          focusCount: diagramFocusables(element).length,
          maxWidth: element.style.getPropertyValue("--dg-label-max-width"),
          ...measure(element),
        },
      ];
    });
    return {
      // 二次布局时 stage 可能已经按 50%–70% 显示。getBoundingClientRect()
      // 返回的是缩放后尺寸，必须还原为图的逻辑坐标；否则 ELK 会再次
      // 缩小卡片与间距，大图在正文字号变化后就会出现节点重合。
      nodes: this.spec.nodes.map((node, ordinal) => ({
        id: node.id,
        key: this.nodeElement(node.id)!.dataset.logicalNode ?? "",
        ordinal,
        focusCount: diagramFocusables(this.nodeElement(node.id)!).length,
        maxWidth: this.nodeElement(node.id)!.style.getPropertyValue("--dg-node-max-width"),
        ...measure(this.nodeElement(node.id)!),
      })),
      labels,
      groupLabels: this.spec.groups.flatMap((group, ordinal) => {
        const title = this.figure.querySelector<HTMLElement>(
          `[data-dg-group="${CSS.escape(group.id)}"] > span`,
        );
        if (!title) return [];
        const style = getComputedStyle(title),
          parent = getComputedStyle(title.parentElement!);
        return [
          {
            id: group.id,
            key: this.groupElements.get(group.id)!.dataset.logicalNode ?? "",
            ordinal,
            focusCount: diagramFocusables(this.groupElements.get(group.id)!).length,
            x: (parseFloat(style.left) || 0) + (parseFloat(parent.borderLeftWidth) || 0),
            y: (parseFloat(style.top) || 0) + (parseFloat(parent.borderTopWidth) || 0),
            ...elementBox(title, scale),
            signature: diagramMemberSignature(title),
          },
        ];
      }),
    };
  }

  private nativeScale(): number {
    // A restored camera intent can precede its first DOM placement. Measure
    // the actual native stage, not the scale that will be applied afterward.
    const transform = getComputedStyle(this.stage).transform;
    if (transform === "none") return 1;
    const matrix = new DOMMatrixReadOnly(transform);
    return Math.hypot(matrix.a, matrix.b);
  }

  private componentStateRead() {
    if (this.preparation?.readState) return this.preparation.readState;
    const source = this.recordSource;
    if (!source?.document.manifest.nativeWindow) return;
    const state = logicalComponentState(source.document);
    return state.read.bind(state);
  }

  private environment(): string {
    const style = getComputedStyle(this.figure),
      root = document.documentElement,
      // The viewport width already captures an enclosing Context's reflow.
      // Paged graph records may contain unmounted Context of their own.
      includeContextOutline = !!this.recordSource || diagramContainsOpenContext(this.figure);
    return JSON.stringify([
      this.viewport.clientWidth,
      innerHeight,
      typographyRevision,
      style.fontFamily,
      style.fontSize,
      style.fontWeight,
      style.fontStretch,
      style.fontStyle,
      style.fontVariant,
      style.lineHeight,
      style.letterSpacing,
      minimapAuthorClasses(root.className),
      root.dataset.theme,
      root.classList.contains("code-light"),
      root.classList.contains("has-region-scrollbars"),
      minimapAuthorInlineStyle(root.style.cssText, includeContextOutline).cssText,
      minimapAuthorClasses(document.body.className),
      root.dataset.pageRuntime,
      devicePixelRatio,
      visualViewport?.scale ?? 1,
      diagramCssEnvironment(includeContextOutline),
      style.getPropertyValue("--topbar-h"),
    ]);
  }

  private lendFrame(figure: HTMLElement): DiagramFrame | undefined {
    if (
      !this.laidOut ||
      !this.frameValid ||
      this.figure.classList.contains("is-layout-pending") ||
      !this.edgeScene ||
      !this.memberScene ||
      this.figure.dataset.logicalNode !== figure.dataset.logicalNode
    )
      return;
    return {
      environment: this.layoutEnvironment,
      source: "retained",
      input: this.componentInput,
      width: this.graphWidth,
      height: this.graphHeight,
      layout: this.figure.dataset.dgLayout,
      edges: this.edgeScene,
      members: this.memberScene,
      fonts: this.layoutFonts,
    };
  }

  private applyFrame(frame: DiagramFrame): void {
    this.edgeScene = frame.edges;
    this.memberScene = frame.members;
    this.graphWidth = frame.width;
    this.graphHeight = frame.height;
    this.layoutFonts = frame.fonts;
    if (frame.layout) this.figure.dataset.dgLayout = frame.layout;
    else delete this.figure.dataset.dgLayout;
    this.updateDefaultScale();
  }

  private borrowNativeWindow(live: DiagramController): void {
    // Only the validated active window is copied, never a complete graph or a
    // retired subtree. Logical identities and native markup already belong to
    // this generation; private controls remain inactive until reader commit.
    for (const [source, target, selector] of [
      [live.nodeElements, this.nodeElements, ".dg-nodes"],
      [live.labelElements, this.labelElements, ".dg-labels"],
      [live.groupElements, this.groupElements, ".dg-groups"],
      [live.relationElements, this.relationElements, ".dg-relations"],
    ] as const) {
      const layer = this.figure.querySelector<HTMLElement>(selector)!;
      for (const [id, element] of source) {
        const copy = element.cloneNode(true) as HTMLElement;
        const box = live.nativeBoxes.get(element);
        if (box) this.nativeBoxes.set(copy, box);
        const signature = live.measuredSizes.get(element);
        if (signature) this.measuredSizes.set(copy, signature);
        const inset = live.titleInsets.get(element);
        if (inset) this.titleInsets.set(copy, inset);
        layer.append(copy);
        target.set(id, copy);
      }
    }
  }

  private draftOwnsView(): boolean {
    const options = this.preparation,
      intent = options?.componentPresentation;
    return Boolean(
      options?.readState &&
      (!intent ||
        (intent.owner === this.figure.dataset.logicalNode &&
          intent.key === logicalNodeAddress("diagram-view", intent.owner))),
    );
  }

  private mountedMemberElement(key: string): HTMLElement | undefined {
    if (this.events.signal.aborted || !this.figure.isConnected) return;
    const member = this.mountedMembers.get(key);
    if (!member) return;
    const element = (
      member.kind === "node"
        ? this.nodeElements
        : member.kind === "label"
          ? this.labelElements
          : this.groupElements
    ).get(member.id);
    if (
      element?.dataset.logicalNode === key &&
      this.figure.contains(element) &&
      element.closest("[data-diagram]") === this.figure
    )
      return element;
  }

  private mountedTargetMember(target: DiagramPreparationOptions["targets"][number]): string | undefined {
    if (this.events.signal.aborted || !this.figure.isConnected) return;
    const selector =
        target.kind === "owner"
          ? `#${CSS.escape(target.id)}`
          : `[data-logical-node="${CSS.escape(target.key)}"]`,
      element = this.figure.matches(selector) ? this.figure : this.figure.querySelector(selector);
    if (!element || element.closest("[data-diagram]") !== this.figure) return;
    if (element === this.figure) return this.recordSource?.figure.key;
    const member = element.closest<HTMLElement>("[data-dg-node],[data-dg-group],[data-dg-edge-label]"),
      key = member?.dataset.logicalNode;
    if (key && this.mountedMemberElement(key) === member) return key;
  }

  async prepareNative(live?: DiagramController): Promise<void> {
    const options = this.preparation!,
      started = traceLayout ? performance.now() : 0,
      liveSource = live?.recordSource,
      certifiedLive =
        live &&
        liveSource &&
        !live.events.signal.aborted &&
        live.figure.isConnected &&
        controllerByFigure.get(live.figure) === live &&
        live.figure.dataset.logicalNode === liveSource.figure.key &&
        this.figure.dataset.logicalNode === liveSource.figure.key &&
        (options.document
          ? liveSource.document === options.document
          : liveSource.document.manifest.root === logicalDocumentFromPage()?.manifest.root)
          ? live
          : undefined;
    // The active controller owns this exact generation's authenticated figure.
    // Borrow its directories, not its scalar state or layout validity.
    if (certifiedLive) this.recordSource = liveSource;
    if (!this.draftOwnsView() && live) this.pendingLogicalView = live.captureLogicalView();
    if (live) for (const key of live.protectedMemberKeys()) this.preparedMemberKeys.add(key);
    if (live) this.preparedRelationIds = live.protectedRelations();
    const frame = live?.lendFrame(this.figure);
    const environment = this.environment(),
      fonts = diagramFontEnvironment();
    if (live && frame && diagramEnvironmentMatches(frame.environment, environment, frame.fonts, fonts)) {
      this.borrowedFrame = { ...frame, environment };
    }
    await this.readSource(options.signal, certifiedLive);
    if (this.borrowedFrame && this.borrowedFrame.input !== this.componentInput)
      this.borrowedFrame = undefined;
    let missingTarget = false;
    for (const target of options.targets) {
      const selector =
          target.kind === "owner"
            ? `#${CSS.escape(target.id)}`
            : `[data-logical-node="${CSS.escape(target.key)}"]`,
        mountedTarget = options.live.querySelector<HTMLElement>(selector),
        mountedFigure = mountedTarget?.closest<HTMLElement>("[data-diagram]");
      // A mounted focus/selection already proves its actual component owner.
      // Preparing another graph must not reopen its unrelated ancestor path.
      // Unmounted targets and figures without an owner retain normal lookup.
      if (
        mountedTarget &&
        (!mountedFigure ||
          (mountedFigure.dataset.logicalNode &&
            mountedFigure.dataset.logicalNode !== this.figure.dataset.logicalNode))
      )
        continue;
      const mounted = certifiedLive?.mountedTargetMember(target);
      if (mounted) {
        if (mounted !== this.recordSource!.figure.key) {
          this.preparedMemberKeys.add(mounted);
          this.preparedTargetKeys.add(mounted);
        }
        continue;
      }
      let node =
        target.kind === "owner"
          ? await this.recordSource!.document.resolve(target.id, options.signal)
          : await this.recordSource!.document.node(target.key, options.signal);
      if (node?.key === this.recordSource!.figure.key) continue;
      let member: LogicalDocumentNode | undefined;
      while (node && node.key !== this.recordSource!.figure.key) {
        if (!member) {
          const attrs = await this.recordSource!.document.attributes(node, options.signal);
          if (attrs.some((row) => ["data-dg-node", "data-dg-group", "data-dg-edge-label"].includes(row.name)))
            member = node;
        }
        node = node.parent ? await this.recordSource!.document.node(node.parent, options.signal) : null;
      }
      if (node?.key !== this.recordSource!.figure.key) continue;
      // Passive focus/selection targets already in this exact live window
      // survive atomic reconciliation. Missing members still need a mirror.
      missingTarget ||= !live?.figure.querySelector(
        target.kind === "owner" ? `#${CSS.escape(target.id)}` : `[data-logical-node="${target.key}"]`,
      );
      if (member) {
        this.preparedMemberKeys.add(member.key);
        this.preparedTargetKeys.add(member.key);
      }
    }
    if (
      live &&
      this.borrowedFrame &&
      (options.reuseLive || options.componentPresentation) &&
      !this.draftOwnsView() &&
      this.recordSource &&
      this.recordSource.document.manifest.root === live.recordSource?.document.manifest.root &&
      !missingTarget &&
      live.matchesMemberGeometry()
    ) {
      // The article reconciler retains this exact atomic native component.
      // Its certified frame supplies the private flow/camera geometry; copying
      // its already mounted prose would only lay out the same text again.
      // Pixel capture and explicit destinations keep ordinary preparation.
      this.retainedNative = live;
      this.scale = live.scale;
      this.scaleMode = live.scaleMode;
      this.relationFrom = live.relationFrom;
      this.applyFrame(this.borrowedFrame);
      this.camera.place(live.camera.left, live.camera.top);
      this.preparedScroll = { left: this.camera.left, top: this.camera.top };
      this.pendingLogicalView = undefined;
      this.lastLogicalView = live.captureLogicalView();
      this.layoutEnvironment = environment;
      this.frameValid = true;
      this.laidOut = true;
      this.status.textContent = live.status.textContent;
      this.figure.classList.add("is-layout-ready");
      this.figure.classList.remove("is-layout-pending", "has-runtime-error");
      delete this.figure.dataset.visualLayoutDeferred;
      if (traceLayout)
        console.debug(
          "[diagram timing] layout",
          JSON.stringify({
            source: "live-window",
            ...readingLayoutIdentity(this.figure),
            reason: "native-prepare",
            private: true,
            totalMs: performance.now() - started,
            nodes: this.nodeCount,
            edges: this.edgeCount,
          }),
        );
      return;
    }
    if (traceLayout && live && this.borrowedFrame)
      console.debug(
        "[diagram timing] live-window-miss",
        JSON.stringify({
          reuseLive: Boolean(options.reuseLive),
          draft: Boolean(options.readState),
          missingTarget,
          source: this.recordSource?.document.manifest.root === live.recordSource?.document.manifest.root,
        }),
      );
    if (live && this.borrowedFrame && !this.completeNative) this.borrowNativeWindow(live);
    const read = this.componentStateRead();
    if (read && !this.borrowedFrame && this.viewport.clientWidth > 0)
      this.borrowedFrame = await this.frameStore?.read(
        this.environment(),
        this.componentInput,
        options.signal,
        fonts,
      );
    if (read) await restoreLogicalComponentFolds(this.figure, read, options.signal);
    await this.layout("native-prepare");
    options.signal.throwIfAborted();
    if (!this.laidOut && this.figure.dataset.visualLayoutDeferred !== "true")
      throw Error("图形原生准备未能完成");
    if (this.laidOut) this.preparedScroll = { left: this.camera.left, top: this.camera.top };
  }

  private activatePrepared(): void {
    this.preparation = undefined;
    this.preparationRoot = undefined;
    this.borrowedFrame = undefined;
    // Moving a private native subtree into the article can reset its scroll
    // properties. Restore the prepared camera in this same synchronous commit,
    // before listeners or persistence can observe the temporary origin.
    if (this.preparedScroll) {
      this.camera.place(this.preparedScroll.left, this.preparedScroll.top);
      this.preparedScroll = undefined;
    }
    if (this.recordSource)
      this.logicalView = new DiagramViewStore(
        this.recordSource.figure.key,
        logicalComponentState(this.recordSource.document),
      );
    this.activate();
    this.registerTarget();
    this.startResizeTracking();
    for (const key of this.preparedTargetKeys) this.retainTarget(key, this.events.signal);
    this.preparedTargetKeys.clear();
    this.preparedMemberKeys.clear();
    this.preparedRelationIds.clear();
    this.publishView(false);
    this.saveFrame();
  }

  preparationToken(): string {
    return JSON.stringify([
      this.layoutGeneration,
      this.environment(),
      this.captureLogicalView(),
      this.cameraOcclusion(),
    ]);
  }

  preparationViewToken(): string {
    // Candidate layout dependencies have their own native validation. Camera
    // ownership follows the actual view and pending commands, not a layout
    // epoch or the mounted member chosen to describe its logical anchor.
    return JSON.stringify([
      this.scaleMode,
      this.scale,
      this.pendingScroll?.left ?? this.camera.left,
      this.pendingScroll?.top ?? this.camera.top,
      this.relationFrom,
      this.cameraDestination,
      this.scaleDestination,
      this.scaleIntent,
      this.relationDestination,
      this.cameraOcclusion(),
    ]);
  }

  checkpoint(root: string): [string, unknown] | undefined {
    const source = this.recordSource;
    if (
      this.once ||
      this.preparation ||
      !this.figure.isConnected ||
      !source?.document.manifest.nativeWindow ||
      source.document.manifest.root !== root
    )
      return;
    const view = this.captureLogicalView();
    if (view) return [logicalNodeAddress("diagram-view", source.figure.key), view];
  }

  commitNative(target: HTMLElement): void {
    if (this.retainedNative) {
      if (target !== this.retainedNative.figure) throw Error("保留的图形原生窗口已经改变");
      this.destroy();
      return;
    }
    const active = controllerByFigure.get(target);
    if (active && active !== this) {
      this.adoptInto(active);
      this.destroy();
      return;
    }
    if (target !== this.figure) throw Error("图形准备与原生放置不一致");
    controllerByFigure.set(target, this);
    controllers.add(this);
    this.activatePrepared();
  }

  private adoptInto(active: DiagramController): void {
    // The article reconciler keeps an atomic component's original element.
    // Merge its prepared window instead of replacing focused/native members
    // or restarting animations in the overlapping camera area.
    const pendingView =
      !this.draftOwnsView() && active.cameraDestination
        ? { point: active.cameraDestination, presentation: active.scaleDestination }
        : undefined;
    const intent = this.preparation?.componentPresentation;
    if (
      intent?.input === "unchanged" &&
      intent.owner === this.figure.dataset.logicalNode &&
      intent.key === logicalNodeAddress("diagram-view", intent.owner)
    ) {
      if (active.presentationRequest) active.presentationRequest.adopted = true;
      active.scaleIntent = undefined;
      cancelAnimationFrame(active.presentationFrame);
      active.presentationFrame = 0;
    }
    active.cameraRequest?.abort();
    if (!pendingView) {
      active.cameraDestination = undefined;
      active.scaleDestination = undefined;
      active.camera.cancelNavigation();
      active.viewPending(false);
    }
    clearTimeout(active.viewSaveTimer);
    active.preparation = this.preparation;
    try {
      for (const control of this.figure.querySelectorAll<HTMLElement>(nativeFoldSelector)) {
        const key = control.dataset.logicalNode;
        const retained = key && active.figure.querySelector<HTMLElement>(`[data-logical-node="${key}"]`);
        if (!retained) continue;
        retained.hidden = control.hidden;
        if (retained instanceof HTMLDetailsElement && control instanceof HTMLDetailsElement)
          retained.open = control.open;
      }
      active.scale = this.scale;
      active.scaleMode = this.scaleMode;
      active.relationFrom = this.relationFrom;
      active.ganttPresentation = this.ganttPresentation;
      active.pendingScroll = undefined;
      active.pendingLogicalView = this.pendingLogicalView;
      if (this.laidOut && this.edgeScene && this.memberScene) {
        active.sceneRequest?.abort();
        active.applyFrame({
          environment: this.layoutEnvironment,
          input: this.componentInput,
          width: this.graphWidth,
          height: this.graphHeight,
          layout: this.figure.dataset.dgLayout,
          edges: this.edgeScene,
          members: this.memberScene,
          fonts: this.layoutFonts,
        });
        active.camera.place(
          this.preparedScroll?.left ?? this.camera.left,
          this.preparedScroll?.top ?? this.camera.top,
        );
        const fresh = new Map<string, HTMLElement>();
        for (const map of [this.nodeElements, this.labelElements, this.groupElements])
          for (const element of map.values()) fresh.set(element.dataset.logicalNode!, element);
        // The private owner is released after adoption. Its mutable window
        // index must not be cleared through the live owner's reference.
        active.commitMemberWindow({ wanted: new Map(this.mountedMembers), fresh });
        active.commitRelations(this.relationElements, this.relationFrom);
        active.commitEdges(this.edgeScene, this.visibleEdges);
        active.residentCamera = this.residentCamera;
        active.layoutEnvironment = this.layoutEnvironment;
        active.componentInput = this.componentInput;
        active.frameValid = this.frameValid;
        active.viewportWidth = this.viewportWidth;
        active.lastLogicalView = this.lastLogicalView;
        active.pendingLogicalView = undefined;
        active.laidOut = true;
        active.figure.classList.add("is-layout-ready");
        active.figure.classList.remove("is-layout-pending", "has-runtime-error");
        active.status.textContent = this.status.textContent;
        active.refreshGanttControls();
        delete active.figure.dataset.visualLayoutDeferred;
      } else {
        active.figure.dataset.visualLayoutDeferred = "true";
      }
      for (const key of this.preparedTargetKeys) active.retainTarget(key, active.events.signal);
      active.preparedMemberKeys.clear();
      active.preparedRelationIds.clear();
    } finally {
      active.preparation = undefined;
    }
    if (active.recordSource)
      active.logicalView = new DiagramViewStore(
        active.recordSource.figure.key,
        logicalComponentState(active.recordSource.document),
      );
    // A passive native-window commit keeps this branch's pending view intent.
    // A supplied state draft belongs to navigation/history and takes ownership
    // instead. Retry against the adopted immutable scene and logical anchor.
    if (pendingView) active.requestCamera(pendingView.point, pendingView.presentation);
    if (active.relationDestination !== undefined) active.queueSceneWindow(true);
    active.registerTarget();
    active.startResizeTracking();
    if (active.nativeResizePending) active.checkNativeResize();
    active.publishView(false);
    active.saveFrame();
  }

  private hasCurrentLayout(): boolean {
    return (
      this.laidOut &&
      this.frameValid &&
      !this.figure.classList.contains("is-layout-pending") &&
      diagramEnvironmentMatches(
        this.layoutEnvironment,
        this.environment(),
        this.layoutFonts,
        diagramFontEnvironment(),
      )
    );
  }

  retainNative(document: LogicalDocument, signal: AbortSignal): RetainedReadingComponent | undefined {
    signal.throwIfAborted();
    if (
      this.events.signal.aborted ||
      !this.figure.isConnected ||
      controllerByFigure.get(this.figure) !== this ||
      this.recordSource?.document !== document ||
      !this.lendFrame(this.figure) ||
      !this.hasCurrentLayout() ||
      !this.matchesMemberGeometry()
    )
      return;
    const token = this.preparationToken(),
      environment = reservationEnvironment(this.figure),
      calibration = ["--reader-block-header-height", "--reader-block-first-line-center"].map(
        (name) => [name, this.figure.style.getPropertyValue(name)] as const,
      );
    const validate = () => {
      signal.throwIfAborted();
      if (
        this.events.signal.aborted ||
        !this.figure.isConnected ||
        controllerByFigure.get(this.figure) !== this ||
        this.recordSource?.document !== document ||
        token !== this.preparationToken() ||
        !this.hasCurrentLayout() ||
        !this.matchesMemberGeometry() ||
        environment !== reservationEnvironment(this.figure)
      )
        throw new ReadingComponentLayoutChanged("保留图形的原生布局已经改变");
    };
    return {
      validate,
      matches: (candidate) => {
        // The empty reservation has no header to measure. Carry the live
        // shell's own optical calibration with the complete DOM it reserves;
        // inherited formatting and every other custom property still match.
        for (const [name, value] of calibration)
          if (value && !candidate.style.getPropertyValue(name)) candidate.style.setProperty(name, value);
        return (
          candidate.dataset.logicalNode === this.figure.dataset.logicalNode &&
          candidate.localName === this.figure.localName &&
          candidate.namespaceURI === this.figure.namespaceURI &&
          reservationEnvironment(candidate) === environment
        );
      },
    };
  }

  ensureLayout(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.hasCurrentLayout()) {
      // 布局仍有效但之前被测量复位过（例如隐藏期间的一次中断测量）：只补画，不重排。
      if (this.membersDetransformed) mutateSearchGeometry(this.figure, () => this.repaintCamera());
      return Promise.resolve();
    }
    return this.layout("mount", signal);
  }

  validateNative(): void {
    if (this.retainedNative) {
      this.retainedNative.validateNative();
      if (!this.retainedNative.frameValid || !this.retainedNative.matchesMemberGeometry())
        throw new ReadingComponentLayoutChanged("图形原生窗口在准备期间已经改变");
    }
    if (this.laidOut && this.camera.occlusion !== this.cameraOcclusion())
      throw new ReadingComponentLayoutChanged("图形准备期间可见阅读窗口已经改变");
    const environment = this.environment();
    if (
      this.laidOut &&
      !diagramEnvironmentMatches(
        this.layoutEnvironment,
        environment,
        this.layoutFonts,
        diagramFontEnvironment(),
      )
    ) {
      if (traceLayout)
        console.debug(
          "[diagram timing] stale",
          JSON.stringify({
            ...readingLayoutIdentity(this.figure),
            expectedWidth: JSON.parse(this.layoutEnvironment)[0],
            width: this.viewport.clientWidth,
            environmentFields: (JSON.parse(this.layoutEnvironment) as unknown[]).flatMap((value, index) =>
              value === JSON.parse(environment)[index] ? [] : [index],
            ),
          }),
        );
      throw new ReadingComponentLayoutChanged("图形准备期间排版配置已经改变");
    }
  }

  layout(reason = "explicit", signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.once && !this.preparation && this.recordSource?.document.manifest.nativeWindow) {
      this.frameValid = false;
      if (traceLayout)
        console.debug(
          "[diagram timing] invalidated",
          JSON.stringify({ ...readingLayoutIdentity(this.figure), reason, width: this.viewport.clientWidth }),
        );
      dispatchEvent(
        new CustomEvent("airi:logical-component-layout", {
          detail: { root: this.recordSource.document.manifest.root, key: this.recordSource.figure.key },
        }),
      );
      return Promise.resolve();
    }
    const previous = this.layoutCancellation,
      cancellation = new AbortController();
    this.layoutCancellation = cancellation;
    const lifetime = AbortSignal.any([
      cancellation.signal,
      this.events.signal,
      ...(signal ? [signal] : []),
      ...(this.preparation ? [this.preparation.signal] : []),
    ]);
    const job = this.performLayout(reason, lifetime).catch((error) => {
      if (!cancellation.signal.aborted && !this.events.signal.aborted) throw error;
    });
    this.layoutJob = job;
    previous?.abort();
    return this.awaitLatestLayout(job, signal);
  }

  typographyChanged(transaction = false): void {
    if (this.once || !this.figure.isConnected) return;
    if (this.recordSource?.document.manifest.nativeWindow) {
      // Mount, font notification and private preparation share the same
      // settled-font/CSS proof. A readiness epoch alone is not a new layout.
      if (this.hasCurrentLayout()) return;
      void this.layout("typography");
      return;
    }
    if (!transaction && this.layoutVisibilityDepth && this.layoutJob) {
      if (this.typographyAfterLayout) return;
      this.typographyAfterLayout = true;
      void this.awaitLatestLayout(this.layoutJob).then(() => {
        this.typographyAfterLayout = false;
        if (!this.events.signal.aborted) this.typographyChanged();
      });
      return;
    }
    if (this.viewport.checkVisibility && !this.viewport.checkVisibility({ contentVisibilityAuto: true })) {
      this.relayoutWhenVisible();
      return;
    }
    clearTimeout(this.relayoutTimer);
    // Join the reader's explicit typography transaction before its readiness
    // barrier can observe a previously ready but now stale geometry.
    if (transaction) {
      mutateSearchGeometry(this.figure, () => this.figure.classList.add("is-layout-pending"));
      void this.layout();
    } else {
      this.relayoutTimer = window.setTimeout(() => {
        void this.layout();
      }, PUBLIC_CONFIG.reader.diagram.relayoutDebounceMs);
    }
  }

  private async awaitLatestLayout(job: Promise<void>, signal?: AbortSignal): Promise<void> {
    // Different mount roots and the deferred observer share this controller.
    // Superseding a generation discards its geometry, but must not let its
    // caller report readiness before the replacing generation has committed.
    let current = job;
    let abort: (() => void) | undefined;
    const cancelled = signal
      ? new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
        })
      : undefined;
    try {
      for (;;) {
        signal?.throwIfAborted();
        await (cancelled ? Promise.race([current, cancelled]) : current);
        signal?.throwIfAborted();
        const latest = this.layoutJob;
        if (!latest || latest === current) return;
        current = latest;
      }
    } finally {
      if (abort) signal?.removeEventListener("abort", abort);
    }
  }

  private async performLayout(reason: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const started = performance.now();
    let domainMs: number,
      measureMs = 0,
      workerMs = 0,
      spatialMs = 0;
    // A skipped content-visibility subtree reports zero child boxes. Those are
    // not a new diagram layout and must never replace the last measured graph.
    if (
      this.laidOut &&
      this.viewport.checkVisibility &&
      !this.viewport.checkVisibility({ contentVisibilityAuto: true })
    ) {
      this.relayoutWhenVisible();
      return;
    }
    const flowBox = this.figure.getBoundingClientRect();
    if (flowBox.width <= 0) return;
    if (this.laidOut && !this.pendingLogicalView) this.pendingLogicalView = this.captureLogicalView();
    const generation = ++this.layoutGeneration;
    this.cameraRequest?.abort();
    const request = { signal: signal ?? this.events.signal };
    let settled = false;
    let reusedTask = false;
    if (this.layoutVisibilityDepth++ === 0) {
      this.priorVisibility = {
        value: this.figure.style.getPropertyValue("content-visibility"),
        priority: this.figure.style.getPropertyPriority("content-visibility"),
      };
      this.priorLayoutMinHeight = this.figure.dataset.readingFlowReservation
        ? JSON.parse(this.figure.dataset.readingFlowReservation)
        : {
            value: this.figure.style.getPropertyValue("min-height"),
            priority: this.figure.style.getPropertyPriority("min-height"),
          };
      delete this.figure.dataset.readingFlowReservation;
      // Revealing a skipped graph exposes its small SSR shell before the worker
      // returns. Keep the existing flow allocation through the atomic commit;
      // otherwise every later anchor moves while the diagram is still pending.
      const style = getComputedStyle(this.figure);
      const inset =
        style.boxSizing === "border-box"
          ? 0
          : [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth].reduce(
              (sum, value) => sum + (parseFloat(value) || 0),
              0,
            );
      mutateSearchViewportStyle(this.figure, () => {
        this.figure.style.setProperty("min-height", Math.max(0, flowBox.height - inset) + "px", "important");
        this.figure.style.setProperty("content-visibility", "visible", "important");
      });
    }
    try {
      this.updateViewportBudget();
      if (this.semanticDomain === "scale")
        this.figure.style.setProperty(
          "--dg-gauge-width",
          Math.max(760, this.viewport.clientWidth - 78) + "px",
        );
      mutateSearchGeometry(this.figure, () => {
        this.figure.classList.add("is-layout-pending");
        delete this.figure.dataset.visualLayoutDeferred;
        this.status.textContent = "正在计算布局…";
      });
      let environment = this.environment();
      let pagedCold = false;
      let preparedScene: DiagramEdgeScene | null = null;
      const candidate = this.borrowedFrame,
        borrowed =
          candidate &&
          diagramEnvironmentMatches(
            candidate.environment,
            environment,
            candidate.fonts,
            diagramFontEnvironment(),
          )
            ? candidate
            : undefined;
      const domainStarted = performance.now();
      if (borrowed) {
        await this.readSource(request.signal);
        domainMs = performance.now() - domainStarted;
        this.viewportWidth = this.viewport.clientWidth;
        this.committingLayout = generation;
        this.applyFrame(borrowed);
        preparedScene = borrowed.edges;
      } else {
        // Paged producers can overlap their worker startup with measurement.
        // A single native task may already have its exact geometry on disk.
        if (this.semanticDomain || needsDiagramPartitions(this.nodeCount, this.edgeCount))
          void prepareDiagramLayoutWorker().catch(() => {});
        await this.readSource(request.signal);
        const nativeSource =
          !this.completeNative &&
          this.recordSource &&
          (this.recordSource.figure.component?.records ||
            this.preparation ||
            this.memberScene ||
            !this.nodeElements.size)
            ? this.recordSource
            : null;
        if (this.semanticDomain && !nativeSource) {
          const produced = await this.produceNativePagedLayout(request.signal);
          measureMs = produced.measureMs;
          workerMs = produced.workerMs;
          domainMs = performance.now() - domainStarted - measureMs - workerMs;
          if (generation !== this.layoutGeneration || !this.figure.isConnected) return;
          const currentEnvironment = this.environment();
          if (
            !diagramEnvironmentMatches(
              environment,
              currentEnvironment,
              produced.fonts,
              diagramFontEnvironment(),
            )
          ) {
            void this.layout();
            return;
          }
          environment = currentEnvironment;
          const result = produced.result,
            edges = DiagramEdgeScene.restore(result.edges),
            members = DiagramMemberScene.restore(result.members);
          for await (const { value: member } of members.all(request.signal)) {
            const element = (
              member.kind === "node"
                ? this.nodeElements
                : member.kind === "label"
                  ? this.labelElements
                  : this.groupElements
            ).get(member.id);
            if (!element) continue;
            this.nativeBoxes.set(element, member.box);
            if (member.kind === "group") {
              // Paint the title at the inset that routing reserved for it.
              if (member.titleInset) this.titleInsets.set(element, member.titleInset);
              else this.titleInsets.delete(element);
            }
          }
          this.viewportWidth = produced.availableWidth;
          this.committingLayout = generation;
          this.prepareInitialScroll(result.firstNode, result.nearOrigin);
          this.applyFrame({
            environment,
            input: this.componentInput,
            width: result.width,
            height: result.height,
            layout: JSON.stringify(result.layout),
            edges,
            members,
            fonts: produced.fonts,
          });
          if (!this.completeNative) this.memberScene = null;
          this.placePendingScroll();
          preparedScene = edges;
        } else if (
          nativeSource?.figure.component?.records &&
          (this.semanticDomain ||
            needsDiagramPartitions(
              this.nodeCount,
              this.edgeCount,
              nativeSource.figure.component.records.group,
            ))
        ) {
          pagedCold = true;
          const produced = await this.producePagedLayout(nativeSource, request.signal);
          measureMs = produced.measureMs;
          domainMs = performance.now() - domainStarted - produced.measureMs - produced.workerMs;
          workerMs = produced.workerMs;
          if (generation !== this.layoutGeneration || !this.figure.isConnected) return;
          const currentEnvironment = this.environment();
          if (
            !diagramEnvironmentMatches(
              environment,
              currentEnvironment,
              produced.fonts,
              diagramFontEnvironment(),
            )
          ) {
            void this.layout();
            return;
          }
          environment = currentEnvironment;
          const { result } = produced;
          const edges = DiagramEdgeScene.restore(result.edges),
            members = DiagramMemberScene.restore(result.members);
          preparedScene = edges;
          this.viewportWidth = produced.availableWidth;
          this.committingLayout = generation;
          this.prepareInitialScroll(result.firstNode, result.nearOrigin);
          this.applyFrame({
            environment,
            input: this.componentInput,
            width: result.width,
            height: result.height,
            layout: JSON.stringify(result.layout),
            edges,
            members,
            fonts: produced.fonts,
          });
          this.placePendingScroll();
        } else {
          if (!nativeSource && !this.completeNative) await this.readModel(request.signal);
          // Measurement already traverses each native member record. Build the
          // current layout input during that pass instead of decoding all member
          // directories once for metadata and then again for native placement.
          const model = nativeSource ? this.modelRecords() : undefined;
          domainMs = performance.now() - domainStarted;
          const measureStarted = performance.now(),
            availableWidth = this.viewport.clientWidth,
            measure = nativeSource
              ? await measureDiagramRecords(
                  nativeSource,
                  this.spec.profile,
                  availableWidth,
                  request.signal,
                  this.componentStateRead(),
                  model!.read,
                  undefined,
                  undefined,
                  this.preparation?.paths,
                )
              : await this.measureNative(request.signal);
          measureMs = performance.now() - measureStarted;
          if (model) {
            const edgeStarted = performance.now();
            for await (const record of nativeSource!.records(
              "edge",
              request.signal,
              true,
              this.preparation?.paths,
            ))
              model.read("edge", record);
            model.commit();
            domainMs += performance.now() - edgeStarted;
          }
          const workerStarted = performance.now();
          const { result, reused } = await requestNativeLayout(
            {
              spec: this.spec,
              availableWidth,
              ...measure,
            },
            request.signal,
          );
          reusedTask = reused;
          workerMs = performance.now() - workerStarted;
          if (generation !== this.layoutGeneration || !this.figure.isConnected) return;
          const spatialStarted = performance.now();
          const [scene, members] = await this.prepareScenes(result, measure, request.signal);
          spatialMs = performance.now() - spatialStarted;
          preparedScene = scene;
          if (generation !== this.layoutGeneration || !this.figure.isConnected) return;
          const currentEnvironment = this.environment(),
            currentFonts = diagramFontEnvironment();
          if (!diagramEnvironmentMatches(environment, currentEnvironment, measure.fonts, currentFonts)) {
            void this.layout();
            return;
          }
          environment = currentEnvironment;
          this.viewportWidth = availableWidth;
          this.committingLayout = generation;
          mutateSearchGeometry(this.figure, () => {
            for (const [records, elements, property] of [
              [measure.nodes, this.nodeElements, "--dg-node-max-width"],
              [measure.labels, this.labelElements, "--dg-label-max-width"],
            ] as const)
              for (const record of records) {
                const element = elements.get(record.id);
                if (!element) continue;
                if (record.maxWidth) element.style.setProperty(property, record.maxWidth);
                if (record.signature) this.measuredSizes.set(element, record.signature);
              }
            this.applyResult(result, scene, members, measure.fonts);
          });
        }
      }
      const scene = preparedScene;
      const windowStarted = performance.now();
      await this.restoreLogicalView(request.signal);
      const target = this.preparedTargetKeys.values().next().value,
        member = target && (await this.memberScene?.get(target, request.signal));
      if (member) await this.revealMember(member, request.signal);
      else if (scene) await this.renderSceneWindow(false, undefined, request.signal);
      const windowMs = performance.now() - windowStarted;
      if (generation !== this.layoutGeneration || !this.figure.isConnected) return;
      if (
        borrowed &&
        !diagramEnvironmentMatches(environment, this.environment(), borrowed.fonts, diagramFontEnvironment())
      ) {
        this.borrowedFrame = undefined;
        void this.layout("font-environment");
        return;
      }
      if (borrowed && !this.matchesMemberGeometry()) {
        // A draft may open a member that was outside the previous camera.
        // Compare only the prepared native members, then re-enter the normal
        // producer when their real formatting no longer matches this frame.
        this.borrowedFrame = undefined;
        void this.layout("member-format");
        return;
      }
      // 原生分页与冷分页路径不经过 applyResult，相机比例键也可能没变：
      // 它们提交的新盒子只能靠这里画到位。
      if (this.membersDetransformed) mutateSearchGeometry(this.figure, () => this.repaintCamera());
      mutateSearchGeometry(this.figure, () => {
        this.laidOut = true;

        this.status.textContent =
          this.semanticDomain === "mathmatrix"
            ? "矩阵布局完成"
            : this.semanticDomain === "scale"
              ? "数值标尺布局完成"
              : this.semanticDomain === "quadrant"
                ? "象限图布局完成"
                : this.semanticDomain === "intervals"
                  ? "时间区间图布局完成"
                  : this.semanticDomain === "gantt"
                    ? "甘特图布局完成"
                    : `布局完成：${this.nodeCount} 个节点，${this.edgeCount} 条边`;
        this.figure.classList.remove("is-layout-pending", "has-runtime-error");
        this.figure.classList.add("is-layout-ready");
        delete this.figure.dataset.visualLayoutDeferred;
        settleLayout(this.figure);
      });
      settled = true;
      this.revealNativeFocus(document.activeElement);
      this.lastLogicalView = this.captureLogicalView();
      this.layoutEnvironment = environment;
      this.frameValid = true;
      // A complete private geometry is a reusable derivation even if the
      // reader has queued another presentation refinement before commit.
      // Persist its small roots before the next preparation can ask for them;
      // this never publishes a view or advances interaction history.
      await this.saveFrame();
      if (generation !== this.layoutGeneration || request.signal.aborted || !this.figure.isConnected) return;
      if (traceLayout)
        console.debug(
          "[diagram timing] layout",
          JSON.stringify({
            source:
              borrowed?.source ??
              (reusedTask
                ? "cached-task"
                : borrowed
                  ? "retained"
                  : this.completeNative
                    ? "native-cold"
                    : pagedCold
                      ? "paged-cold"
                      : "cold"),
            settledFonts: Boolean(this.layoutFonts),
            ...readingLayoutIdentity(this.figure),
            reason,
            private: Boolean(this.preparation),
            totalMs: performance.now() - started,
            domainMs,
            measureMs,
            workerMs,
            spatialMs,
            windowMs,
            nodes: this.nodeCount,
            edges: this.edgeCount,
          }),
        );
      this.startResizeTracking();
      if (scene && this.recordSource && !this.completeNative) {
        // Published records are the domain authority. These full cold-layout
        // inputs are rebuilt on demand after a real geometry invalidation.
        this.spec.nodes = [];
        this.spec.groups = [];
        this.spec.edges = [];
        this.nodeModels.clear();
        this.layoutEdges = undefined;
        this.adjacent.clear();
        this.highlights.pointer.clear();
        this.highlights.focus.clear();
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      if (generation !== this.layoutGeneration) return;
      if (this.preparation) throw error;
      mutateSearchGeometry(this.figure, () => {
        this.figure.classList.remove("is-layout-pending");
        this.figure.classList.add("has-runtime-error");
        this.status.textContent = `图形运行时错误：${error instanceof Error ? error.message : String(error)}`;
      });
      settled = true;
    } finally {
      if (this.committingLayout === generation) this.committingLayout = 0;
      // A complete native diagram cannot rebuild its spec from a paged
      // record source. Keep that authority for later typography/layout;
      // only source-backed windows can discard their cold input records.
      if (
        generation === this.layoutGeneration &&
        this.edgeScene &&
        this.recordSource &&
        !this.completeNative
      ) {
        this.layoutEdges = undefined;
        this.nodeModels.clear();
        this.spec.nodes = [];
        this.spec.edges = [];
        this.spec.groups = [];
      }
      if (--this.layoutVisibilityDepth === 0) {
        mutateSearchViewportStyle(this.figure, () => {
          if (this.priorVisibility.value)
            this.figure.style.setProperty(
              "content-visibility",
              this.priorVisibility.value,
              this.priorVisibility.priority,
            );
          else this.figure.style.removeProperty("content-visibility");
          if (this.priorLayoutMinHeight.value)
            this.figure.style.setProperty(
              "min-height",
              this.priorLayoutMinHeight.value,
              this.priorLayoutMinHeight.priority,
            );
          else this.figure.style.removeProperty("min-height");
        });
        if (this.cameraDestination && !this.preparation && generation === this.layoutGeneration)
          this.requestCamera(this.cameraDestination, this.scaleDestination);
      }
      // The view event may have fired while the graph still counted as
      // pending. Recheck reading demand after its final geometry is visible.
      if (settled && !this.once && !this.preparation && generation === this.layoutGeneration)
        dispatchEvent(new Event("airi:visual-layout-commit"));
    }
  }

  private saveFrame(): Promise<void> {
    if (this.once || !this.frameStore) return Promise.resolve();
    const frame = this.lendFrame(this.figure);
    return frame
      ? this.frameStore.save(frame).catch((error) => {
          if (error?.name !== "AbortError") console.error("[diagram frame]", error);
        })
      : Promise.resolve();
  }

  private matchesMemberGeometry(): boolean {
    for (const row of this.mountedMembers.values()) {
      const element =
        row.kind === "node"
          ? this.nodeElements.get(row.id)
          : row.kind === "label"
            ? this.labelElements.get(row.id)
            : this.groupElements.get(row.id)?.querySelector<HTMLElement>(":scope > span");
      if (!element || !row.signature) continue;
      const signature = diagramMemberSignature(element);
      if (signature !== row.signature) {
        if (traceLayout)
          console.debug(
            "[diagram timing] member-format",
            JSON.stringify({ kind: row.kind, id: row.id, expected: row.signature, actual: signature }),
          );
        return false;
      }
    }
    return true;
  }

  private async prepareScenes(
    result: LayoutResult,
    measure: DiagramMeasurements,
    signal: AbortSignal,
  ): Promise<[DiagramEdgeScene | null, DiagramMemberScene | null]> {
    if (!this.recordSource || this.once) return [null, null];
    const bounds = { x: 0, y: 0, width: result.width, height: result.height },
      scope = new AbortController(),
      abort = () => scope.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    let failed = false,
      failure: unknown;
    const prepare = async <T>(task: Promise<T>): Promise<T> => {
      try {
        return await task;
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
        scope.abort(error);
        throw error;
      }
    };
    try {
      const results = await Promise.allSettled([
        prepare(DiagramEdgeScene.build(this.edgePaints(result), scope.signal, bounds)),
        prepare(
          this.recordSource.document.manifest.nativeWindow === 1
            ? DiagramMemberScene.build(this.memberPaints(result, measure), scope.signal, bounds)
            : Promise.resolve(null),
        ),
      ]);
      signal.throwIfAborted();
      if (failed) throw failure;
      if (results[0].status !== "fulfilled" || results[1].status !== "fulfilled")
        throw Error("图形准备未能完成");
      return [results[0].value, results[1].value];
    } finally {
      signal.removeEventListener("abort", abort);
      scope.abort();
    }
  }

  private applyResult(
    result: LayoutResult,
    scene: DiagramEdgeScene | null,
    members: DiagramMemberScene | null,
    fonts?: string,
  ): void {
    this.sceneRequest?.abort();
    this.edgeScene = scene;
    this.memberScene = members;
    this.layoutFonts = fonts;
    if (result.layout) this.figure.dataset.dgLayout = JSON.stringify(result.layout);
    else delete this.figure.dataset.dgLayout;
    this.graphWidth = Math.max(1, Math.ceil(result.width));
    this.graphHeight = Math.max(1, Math.ceil(result.height));

    for (const node of result.nodes) {
      const element = this.nodeElement(node.id);
      if (element) this.nativeBoxes.set(element, node);
    }
    for (const group of result.groups) {
      const element = this.groupElements.get(group.id);
      if (!element) continue;
      this.nativeBoxes.set(element, group);
    }

    for (const id of this.activeEdges) this.setActiveEdge(id, false);
    this.edgeLayer.replaceChildren();
    this.edgeElements.clear();
    const labels = new Set<string>();
    for (const route of result.edges) {
      const label = this.labelElement(route.id);
      if (label && route.label) {
        labels.add(route.id);
        label.hidden = false;
        label.style.visibility = "visible";
        this.nativeBoxes.set(label, route.label);
      }
    }
    this.visibleEdges = scene ? [] : [...this.edgePaints(result)];
    for (const [id, label] of this.labelElements) if (!labels.has(id)) label.hidden = true;
    this.prepareInitialScroll(
      result.nodes[0],
      result.nodes.some((node) => node.x < this.camera.width && node.y < this.viewportBudget),
    );
    // Measurement hides and detransforms every label before the worker runs.
    // A relayout can keep every scale-profile input unchanged (a viewport
    // width change that leaves the graph's own width intact is repainted by
    // the camera before this commit), so the profile guard may skip the only
    // repaint that would place these freshly committed boxes. Paint them here
    // whenever the camera pipeline did not.
    const paints = this.cameraPaints;
    this.updateDefaultScale();
    this.placePendingScroll();
    if (this.cameraPaints === paints) this.repaintCamera();
    if (!scene) {
      for (const edge of this.visibleEdges) this.drawEdge(edge);
      for (const id of this.highlights.pointer) this.setActiveEdge(id, true);
      for (const id of this.highlights.focus) this.setActiveEdge(id, true);
    }
    // Equal camera state can still paint different node or route geometry.
    if (!scene) this.publishView(this.scaleMode === "readable", true);
  }

  private prepareInitialScroll(first: Point | undefined, nearOrigin: boolean): void {
    if (
      !this.laidOut &&
      !this.pendingLogicalView &&
      !this.pendingScroll &&
      this.scaleMode === "readable" &&
      !nearOrigin &&
      first
    )
      this.pendingScroll = { left: Math.max(0, first.x - 24), top: Math.max(0, first.y - 24) };
  }

  private placePendingScroll(): void {
    if (!this.pendingScroll || this.viewport.clientWidth <= 0 || this.viewport.clientHeight <= 0) return;
    this.camera.place(this.pendingScroll.left, this.pendingScroll.top);
    if (this.once)
      // Native scroll offsets are not serialized. Keep the same authored
      // camera when this inert source becomes an independent raster fragment.
      this.sizer.style.transform = `translate(${-this.viewport.scrollLeft}px, ${-this.viewport.scrollTop}px)`;
    this.pendingScroll = undefined;
  }

  private async *memberPaints(
    result: LayoutResult,
    measure: DiagramMeasurements,
  ): AsyncGenerator<DiagramMemberPaint> {
    let focusFrom = 0;
    const routes = result.edges.map((edge) => edge.points),
      routeLabels = result.edges.flatMap((edge) => (edge.label ? [edge.label] : []));
    for (const [kind, boxes, records] of [
      ["group", result.groups, measure.groupLabels],
      ["node", result.nodes, measure.nodes],
      [
        "label",
        result.edges.flatMap((edge) => (edge.label ? [{ id: edge.id, ...edge.label }] : [])),
        measure.labels,
      ],
    ] as const) {
      const byId = new Map(boxes.map((box) => [box.id, box]));
      for (const record of records) {
        const box = byId.get(record.id);
        if (!box) continue;
        const shift =
          kind === "group" && "x" in record
            ? routeClearTitleX(box, record, routes, routeLabels) - record.x
            : 0;
        yield {
          kind,
          id: record.id,
          key: record.key,
          ordinal: record.ordinal,
          box: { x: box.x, y: box.y, width: box.width, height: box.height },
          maxWidth: record.maxWidth,
          signature: record.signature,
          ...(kind === "group" && "x" in record
            ? { titleInset: { x: record.x, y: record.y, ...(shift ? { shift } : {}) } }
            : {}),
          ...(record.range ? { range: record.range } : {}),
          focusFrom,
          focusCount: record.focusCount,
        };
        focusFrom += record.focusCount;
      }
    }
  }

  private *edgePaints(result: LayoutResult): Generator<DiagramEdgePaint> {
    const nodeBoxes = new Map(result.nodes.map((node) => [node.id, node]));
    const edgeModels = this.layoutEdges ?? this.edgeModels,
      nodeModels = this.nodeModels;
    for (const route of result.edges) {
      if (route.points.length < 2) continue;
      const edge = edgeModels.get(route.id)!;
      const points = route.points.map((p) => ({ ...p }));
      const clip = (id: string, index: number) => {
        const shape = nodeModels.get(id)?.attributes?.shape;
        const box = nodeBoxes.get(id);
        if (!box || !shape) return;
        const adjacent = points[index === 0 ? 1 : points.length - 2];
        const bounds = {
          x: box.x + box.width * 0.01,
          y: box.y + box.height * 0.01,
          width: box.width * 0.98,
          height: box.height * 0.98,
          shape,
        };
        points[index] = orthogonalShapeBoundary(bounds, points[index], adjacent, {
          cap: box.height * 0.11,
          round: Math.min(box.width, box.height) * 0.08,
        });
      };
      clip(edge.source, 0);
      clip(edge.target, points.length - 1);
      yield {
        id: edge.id,
        ordinal: edge.ordinal,
        source: edge.source,
        target: edge.target,
        kind: edge.kind,
        hot: edge.hot,
        ...(edge.noArrow ? { noArrow: true } : {}),
        attributes: edge.attributes,
        ...(edge.native ? { native: edge.native } : {}),
        points,
        ...(route.label ? { label: route.label } : {}),
      };
    }
  }

  private drawEdge(edge: DiagramEdgePaint, before: Node | null = null): void {
    const group = document.createElementNS(SVG_NS, "g");
    if (!edge.decorative) group.dataset.dgEdge = edge.id;
    group.setAttribute("class", `dg-edge dg-edge-${edge.kind}${edge.hot ? " is-hot" : ""}`);
    group.classList.toggle("is-active", this.activeEdges.has(edge.id));
    group.classList.toggle("dg-time-grid", !!edge.decorative && /^@(timing|gantt)-grid:/u.test(edge.id));
    group.classList.toggle("dg-time-ruler", !!edge.decorative && /^@gantt-(ruler|minor:)/u.test(edge.id));
    this.edgeElements.set(edge.id, group);
    this.paintEdge(edge, group);
    this.edgeLayer.insertBefore(group, before);
  }

  private drawingBand(): Box {
    return {
      x: this.camera.horizontal.origin / this.scale,
      y: this.camera.vertical.origin / this.scale,
      width: this.camera.horizontal.length / this.scale,
      height: this.camera.vertical.length / this.scale,
    };
  }

  private paintEdge(edge: DiagramEdgePaint, group: SVGGElement): void {
    let strokes = group.querySelector<SVGGElement>(":scope > .dg-edge-segments");
    if (!strokes) {
      strokes = document.createElementNS(SVG_NS, "g");
      strokes.classList.add("dg-edge-segments");
      group.append(strokes);
    }
    let stem = group.querySelector<SVGGElement>(":scope > .dg-label-attachment");
    if (!stem) {
      stem = document.createElementNS(SVG_NS, "g");
      stem.classList.add("dg-label-attachment");
      group.append(stem);
    }
    const band = this.drawingBand(),
      label = edge.label ? { ...edge.label, x: edge.label.x - band.x, y: edge.label.y - band.y } : undefined,
      same = (a: Point, b: Point) => Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6,
      pieces = diagramPathWindow(edge.points, band).flatMap((piece) =>
        relationWirePieces(piece.points, label).map((part) => ({
          ...part,
          offset: piece.offset + part.offset,
          first: piece.first && same(part.points[0], piece.points[0]),
          last: piece.last && same(part.points.at(-1)!, piece.points.at(-1)!),
        })),
      );
    const marker = edge.kind === "emphasis" ? this.markerIds.emphasis : this.markerIds.normal;
    for (let index = 0; index < pieces.length; index++) {
      const piece = pieces[index],
        data = pathData(piece.points);
      let visual = strokes.children[index * 2] as SVGPathElement | undefined,
        hit = strokes.children[index * 2 + 1] as SVGPathElement | undefined;
      if (!visual || !hit) {
        visual = createPath("dg-edge-line", data);
        hit = createPath("dg-edge-hit", data);
        strokes.append(visual, hit);
      } else {
        visual.setAttribute("d", data);
        hit.setAttribute("d", data);
      }
      hit.style.pointerEvents = edge.decorative ? "none" : "";
      if (piece.last && !edge.noArrow) visual.setAttribute("marker-end", `url(#${marker})`);
      else visual.removeAttribute("marker-end");
      if (piece.first && edge.kind === "bidirectional")
        visual.setAttribute("marker-start", `url(#${marker})`);
      else visual.removeAttribute("marker-start");
      visual.style.strokeDashoffset = edge.kind === "weak" ? String(piece.offset) : "";
      if (edge.attributes?.color)
        visual.style.stroke = edge.attributes.color.startsWith("#")
          ? edge.attributes.color
          : `var(--${({ operation: "accent", overview: "ctx-overview", source: "link", structure: "structure-secondary", success: "ctx-success", warning: "ctx-retry", failure: "ctx-failure" } as Record<string, string>)[edge.attributes.color]})`;
    }
    while (strokes.children.length > pieces.length * 2) strokes.lastElementChild!.remove();
    const attachment = relationLabelStem(edge.labelRoute ?? edge.points, edge.label),
      segments = attachment.length > 1 ? diagramPathWindow(attachment, this.drawingBand()) : [];
    while (stem.children.length > segments.length) stem.lastElementChild!.remove();
    for (let i = 0; i < segments.length; i++) {
      const data = pathData(segments[i].points),
        path = stem.children[i] as SVGPathElement | undefined;
      if (path) path.setAttribute("d", data);
      else stem.append(createPath("dg-label-leader", data));
    }
  }

  private paintMember(element: HTMLElement, box: Box, group: boolean): void {
    const band = this.drawingBand(),
      visible =
        box.x <= band.x + band.width &&
        box.x + box.width >= band.x &&
        box.y <= band.y + band.height &&
        box.y + box.height >= band.y;
    element.style.visibility = visible ? "visible" : "hidden";
    if (!visible) {
      element.style.transform = "translate(0px, 0px)";
      return;
    }
    if (!group) {
      if (this.semanticDomain === "gantt" && element.classList.contains("gn-task")) {
        element.classList.toggle("gn-outside-window", !!box.timeSpan?.hidden);
        element.classList.toggle("gn-clipped-start", !!box.timeSpan?.clippedStart);
        element.classList.toggle("gn-clipped-end", !!box.timeSpan?.clippedEnd);
      }
      const range = element.querySelector<HTMLElement>(":scope > .tm-range");
      if (range && box.timeSpan) {
        const span = box.timeSpan;
        range.hidden = !!span.hidden;
        range.style.left = span.left + "px";
        range.style.width = span.width + "px";
        range.classList.toggle("tm-clipped-start", !!span.clippedStart);
        range.classList.toggle("tm-clipped-end", !!span.clippedEnd);
        const values = range.querySelector<HTMLElement>(".tm-range-values")!;
        values.style.visibility =
          !span.clippedStart && !span.clippedEnd && span.width >= (span.valuesWidth ?? 0)
            ? "visible"
            : "hidden";
      }
      element.style.transform = `translate(${box.x - band.x}px, ${box.y - band.y}px)`;
      return;
    }
    const left = Math.max(box.x, band.x),
      top = Math.max(box.y, band.y),
      right = Math.min(box.x + box.width, band.x + band.width),
      bottom = Math.min(box.y + box.height, band.y + band.height),
      timeMark = element.dataset.dgTimingKind === "summary",
      clippedStart =
        timeMark &&
        this.semanticDomain === "gantt" &&
        this.ganttPresentation.from !== undefined &&
        Number(element.dataset.dgTimingStart) < this.ganttPresentation.from,
      clippedEnd =
        timeMark &&
        this.semanticDomain === "gantt" &&
        this.ganttPresentation.to !== undefined &&
        Number(element.dataset.dgTimingEnd) > this.ganttPresentation.to;
    Object.assign(element.style, {
      transform: `translate(${left - band.x}px, ${top - band.y}px)`,
      width: `${right - left}px`,
      height: `${bottom - top}px`,
      borderLeftColor: left > box.x || clippedStart ? "transparent" : "",
      borderRightColor: right < box.x + box.width || clippedEnd ? "transparent" : "",
      borderTopColor: top > box.y ? "transparent" : "",
      borderBottomColor: bottom < box.y + box.height ? "transparent" : "",
      borderTopLeftRadius: left > box.x || top > box.y ? "0" : "",
      borderTopRightRadius: right < box.x + box.width || top > box.y ? "0" : "",
      borderBottomLeftRadius: left > box.x || bottom < box.y + box.height ? "0" : "",
      borderBottomRightRadius: right < box.x + box.width || bottom < box.y + box.height ? "0" : "",
    });
    element.style.setProperty("--dg-group-origin-x", `${box.x - left}px`);
    element.style.setProperty("--dg-group-origin-y", `${box.y - top}px`);
    if (box.labelWidth !== undefined) element.style.setProperty("--dg-label-width", `${box.labelWidth}px`);
    const title = element.querySelector<HTMLElement>(":scope > span");
    if (title) {
      if (box.labelWidth !== undefined) title.style.width = box.labelWidth + "px";
      const signature = this.measuredSizes.get(element) ?? this.measuredSizes.get(title),
        size = signature ? signature.split("x").map(Number) : [title.offsetWidth, title.offsetHeight];
      const inset = this.titleInsets.get(element) ?? { x: 14, y: 10 },
        stage = element.classList.contains("dg-eventmodel-stage"),
        shift = inset.shift ?? 0,
        x = stage
          ? `calc(${box.x - left}px + clamp(0px, calc(var(--dg-event-camera-x, 0px) - ${box.x}px), ${Math.max(0, box.width - inset.x - size[0] - 14)}px))`
          : `${box.x - left + shift}px`;
      const titleVisible =
        (stage || box.x + inset.x + shift + (box.labelWidth ?? size[0]) >= band.x) &&
        box.y + inset.y + size[1] >= band.y;
      title.style.left = `${inset.x}px`;
      title.style.top = `${inset.y}px`;
      title.style.visibility = titleVisible ? "visible" : "hidden";
      title.style.transform = titleVisible ? `translate(${x}, ${box.y - top}px)` : "none";
    }
  }

  private updateEventStageCamera(): void {
    const x = `${this.cameraRange(0).x}px`;
    if (this.stage.style.getPropertyValue("--dg-event-camera-x") !== x)
      this.stage.style.setProperty("--dg-event-camera-x", x);
  }

  private repaintCamera(): void {
    this.cameraPaints++;
    if (this.semanticDomain === "eventmodel") this.updateEventStageCamera();
    this.membersDetransformed = false;
    const inset = Math.max(0, (this.camera.width - this.graphWidth * this.scale) / 2),
      pitch = 24 * this.scale;
    Object.assign(this.stage.style, {
      left: `${inset}px`,
      width: "1px",
      height: "1px",
      transformOrigin: "top left",
      transform: `scale(${this.scale})`,
    });
    this.svg.setAttribute("viewBox", "0 0 1 1");
    this.svg.setAttribute("width", "1");
    this.svg.setAttribute("height", "1");
    this.sizer.style.overflow = "clip";
    this.sizer.style.contain = "size layout paint";
    const gridLeft = Math.max(0, inset - this.camera.horizontal.origin),
      gridWidth = Math.max(
        0,
        Math.min(
          this.camera.horizontal.length,
          inset + this.graphWidth * this.scale - this.camera.horizontal.origin,
        ) - gridLeft,
      ),
      gridHeight = Math.max(
        0,
        Math.min(this.camera.vertical.length, this.graphHeight * this.scale - this.camera.vertical.origin),
      );
    for (const [name, value] of Object.entries({
      left: gridLeft,
      width: gridWidth,
      height: gridHeight,
      pitch,
      line: this.scale,
      x: (inset - this.camera.horizontal.origin - gridLeft) % pitch,
      y: -this.camera.vertical.origin % pitch,
    }))
      this.sizer.style.setProperty(`--dg-grid-${name}`, `${value}px`);
    for (const [map, group] of [
      [this.nodeElements, false],
      [this.labelElements, false],
      [this.groupElements, true],
    ] as const)
      for (const element of map.values()) {
        const box = this.nativeBoxes.get(element);
        if (box) this.paintMember(element, box, group);
      }
    for (const edge of this.visibleEdges) {
      const group = this.edgeElements.get(edge.id);
      if (group) this.paintEdge(edge, group);
    }
  }

  private cameraRange(overscan = 1): Box {
    const width = this.camera.width / this.scale,
      height = this.viewport.clientHeight / this.scale,
      inset = Math.max(0, (this.camera.width - this.graphWidth * this.scale) / 2);
    return {
      x: (this.camera.left - inset) / this.scale - width * overscan,
      y: this.camera.top / this.scale - height * overscan,
      width: width * (1 + 2 * overscan),
      height: height * (1 + 2 * overscan),
    };
  }

  private nativeMemberBox(element: HTMLElement): Box {
    const known = this.nativeBoxes.get(element);
    if (known) return { ...known, width: element.offsetWidth, height: element.offsetHeight };
    const rect = element.getBoundingClientRect(),
      viewport = this.viewport.getBoundingClientRect(),
      inset = Math.max(0, (this.camera.width - this.graphWidth * this.scale) / 2);
    return {
      x: (rect.left - viewport.left - this.viewport.clientLeft + this.camera.left - inset) / this.scale,
      y: (rect.top - viewport.top - this.viewport.clientTop + this.camera.top) / this.scale,
      width: rect.width / this.scale,
      height: rect.height / this.scale,
    };
  }
  private captureLogicalView(): DiagramLogicalView | undefined {
    if (this.pendingLogicalView && (this.figure.dataset.visualLayoutDeferred === "true" || !this.laidOut))
      return this.pendingLogicalView;
    if (!this.viewport.clientWidth || !this.viewport.clientHeight)
      return this.pendingLogicalView ?? this.lastLogicalView;
    const camera = this.cameraRange(0),
      x = camera.x + camera.width / 2,
      y = camera.y + camera.height / 2;
    let member: { key: string; box: Box } | undefined,
      distance = Infinity;
    for (const row of this.mountedMembers.values()) {
      if (row.kind === "group") continue;
      const dx = x - Math.max(row.box.x, Math.min(x, row.box.x + row.box.width)),
        dy = y - Math.max(row.box.y, Math.min(y, row.box.y + row.box.height)),
        next = dx * dx + dy * dy;
      if (next < distance) {
        member = row;
        distance = next;
      }
    }
    if (!member) {
      const element = this.nodeElements.values().next().value as HTMLElement | undefined;
      if (!element?.dataset.logicalNode) return;
      member = { key: element.dataset.logicalNode, box: this.nativeMemberBox(element) };
    }
    return (this.lastLogicalView = {
      version: 1,
      kind: "diagram-view",
      baseline: figureCameraIsBaseline({
        mode: this.scaleMode,
        scale: this.scale,
        left: this.pendingScroll?.left ?? this.camera.left,
        top: this.pendingScroll?.top ?? this.camera.top,
        relations: this.relationFrom,
      }),
      mode: this.scaleMode,
      scale: this.scale,
      ...(this.relationFrom ? { relations: this.relationFrom } : {}),
      anchor: {
        key: member.key,
        x: (x - member.box.x) / Math.max(1, member.box.width),
        y: (y - member.box.y) / Math.max(1, member.box.height),
      },
    });
  }
  private async restoreLogicalView(signal: AbortSignal): Promise<void> {
    const view = this.pendingLogicalView;
    if (!view) return;
    this.relationFrom = view.relations ?? 0;
    // A baseline view is an explicit default camera choice, not a geometric
    // anchor from a previous viewport. Reprojecting that old anchor can turn
    // a certified baseline into a pan after resize or history restoration.
    if (view.baseline === true && view.mode === "readable" && view.scale === 1 && !view.relations) {
      this.camera.place(0, 0);
      this.pendingLogicalView = undefined;
      return;
    }
    let box = (await this.memberScene?.get(view.anchor.key, signal))?.box;
    if (!box && this.recordSource) {
      const node = await this.recordSource.document.node(view.anchor.key, signal),
        attributes = new Map(
          (await this.recordSource.document.attributes(node, signal)).map((a) => [a.name, a.value]),
        );
      const element =
        this.nodeElements.get(attributes.get("data-dg-node") ?? "") ??
        this.labelElements.get(attributes.get("data-dg-edge-label") ?? "");
      if (element) box = this.nativeMemberBox(element);
    }
    signal.throwIfAborted();
    if (!box) throw Error("图形逻辑读点尚未准备");
    this.camera.place(
      (box.x + box.width * view.anchor.x) * this.scale +
        Math.max(0, (this.camera.width - this.graphWidth * this.scale) / 2) -
        this.camera.width / 2,
      (box.y + box.height * view.anchor.y) * this.scale - this.viewport.clientHeight / 2,
    );
    this.pendingLogicalView = undefined;
  }
  private saveLogicalView(): void {
    if (
      this.preparation ||
      this.presentationRequest ||
      this.scaleIntent ||
      !this.laidOut ||
      !this.logicalView
    )
      return;
    const view = this.captureLogicalView();
    if (view)
      this.viewWriting = this.logicalView.save(view).catch((error) => {
        console.error("[diagram view]", error);
      });
  }

  private protectedMemberKeys(): Set<string> {
    const keys = new Set(this.preparedMemberKeys);
    const remember = (node: Node | null | undefined) => {
      const element = node instanceof Element ? node : node?.parentElement;
      const member = element?.closest<HTMLElement>("[data-dg-node],[data-dg-group],[data-dg-edge-label]");
      if (member && this.figure.contains(member) && member.dataset.logicalNode)
        keys.add(member.dataset.logicalNode);
    };
    const selection = getSelection();
    remember(document.activeElement);
    remember(selection?.anchorNode);
    remember(selection?.focusNode);
    remember(this.nodeElements.get(this.sceneHighlights.pointer.node ?? ""));
    remember(this.labelElements.get(this.sceneHighlights.pointer.edge ?? ""));
    for (const pin of this.figure.querySelectorAll(
      '[data-dsl-detail-trigger][aria-expanded="true"],.dsl-detail-pin[aria-expanded="true"]',
    ))
      remember(pin);
    for (const lease of this.targetMembers) keys.add(lease.key);
    return keys;
  }

  private async prepareMemberWindow(
    camera: Box,
    signal: AbortSignal,
  ): Promise<{ wanted: Map<string, DiagramMemberPaint>; fresh: Map<string, HTMLElement> } | null> {
    const scene = this.memberScene,
      source = this.recordSource;
    if (!scene || !source) return null;
    if (this.completeNative && this.completeMemberScene === scene) return null;
    const wanted = new Map<string, DiagramMemberPaint>(),
      fresh = new Map<string, HTMLElement>();
    if (this.completeNative) {
      for await (const { value: member } of scene.all(signal))
        if (!member.suppressed) wanted.set(member.key, member);
    } else for await (const member of scene.range(camera, signal)) wanted.set(member.key, member);
    for (const key of this.protectedMemberKeys())
      if (!wanted.has(key)) {
        const member = await scene.get(key, signal);
        if (member) wanted.set(key, member);
      }
    let batch: DiagramMemberPaint[] = [];
    const prepare = async () => {
      const root = await source.prepareMemberKeys(batch, signal, this.preparation?.paths);
      const read = this.componentStateRead();
      if (read) await restoreLogicalComponentFolds(root, read, signal);
      for (const member of batch) {
        const element = root.querySelector<HTMLElement>(`[data-logical-node="${member.key}"]`);
        if (!element) throw Error("图形成员窗口未能准备");
        element.remove();
        fresh.set(member.key, element);
      }
      batch = [];
    };
    const ordered = [...wanted.values()].sort((a, b) =>
      a.kind === b.kind ? a.ordinal - b.ordinal : a.kind < b.kind ? -1 : 1,
    );
    for (const member of ordered) {
      const map =
        member.kind === "node"
          ? this.nodeElements
          : member.kind === "label"
            ? this.labelElements
            : this.groupElements;
      if (map.get(member.id)?.dataset.logicalNode === member.key) continue;
      batch.push(member);
      if (batch.length === 16) await prepare();
    }
    if (batch.length) await prepare();
    return { wanted, fresh };
  }

  private commitMemberWindow(prepared: {
    wanted: Map<string, DiagramMemberPaint>;
    fresh: Map<string, HTMLElement>;
  }): void {
    const started = traceLayout ? performance.now() : 0;
    let releaseMs = 0,
      paintMs = 0,
      placeMs = 0;
    const { wanted, fresh } = prepared;
    const retired = this.completeNative
      ? []
      : [this.groupElements, this.nodeElements, this.labelElements].flatMap((map) =>
          [...map.values()].filter((element) => !wanted.has(element.dataset.logicalNode!)),
        );
    releaseSearchProjectionBindings(retired);
    const bindingsReady = traceLayout ? performance.now() : 0;
    for (const [kind, map, selector] of [
      ["group", this.groupElements, ".dg-groups"],
      ["node", this.nodeElements, ".dg-nodes"],
      ["label", this.labelElements, ".dg-labels"],
    ] as const) {
      const layer = this.stage.querySelector<HTMLElement>(selector)!;
      const releasing = traceLayout ? performance.now() : 0;
      for (const [id, element] of map)
        if (!wanted.has(element.dataset.logicalNode!)) {
          if (this.completeNative) element.hidden = true;
          else {
            this.resizeObserver?.unobserve(element);
            releaseLogicalReadingNode(element);
            map.delete(id);
          }
        }
      if (traceLayout) releaseMs += performance.now() - releasing;
      const rows = [...wanted.values()]
        .filter((row) => row.kind === kind)
        .sort((a, b) => a.ordinal - b.ordinal);
      let before = layer.firstElementChild;
      for (const row of rows) {
        const painting = traceLayout ? performance.now() : 0;
        const element = map.get(row.id) ?? fresh.get(row.key)!;
        // The certified native signature is available before placement. In
        // particular, group-title visibility must not alternate style writes
        // with forced title layout once per group during the atomic commit.
        if (row.signature) this.measuredSizes.set(element, row.signature);
        if (row.titleInset) this.titleInsets.set(element, row.titleInset);
        mutateSearchGeometry(element, () => {
          element.hidden = false;
          if (this.semanticDomain === "gantt")
            projectGanttMember(element, this.figure, this.ganttPresentation);
          this.nativeBoxes.set(element, row.box);
          if (row.maxWidth)
            element.style.setProperty(
              kind === "node" ? "--dg-node-max-width" : "--dg-label-max-width",
              row.maxWidth,
            );
          // The bounded measurement sandbox fits text inside semantic event
          // shapes. Fresh native windows must retain that measured height;
          // otherwise the shape shrinks, ResizeObserver requests another
          // layout, and a just-prepared remote target loses its camera.
          if (
            kind === "node" &&
            this.figure.dataset.dgDomain === "eventmodel" &&
            ["diamond", "circle"].includes(element.dataset.dgShape ?? "")
          )
            element.style.height = row.box.height + "px";
          if (kind === "label") {
            element.hidden = false;
            element.style.visibility = "visible";
          }
          if (kind === "node") {
            element.classList.toggle("is-edge-active", (this.activeNodes.get(row.id) ?? 0) > 0);
            element.classList.toggle("sd-interface-end", !!row.interfaceEnd);
          }
          if (kind === "label") element.classList.toggle("is-active", this.activeEdges.has(row.id));
          this.paintMember(element, row.box, kind === "group");
        });
        const painted = traceLayout ? performance.now() : 0;
        if (element !== before) placeLogicalReadingNode(layer, element, before);
        before = element.nextElementSibling;
        if (traceLayout) {
          paintMs += painted - painting;
          placeMs += performance.now() - painted;
        }
        if (!map.has(row.id)) {
          map.set(row.id, element);
          if (kind !== "group") this.resizeObserver?.observe(element);
        }
      }
    }
    this.mountedMembers = wanted;
    if (this.completeNative) this.completeMemberScene = this.memberScene;
    this.figure.dataset.dgMountedMembers = String(wanted.size);
    this.refreshGanttControls();
    if (traceLayout)
      console.debug(
        "[diagram timing] member-commit",
        JSON.stringify({
          retired: retired.length,
          members: wanted.size,
          bindingsMs: bindingsReady - started,
          releaseMs,
          paintMs,
          placeMs,
        }),
      );
  }

  private renderSceneWindow(
    force = false,
    destination?: Box,
    external?: AbortSignal,
    placement?: FigureScrollPoint,
    presentation?: DiagramPresentation,
  ): Promise<void> {
    const job = this.performSceneWindow(force, destination, external, placement, presentation);
    this.sceneJob = job;
    return (async () => {
      let current = job;
      for (;;) {
        await current;
        const latest = this.sceneJob;
        if (!latest || latest === current) return;
        current = latest;
      }
    })();
  }

  private relationPageStart(from: number): number {
    const last = Math.max(0, Math.floor((this.edgeCount - 1) / relationPageSize) * relationPageSize);
    return Math.min(last, Math.max(0, Math.floor(from / relationPageSize) * relationPageSize));
  }

  private updateRelationControls(): void {
    const layer = this.figure.querySelector<HTMLElement>(".dg-relations")!;
    let browser = layer.parentElement!;
    if (!browser.classList.contains("dg-relation-browser")) {
      browser = document.createElement("div");
      browser.className = "dg-relation-browser";
      browser.dataset.searchIgnore = "";
      wrapSearchPresentation(layer, browser);
      const controls = document.createElement("nav"),
        status = document.createElement("output"),
        page = document.createElement("input"),
        go = document.createElement("button");
      controls.className = "dg-relation-controls";
      controls.setAttribute("aria-label", "图中关系分页");
      status.dataset.dgRelationStatus = "";
      status.setAttribute("aria-live", "polite");
      page.type = "number";
      page.min = "1";
      page.max = String(Math.ceil(this.edgeCount / relationPageSize));
      page.step = "1";
      page.required = true;
      page.dataset.dgRelationPage = "";
      page.setAttribute("aria-label", "关系页码");
      go.type = "button";
      go.classList.add("tb-btn");
      go.dataset.dgRelationGo = "";
      go.textContent = "前往关系页";
      for (const [step, text] of [
        [-1, "上一组关系"],
        [1, "下一组关系"],
      ] as const) {
        const button = document.createElement("button");
        button.type = "button";
        button.classList.add("tb-btn");
        button.dataset.dgRelationStep = String(step);
        button.textContent = text;
        controls.append(button);
      }
      controls.prepend(status);
      controls.append(page, go);
      // Runtime controls contribute no authored/searchable text.
      mutateSearchGeometry(browser, () => browser.prepend(controls));
    }
    const controls = browser.querySelector<HTMLElement>(".dg-relation-controls")!;
    controls.hidden = this.edgeCount <= relationPageSize;
    const toolbar = this.figure.querySelector<HTMLElement>(".dg-domain-toolbar")!;
    if (this.edgeCount > relationPageSize) toolbar.hidden = false;
    if (this.edgeCount > relationPageSize && !toolbar.querySelector("[data-dg-relation-browse]")) {
      const button = document.createElement("button");
      button.type = "button";
      button.classList.add("tb-btn");
      button.dataset.dgRelationBrowse = "";
      button.dataset.searchIgnore = "";
      button.textContent = "查看关系";
      button.title = "按原文顺序翻阅全部关系";
      mutateSearchGeometry(toolbar, () => toolbar.append(button));
    }
    controls.setAttribute("aria-busy", String(this.relationDestination !== undefined));
    const page = controls.querySelector<HTMLInputElement>("[data-dg-relation-page]")!;
    if (document.activeElement !== page)
      page.value = String(Math.floor((this.relationDestination ?? this.relationFrom) / relationPageSize) + 1);
    browser.querySelector<HTMLOutputElement>("[data-dg-relation-status]")!.value =
      `关系 ${this.edgeCount ? this.relationFrom + 1 : 0}–${Math.min(this.edgeCount, this.relationFrom + relationPageSize)}，共 ${this.edgeCount} 条`;
    for (const button of controls.querySelectorAll<HTMLButtonElement>("[data-dg-relation-step]")) {
      const selected = this.relationDestination ?? this.relationFrom;
      const next = this.relationPageStart(
        selected + Number(button.dataset.dgRelationStep) * relationPageSize,
      );
      // aria-disabled retains the user's focus when reaching either endpoint.
      button.setAttribute("aria-disabled", String(next === selected));
    }
  }

  private requestRelationPage(from: number): void {
    if (!this.memberScene || !this.recordSource?.figure.component?.records) return;
    from = this.relationPageStart(from);
    if (from === (this.relationDestination ?? this.relationFrom)) return;
    this.relationDestination = from;
    this.updateRelationControls();
    void this.renderSceneWindow(true).catch((error) => {
      if (this.relationDestination === from) {
        this.relationDestination = undefined;
        this.updateRelationControls();
      }
      if (!this.events.signal.aborted) console.error("[diagram relations]", error);
    });
  }

  private goToRelationPage(): void {
    const input = this.figure.querySelector<HTMLInputElement>("[data-dg-relation-page]");
    if (input?.reportValidity()) this.requestRelationPage((Number(input.value) - 1) * relationPageSize);
  }

  private bindRelationNavigation(): void {
    this.figure.addEventListener(
      "click",
      (event) => {
        const target = event.target as Element | null;
        if (target?.closest("[data-dg-relation-browse]")) {
          this.figure
            .querySelector<HTMLElement>('.dg-relation-controls [aria-disabled="false"]')
            ?.focus({ preventScroll: true });
          return;
        }
        if (target?.closest("[data-dg-relation-go]")) {
          this.goToRelationPage();
          return;
        }
        const button = target?.closest<HTMLElement>("[data-dg-relation-step]");
        if (!button) return;
        this.requestRelationPage(
          (this.relationDestination ?? this.relationFrom) +
            Number(button.dataset.dgRelationStep) * relationPageSize,
        );
      },
      { signal: this.events.signal },
    );
    this.figure.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Enter" && (event.target as Element | null)?.matches("[data-dg-relation-page]")) {
          event.preventDefault();
          this.goToRelationPage();
        }
        if (event.key === "Escape" && (event.target as Element | null)?.closest(".dg-relation-browser"))
          this.viewport.focus({ preventScroll: true });
      },
      { signal: this.events.signal },
    );
  }

  private protectedRelations(): Map<string, number> {
    const wanted = new Map(this.preparedRelationIds),
      selection = getSelection();
    for (const node of [document.activeElement, selection?.anchorNode, selection?.focusNode]) {
      const element = node instanceof Element ? node : node?.parentElement,
        relation = element?.closest<HTMLElement>("[data-dg-edge-record]");
      if (relation && this.figure.contains(relation)) {
        const ordinal = Number(relation.getAttribute("aria-posinset")) - 1;
        if (ordinal >= 0) wanted.set(relation.dataset.dgEdgeRecord!, ordinal);
      }
    }
    return wanted;
  }

  private async prepareRelations(
    edges: DiagramEdgePaint[],
    signal: AbortSignal,
  ): Promise<{ rows: Map<string, HTMLElement>; from?: number } | null> {
    const source = this.recordSource;
    if (!source || !this.memberScene) return null;
    const paged = source.figure.component?.records !== undefined,
      from = paged ? this.relationPageStart(this.relationDestination ?? this.relationFrom) : undefined,
      wanted = new Map<string, { ordinal: number; native?: DiagramNativeReference }>(),
      result = new Map<string, HTMLElement>();
    if (from !== undefined) {
      if (this.completeNative)
        for (const edge of this.spec.edges.slice(from, from + relationPageSize))
          wanted.set(edge.id, { ordinal: edge.ordinal });
      else
        for await (const record of source.recordRange(
          "edge",
          from,
          Math.min(this.edgeCount, from + relationPageSize),
          signal,
          true,
          this.preparation?.paths,
        ))
          wanted.set(record.attributes.get("data-dg-edge-record")!, {
            ordinal: record.ordinal,
            native: { key: record.node.key, range: record.range },
          });
    } else for (const edge of edges) wanted.set(edge.id, { ordinal: edge.ordinal, native: edge.native });
    for (const [id, ordinal] of this.protectedRelations())
      if (!wanted.has(id)) wanted.set(id, { ordinal, native: undefined });
    let batch: { id: string; ordinal: number; native?: DiagramNativeReference }[] = [];
    const prepare = async () => {
      const records = await Promise.all(
        batch.map(async ({ id, native, ordinal }) => {
          if (native) return { ...native, kind: "edge" as const, ordinal };
          const record = await source.get("edge", id, signal, this.preparation?.paths);
          if (!record) throw Error("图形关系原生记录未能准备");
          return { key: record.node.key, kind: "edge" as const, ordinal };
        }),
      );
      const root = await source.prepareMemberKeys(records, signal, this.preparation?.paths);
      batch.forEach(({ id, ordinal }, index) => {
        const element = root.querySelector<HTMLElement>(`[data-logical-node="${records[index].key}"]`);
        if (!element) throw Error("图形关系原生记录未能放置");
        element.remove();
        element.setAttribute("aria-posinset", String(ordinal + 1));
        element.setAttribute("aria-setsize", String(this.edgeCount));
        result.set(id, element);
      });
      batch = [];
    };
    for (const [id, { ordinal, native }] of [...wanted].sort((a, b) => a[1].ordinal - b[1].ordinal)) {
      const live = this.relationElements.get(id);
      if (live) {
        result.set(id, live);
        live.setAttribute("aria-posinset", String(ordinal + 1));
        live.setAttribute("aria-setsize", String(this.edgeCount));
      } else {
        batch.push({ id, ordinal, native });
        if (batch.length === 16) await prepare();
      }
    }
    if (batch.length) await prepare();
    return { rows: result, from };
  }

  private commitRelations(rows: Map<string, HTMLElement>, from?: number): void {
    const layer = this.figure.querySelector<HTMLElement>(".dg-relations")!;
    for (const [id, element] of this.relationElements)
      if (this.completeNative) element.hidden = !rows.has(id);
      else if (!rows.has(id)) releaseLogicalReadingNode(element);
    let before = layer.firstChild;
    const elements = [...rows].sort(
      (a, b) => Number(a[1].getAttribute("aria-posinset")) - Number(b[1].getAttribute("aria-posinset")),
    );
    const retained = this.completeNative ? this.relationElements : new Map<string, HTMLElement>();
    for (const [id, prepared] of elements) {
      const element = this.relationElements.get(id) ?? prepared;
      element.setAttribute("aria-posinset", prepared.getAttribute("aria-posinset")!);
      element.setAttribute("aria-setsize", String(this.edgeCount));
      if (element !== before) placeLogicalReadingNode(layer, element, before);
      before = element.nextSibling;
      retained.set(id, element);
    }
    this.relationElements = retained;
    if (from !== undefined) {
      this.relationFrom = from;
      if (this.relationDestination === from) this.relationDestination = undefined;
      this.updateRelationControls();
    }
  }

  private async performSceneWindow(
    force = false,
    destination?: Box,
    external?: AbortSignal,
    placement?: FigureScrollPoint,
    presentation?: DiagramPresentation,
  ): Promise<void> {
    const scene = this.edgeScene;
    if (!scene) return;
    this.sceneRequest?.abort();
    const needed = this.cameraRange(0.25),
      resident = this.residentCamera;
    if (
      !force &&
      this.relationDestination === undefined &&
      !destination &&
      scene === this.paintedScene &&
      resident &&
      needed.x >= resident.x &&
      needed.y >= resident.y &&
      needed.x + needed.width <= resident.x + resident.width &&
      needed.y + needed.height <= resident.y + resident.height
    ) {
      this.publishView(false);
      return;
    }
    const request = new AbortController();
    this.sceneRequest = request;
    const abort = () => request.abort();
    this.events.signal.addEventListener("abort", abort, { once: true });
    external?.addEventListener("abort", abort, { once: true });
    if (external?.aborted) request.abort();
    try {
      const started = performance.now();
      const edges: DiagramEdgePaint[] = [],
        camera = destination ?? this.cameraRange();
      for await (const edge of scene.range(camera, request.signal)) edges.push(edge);
      edges.sort((a, b) => a.ordinal - b.ordinal);
      const edgesReady = performance.now();
      let membersReady = edgesReady,
        relationsReady = edgesReady;
      const [members, relations] = await Promise.all([
        this.prepareMemberWindow(camera, request.signal).then((value) => {
          membersReady = performance.now();
          return value;
        }),
        this.prepareRelations(edges, request.signal).then((value) => {
          relationsReady = performance.now();
          return value;
        }),
      ]);
      if (this.edgeScene !== scene || !this.figure.isConnected) return;
      request.signal.throwIfAborted();
      if (members && [...this.protectedMemberKeys()].some((key) => !members.wanted.has(key))) {
        return this.renderSceneWindow(true, destination, external, placement, presentation);
      }
      if (presentation) {
        this.scale = presentation.scale;
        this.scaleMode = presentation.mode;
        this.applyScale(presentation.authored, presentation.anchor, false);
      }
      if (placement) this.camera.place(placement.left, placement.top);
      if (members) this.commitMemberWindow(members);
      const membersCommitted = traceLayout ? performance.now() : 0;
      if (relations) this.commitRelations(relations.rows, relations.from);
      const relationsCommitted = traceLayout ? performance.now() : 0;
      // The first scene hydrates the same authored default as the non-scene
      // layout path. Later scene windows and explicit cameras keep their own
      // presentation provenance; publishView checks the final scale and pan.
      const edgeCommit = this.commitEdges(
        scene,
        edges,
        camera,
        presentation?.authored ?? (!this.laidOut && this.scaleMode === "readable"),
      );
      if (traceLayout)
        console.debug(
          "[diagram timing] scene-window",
          JSON.stringify({
            ...readingLayoutIdentity(this.figure),
            private: Boolean(this.preparation),
            scale: this.scale,
            members: members?.wanted.size ?? 0,
            edges: edges.length,
            totalMs: performance.now() - started,
            edgesMs: edgesReady - started,
            membersMs: membersReady - edgesReady,
            relationsMs: relationsReady - edgesReady,
            commitMs: performance.now() - Math.max(membersReady, relationsReady),
            memberCommitMs: membersCommitted - Math.max(membersReady, relationsReady),
            relationCommitMs: relationsCommitted - membersCommitted,
            edgeCommitMs: performance.now() - relationsCommitted,
            edgePaintMs: edgeCommit.paintMs,
            edgeHighlightMs: edgeCommit.highlightMs,
            edgePublishMs: edgeCommit.publishMs,
          }),
        );
    } catch (error) {
      if (!request.signal.aborted) throw error;
    } finally {
      this.events.signal.removeEventListener("abort", abort);
      external?.removeEventListener("abort", abort);
    }
  }

  private commitEdges(
    scene: DiagramEdgeScene,
    edges: DiagramEdgePaint[],
    camera?: Box,
    authored = false,
  ): { paintMs: number; highlightMs: number; publishMs: number } {
    const changed = this.paintedScene?.identity !== scene.identity,
      next = new Set(edges.map((edge) => edge.id));
    let paintMs = 0;
    for (const id of this.activeEdges) if (changed || !next.has(id)) this.setActiveEdge(id, false);
    // Only the SVG layer changes here. Native labels and relation text keep
    // their own exact transactions; proving every word in the complete figure
    // again made a relation-only commit depend on all mounted native content.
    mutateSearchGeometry(
      this.edgeLayer,
      () => {
        const started = traceLayout ? performance.now() : 0;
        for (const [id, element] of this.edgeElements)
          if (changed || !next.has(id)) {
            element.remove();
            this.edgeElements.delete(id);
            this.edgeModels.delete(id);
          }
        if (changed) this.edgeModels = new Map();
        let before = this.edgeLayer.firstElementChild;
        for (const edge of edges) {
          this.edgeModels.set(edge.id, edge);
          if (!this.edgeElements.has(edge.id)) this.drawEdge(edge, before);
          before = this.edgeElements.get(edge.id)!.nextElementSibling;
        }
        this.paintedScene = scene;
        this.visibleEdges = edges;
        if (camera) this.residentCamera = camera;
        if (traceLayout) paintMs = performance.now() - started;
      },
      traceLayout
        ? (value: Record<string, number>) =>
            console.debug("[diagram timing] edge-proof", JSON.stringify(value))
        : undefined,
    );
    const proofReady = traceLayout ? performance.now() : 0;
    this.refreshSceneHighlight();
    const highlighted = traceLayout ? performance.now() : 0;
    // Runtime camera metadata is not authored text or geometry. Publishing it
    // inside the proven geometry transaction would invalidate that proof.
    this.figure.dataset.dgPaintedEdges = String(edges.length);
    this.publishView(authored, changed);
    return {
      paintMs,
      highlightMs: highlighted - proofReady,
      publishMs: traceLayout ? performance.now() - highlighted : 0,
    };
  }

  private queueSceneWindow(force = false): void {
    this.sceneForce ||= force;
    if (
      this.preparation ||
      this.events.signal.aborted ||
      this.sceneFrame ||
      this.figure.classList.contains("is-layout-pending")
    )
      return;
    this.sceneFrame = requestAnimationFrame(() => {
      this.sceneFrame = 0;
      const force = this.sceneForce;
      this.sceneForce = false;
      void this.renderSceneWindow(force).catch((error) => {
        if (this.events.signal.aborted) return;
        this.status.textContent = `图形关系暂未准备：${error instanceof Error ? error.message : String(error)}`;
      });
    });
  }

  private bindMemberNavigation(): void {
    const cancel = () => {
      this.cameraRequest?.abort();
      this.cameraDestination = undefined;
      this.scaleDestination = undefined;
      this.viewPending(Boolean(this.scaleIntent));
      this.camera.cancelNavigation();
      this.focusRequest?.abort();
      this.focusMove = undefined;
      if (this.scaleIntent) this.queueScalePresentation();
    };
    for (const type of ["pointerdown", "wheel", "touchstart"] as const)
      this.viewport.addEventListener(type, cancel, { passive: true, signal: this.events.signal });
    this.viewport.addEventListener(
      "keydown",
      (event) => {
        const scene = this.memberScene;
        if (
          event.key !== "Tab" ||
          !scene ||
          !scene.focusCount ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey
        )
          return;
        const active = document.activeElement,
          member = active?.closest<HTMLElement>("[data-dg-node],[data-dg-group],[data-dg-edge-label]");
        if (!member && active !== this.viewport) return;
        if (active === this.viewport && event.shiftKey) return;
        this.cameraRequest?.abort();
        this.cameraDestination = undefined;
        this.scaleDestination = undefined;
        this.viewPending(false);
        this.camera.cancelNavigation();
        const key = member?.dataset.logicalNode,
          local = member ? diagramFocusables(member) : [],
          index = local.indexOf(active as HTMLElement),
          delta = event.shiftKey ? -1 : 1;
        if (!this.focusMove && member && local[index + delta]) {
          event.preventDefault();
          local[index + delta].focus();
          return;
        }
        event.preventDefault();
        const previous = this.focusMove,
          move =
            previous && previous.key === key && previous.index === index
              ? { ...previous, delta: previous.delta + delta }
              : { key, index, delta };
        this.focusMove = move;
        this.focusRequest?.abort();
        const request = new AbortController();
        this.focusRequest = request;
        const abort = () => request.abort();
        this.events.signal.addEventListener("abort", abort, { once: true });
        void (async () => {
          const base = move.key ? await scene.get(move.key, request.signal) : null;
          const position = base ? base.focusFrom + move.index + move.delta : move.delta - 1;
          request.signal.throwIfAborted();
          if (position < 0) {
            this.viewport.focus();
            return;
          }
          if (position >= scene.focusCount) {
            this.focusAfterFigure();
            return;
          }
          const { member: target, offset } = await scene.focusAt(position, request.signal);
          const width = this.camera.width / this.scale,
            height = this.viewport.clientHeight / this.scale;
          const x =
            this.graphWidth < width
              ? (this.graphWidth - width) / 2
              : Math.max(
                  0,
                  Math.min(this.graphWidth - width, target.box.x + target.box.width / 2 - width / 2),
                );
          const y = Math.max(
            0,
            Math.min(
              Math.max(0, this.graphHeight - height),
              target.box.y + target.box.height / 2 - height / 2,
            ),
          );
          await this.renderSceneWindow(
            true,
            {
              x: x - width,
              y: y - height,
              width: width * 3,
              height: height * 3,
            },
            request.signal,
            {
              left: x * this.scale + Math.max(0, (this.camera.width - this.graphWidth * this.scale) / 2),
              top: y * this.scale,
            },
          );
          request.signal.throwIfAborted();
          const map =
            target.kind === "node"
              ? this.nodeElements
              : target.kind === "label"
                ? this.labelElements
                : this.groupElements;
          const element = map.get(target.id),
            focus = element && diagramFocusables(element)[offset];
          if (!focus) throw Error("图形键盘目标尚未准备");
          focus.focus();
          this.publishView(false);
        })()
          .catch((error) => {
            if (!request.signal.aborted)
              this.status.textContent = `图形键盘目标暂不可用：${error instanceof Error ? error.message : String(error)}`;
          })
          .finally(() => {
            this.events.signal.removeEventListener("abort", abort);
            if (this.focusRequest === request) {
              this.focusRequest = undefined;
              this.focusMove = undefined;
            }
          });
      },
      { signal: this.events.signal },
    );
  }

  private focusAfterFigure(): void {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    let end: Element = this.figure;
    while (end.lastElementChild) end = end.lastElementChild;
    walker.currentNode = end;
    for (let next = walker.nextNode(); next; next = walker.nextNode())
      if (
        next instanceof HTMLElement &&
        next.tabIndex >= 0 &&
        !next.matches(":disabled") &&
        !next.closest("[hidden],[inert]") &&
        next.checkVisibility({ contentVisibilityAuto: true })
      ) {
        next.focus();
        return;
      }
    this.viewport.blur();
  }

  private updateViewportBudget(): void {
    this.camera.reserveRight(this.cameraOcclusion());
    // The graph's current height is an output, never the input to its camera.
    // The source reader and native mirror share this viewport-size profile.
    const style = getComputedStyle(this.figure);
    const configuredTop = parseFloat(style.getPropertyValue("--topbar-h"));
    const top = Number.isFinite(configuredTop) ? configuredTop : DEFAULTS.metrics.topbarH;
    const header = this.figure.querySelector<HTMLElement>(".cb-head");
    const toolbars = this.figure.querySelectorAll<HTMLElement>(".dg-toolbar");
    const chrome =
      (header?.offsetHeight ?? 0) +
      [...toolbars].reduce((height, bar) => height + bar.offsetHeight, 0) +
      [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth].reduce(
        (total, value) => total + (parseFloat(value) || 0),
        0,
      );
    const next = Math.max(120, Math.floor(window.innerHeight - top - chrome - 24));
    if (this.viewportBudget !== next) {
      this.viewportBudget = next;
      this.viewport.style.setProperty("--dg-viewport-budget", `${next}px`);
    }
  }

  private readableScale(): number {
    return 1;
  }

  private fitScale(): number {
    this.updateViewportBudget();
    return this.camera.width > 0
      ? Math.min(
          1,
          Math.max(1, this.camera.width - 1) / this.graphWidth,
          Math.max(1, this.viewportBudget - 1) / this.graphHeight,
        )
      : Math.min(0.5, this.scale);
  }

  private updateDefaultScale(anchor?: Point): void {
    this.updateViewportBudget();
    // Node ResizeObserver deliveries can follow a successful mount without
    // changing any camera input. They must not start the same zoom transaction
    // again, particularly when an overview has thousands of native members.
    if (this.appliedScaleProfile === this.scaleProfile()) return;
    if (this.scaleDestination && !this.preparation && !this.layoutVisibilityDepth) {
      const point = this.cameraDestination ?? { left: this.camera.left, top: this.camera.top },
        presentation = this.scaleDestination;
      this.applyScale(false, undefined, false);
      this.requestCamera(point, presentation);
      return;
    }
    // A smaller viewport may allow an overview below the usual zoom bound.
    // Retaining that manual view on a later resize must not clamp it back up.
    if (this.scaleMode === "manual") {
      this.applyScale(false, anchor);
      return;
    }
    const next = this.scaleMode === "fit" ? this.fitScale() : this.readableScale();
    this.setScale(next, this.scaleMode, this.scaleMode === "readable", false, anchor);
  }

  private scaleProfile(): string {
    return JSON.stringify([
      this.camera.width,
      this.viewportBudget,
      this.graphWidth,
      this.graphHeight,
      this.scale,
      this.scaleMode,
    ]);
  }

  private queueScalePresentation(): void {
    if (!this.scaleIntent || this.preparation || this.events.signal.aborted) return;
    this.presentationRequest?.task.abort();
    this.viewPending(true);
    if (this.presentationFrame || this.cameraDestination) return;
    this.presentationFrame = requestAnimationFrame(() => {
      this.presentationFrame = 0;
      const intent = this.scaleIntent,
        source = this.recordSource,
        view = this.captureLogicalView();
      if (!intent || !source || !view || this.events.signal.aborted) return;
      const state = logicalComponentState(source.document);
      if (!state.present) throw Error("图形缩放缺少共同呈现事务，请重新构建当前文档。");
      const request = { task: new AbortController(), adopted: false };
      this.presentationRequest = request;
      clearTimeout(this.viewSaveTimer);
      const value: DiagramLogicalView = {
        ...view,
        mode: intent.mode,
        scale: intent.scale,
        baseline: view.baseline === true && intent.mode === "readable" && intent.scale === 1,
      };
      // A prior pan may already have one coalesced scalar write queued. Drain
      // that owner before presenting the new scale, so it cannot write the old
      // scale behind this transaction. New saves stay with the pending intent.
      void (async () => {
        await this.viewWriting;
        request.task.signal.throwIfAborted();
        await state.present!(
          logicalNodeAddress("diagram-view", source.figure.key),
          value,
          source.figure.key,
          request.task.signal,
          { input: "unchanged" },
        );
      })()
        .catch((error) => {
          if (!request.task.signal.aborted && !request.adopted) console.error("图形缩放准备失败", error);
        })
        .finally(() => {
          if (this.presentationRequest !== request) return;
          this.presentationRequest = undefined;
          if (!this.presentationFrame && !this.cameraDestination && this.scaleIntent === intent)
            this.scaleIntent = undefined;
          if (!this.scaleIntent && !this.presentationFrame) {
            this.viewPending(false);
            if (!this.events.signal.aborted) this.saveLogicalView();
          }
        });
    });
  }

  private cameraOcclusion(): number {
    // A captured mirror keeps the source camera's explicit padding. A private
    // candidate projects its local box into the live article's reading space.
    if (this.once) return Number.parseFloat(this.viewport.style.paddingRight || "0");
    let right = this.viewport.getBoundingClientRect().right;
    if (this.preparation && this.preparationRoot?.contains(this.viewport))
      right +=
        this.preparation.live.getBoundingClientRect().left -
        this.preparationRoot.getBoundingClientRect().left;
    return Math.min(this.viewport.clientWidth, Math.max(0, right - readArticleViewport().right));
  }

  private cameraAnchor(): Point | undefined {
    return this.laidOut
      ? {
          x:
            (this.camera.left +
              this.camera.width / 2 -
              Math.max(0, (this.camera.width - this.graphWidth * this.scale) / 2)) /
            this.scale,
          y: (this.camera.top + this.viewport.clientHeight / 2) / this.scale,
        }
      : undefined;
  }

  private setScale(
    next: number,
    mode: ScaleMode = "manual",
    authored = false,
    present = false,
    cameraAnchor?: Point,
  ): void {
    // Wide graphs may need less than 50% to fit. Keep that overview reachable
    // by both the fit action and incremental zoom. Readable retains the
    // reader's chosen font size; wide graphs use their own scroll region.
    const anchor = cameraAnchor ?? this.cameraAnchor();
    const scale = Math.min(2, Math.max(mode === "fit" ? Number.EPSILON : 0.01, next));
    if (
      present &&
      !this.completeNative &&
      !this.once &&
      !this.preparation &&
      this.recordSource?.document.manifest.nativeWindow &&
      this.captureLogicalView()
    ) {
      this.scaleIntent = { scale, mode };
      this.queueScalePresentation();
      return;
    }
    // A complete ordinary figure already owns every native member and its
    // immutable scene. Changing its camera prepares only that scene's paint
    // window; the published view uses the same coalesced logical state owner
    // as pan. It must not prepare and replace the surrounding reading window.
    if (anchor && this.edgeScene && !this.preparation && !this.layoutVisibilityDepth && !this.once) {
      this.requestCamera(
        { left: this.camera.left, top: this.camera.top },
        {
          scale,
          mode,
          authored,
          anchor,
          reading: cameraAnchor ? undefined : this.captureLogicalView()?.anchor,
        },
      );
      return;
    }
    this.scale = scale;
    this.scaleMode = mode;
    this.applyScale(authored, anchor);
    if (this.laidOut && this.layoutVisibilityDepth && this.committingLayout !== this.layoutGeneration)
      this.pendingLogicalView = this.captureLogicalView();
  }

  private applyScale(authored = false, anchor?: Point, publish = true): void {
    this.updateViewportBudget();
    this.camera.configure(Math.ceil(this.graphWidth * this.scale), Math.ceil(this.graphHeight * this.scale));
    if (anchor) {
      this.camera.place(
        anchor.x * this.scale +
          Math.max(0, (this.camera.width - this.graphWidth * this.scale) / 2) -
          this.camera.width / 2,
        anchor.y * this.scale - this.viewport.clientHeight / 2,
      );
    }
    this.appliedScaleProfile = this.scaleProfile();
    const output = this.figure.querySelector<HTMLOutputElement>("[data-dg-scale]");
    if (output) output.value = diagramScaleLabel(this.scale);
    this.figure.dataset.dgMode = this.scaleMode;
    this.figure.querySelectorAll<HTMLButtonElement>(".dg-mode-controls [data-dg-zoom]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.dgZoom === this.scaleMode));
    });
    const zoomOut = this.figure.querySelector<HTMLButtonElement>('[data-dg-zoom="out"]');
    const zoomIn = this.figure.querySelector<HTMLButtonElement>('[data-dg-zoom="in"]');
    if (zoomOut) zoomOut.disabled = this.scale <= 0.01;
    if (zoomIn) zoomIn.disabled = this.scale >= 2;
    // The default layout is already in the compiled presentation. Mounting it
    // does not repaint the document; manual zoom is a real image change.
    if (publish) {
      this.publishView(authored);
      if (this.edgeScene && this.laidOut) this.queueSceneWindow();
    }
  }

  private publishView(authored: boolean, layoutCommit = false): void {
    if (this.once || this.preparation) return;
    const started = traceLayout ? performance.now() : 0;
    const view = {
      scale: this.scale,
      mode: this.scaleMode,
      left: this.pendingScroll?.left ?? this.camera.left,
      top: this.pendingScroll?.top ?? this.camera.top,
      ...(this.relationFrom ? { relations: this.relationFrom } : {}),
    } satisfies DiagramView;
    const read = traceLayout ? performance.now() : 0;
    // Restoring readable text does not restore the authored camera when pan
    // remains nonzero. Conversely an explicit user reset is still a live edit.
    authored = authored && view.mode === "readable" && view.scale === 1 && view.left === 0 && view.top === 0;
    const serialized = JSON.stringify(view);
    this.figure.dataset.dgView = serialized;
    if (!layoutCommit && serialized === this.publishedView && authored === this.publishedAuthored) return;
    this.publishedView = serialized;
    this.publishedAuthored = authored;
    // A pan remains responsive in the active scene. Rebase the outstanding
    // zoom on that latest logical camera before preparing its member window.
    // It never publishes an unprepared camera or recomputes the domain scene.
    if (this.scaleIntent && !this.presentationRequest?.adopted) this.queueScalePresentation();
    if (this.laidOut && !this.figure.classList.contains("is-layout-pending")) {
      clearTimeout(this.viewSaveTimer);
      this.viewSaveTimer = window.setTimeout(() => this.saveLogicalView(), 150);
    }
    const stateReady = traceLayout ? performance.now() : 0;
    commitFigurePresentation(this.figure, view, authored, layoutCommit);
    if (traceLayout)
      console.debug(
        "[diagram timing] view-publish",
        JSON.stringify({
          readMs: read - started,
          stateMs: stateReady - read,
          notifyMs: performance.now() - stateReady,
        }),
      );
  }

  private bindToolbar(): void {
    this.figure.querySelector(".dg-skip")?.addEventListener(
      "click",
      () => {
        this.focusRequest?.abort();
        this.focusMove = undefined;
        this.focusAfterFigure();
      },
      { signal: this.events.signal },
    );
    this.figure.querySelector(".dg-toolbar")?.addEventListener(
      "click",
      (event) => {
        const button = (event.target as Element).closest<HTMLButtonElement>("[data-dg-zoom]");
        if (!button || !this.laidOut) return;
        const action = button.dataset.dgZoom;
        const scale = this.scaleIntent?.scale ?? this.scaleDestination?.scale ?? this.scale;
        if (action === "out") this.setScale(scale - 0.1, "manual", false, true);
        else if (action === "in") this.setScale(scale + 0.1, "manual", false, true);
        else if (action === "actual") this.setScale(1, "actual", false, true);
        else if (action === "fit") this.setScale(this.fitScale(), "fit", false, true);
        else if (action === "readable") this.setScale(this.readableScale(), "readable", false, true);
      },
      { signal: this.events.signal },
    );
  }

  private setActiveEdge(edgeId: string, active: boolean): void {
    const edge = this.edgeModels.get(edgeId);
    if (!edge || this.activeEdges.has(edgeId) === active) return;
    if (active) this.activeEdges.add(edgeId);
    else this.activeEdges.delete(edgeId);
    this.edgeElements.get(edgeId)?.classList.toggle("is-active", active);
    const label = this.labelElement(edgeId);
    if (label) mutateSearchGeometry(label, () => label.classList.toggle("is-active", active));
    for (const id of new Set([edge.source, edge.target])) {
      const count = (this.activeNodes.get(id) ?? 0) + (active ? 1 : -1);
      if (count) this.activeNodes.set(id, count);
      else this.activeNodes.delete(id);
      const node = this.nodeElement(id);
      if (node) mutateSearchGeometry(node, () => node.classList.toggle("is-edge-active", count > 0));
    }
  }

  private highlight(kind: "pointer" | "focus", target: EventTarget | null): void {
    if (this.edgeScene) {
      const member =
        target instanceof Element && this.figure.contains(target)
          ? target.closest<HTMLElement | SVGGElement>("[data-dg-node],[data-dg-edge],[data-dg-edge-label]")
          : null;
      const node = member?.getAttribute("data-dg-node") ?? undefined,
        edge =
          member?.getAttribute("data-dg-edge") ?? member?.getAttribute("data-dg-edge-label") ?? undefined,
        previous = this.sceneHighlights[kind];
      if (previous.node === node && previous.edge === edge) return;
      this.sceneHighlights[kind] = { node, edge };
      this.refreshSceneHighlight();
      return;
    }
    const next = new Set<string>();
    if (target instanceof Element && this.figure.contains(target)) {
      const edge = target.closest<HTMLElement | SVGGElement>("[data-dg-edge],[data-dg-edge-label]");
      const node = target.closest<HTMLElement>("[data-dg-node]");
      const edgeId = edge?.getAttribute("data-dg-edge") ?? edge?.getAttribute("data-dg-edge-label");
      if (edgeId) next.add(edgeId);
      if (node) for (const id of this.adjacent.get(node.dataset.dgNode!) ?? []) next.add(id);
    }
    const previous = this.highlights[kind],
      other = this.highlights[kind === "pointer" ? "focus" : "pointer"];
    this.highlights[kind] = next;
    for (const id of previous) if (!next.has(id) && !other.has(id)) this.setActiveEdge(id, false);
    for (const id of next) if (!previous.has(id)) this.setActiveEdge(id, true);
  }

  private refreshSceneHighlight(): void {
    const gauge = this.semanticDomain === "scale" ? this.gaugeAttention() : undefined;
    const matches = (id: string) => {
      const edge = this.edgeModels.get(id)!;
      if (gauge) return edge.gauge ? gauge.matches(edge.gauge) : false;
      return Object.values(this.sceneHighlights).some(
        (target) =>
          target.edge === id || (target.node && (target.node === edge.source || target.node === edge.target)),
      );
    };
    for (const id of this.activeEdges) if (!matches(id)) this.setActiveEdge(id, false);
    for (const id of this.edgeModels.keys()) if (matches(id)) this.setActiveEdge(id, true);
    if (gauge) {
      this.figure.classList.toggle("has-gg-focus", gauge.active);
      for (const element of this.nodeElements.values()) {
        const record = diagramGaugeRecord((name: string) =>
            element.getAttribute(name),
          ) as DiagramInputNode["gauge"],
          related = record ? gauge.matches(record) : false;
        if (element.classList.contains("is-related") !== related)
          mutateSearchGeometry(element, () => element.classList.toggle("is-related", related));
      }
    }
  }

  /** Gauge attention depends on the two active logical owners and mounted
   * members, not an all-card/all-range relation table. New windows replay the
   * same numeric predicate when their native elements enter the scene. */
  private gaugeAttention() {
    type Gauge = NonNullable<DiagramInputNode["gauge"]>;
    const targets = Object.values(this.sceneHighlights).flatMap(({ node }) => {
      const element = node ? this.nodeElements.get(node) : undefined;
      const record =
        element && (diagramGaugeRecord((name: string) => element.getAttribute(name)) as Gauge | undefined);
      return record ? [record] : [];
    });
    return {
      active: targets.length > 0,
      matches: (record: Gauge) =>
        targets.some((target) => {
          if (target.kind === "span")
            return record.kind === "span"
              ? record.key === target.key
              : target.start! <= record.position! && record.position! <= target.end!;
          return record.kind === "span"
            ? record.start! <= target.position! && target.position! <= record.end!
            : record.key === target.key;
        }),
    };
  }

  private bindHighlighting(): void {
    for (const [type, kind, leaving] of [
      ["pointerover", "pointer", false],
      ["pointerout", "pointer", true],
      ["focusin", "focus", false],
      ["focusout", "focus", true],
    ] as const)
      this.figure.addEventListener(
        type,
        (event) => {
          if (type === "focusin") this.revealNativeFocus(event.target);
          this.highlight(kind, leaving ? event.relatedTarget : event.target);
        },
        { signal: this.events.signal },
      );
  }

  private relayoutWhenVisible(): void {
    if (!this.figure.isConnected) return;
    this.pendingLogicalView ??= this.lastLogicalView;
    this.figure.dataset.visualLayoutDeferred = "true";
    if (this.once || this.preparation || this.visibleRelayout) return;
    let activation: Promise<void> | undefined;
    const activate = () =>
      (activation ??= (async () => {
        this.visibleRelayout?.disconnect();
        this.visibleRelayout = null;
        cancelAnimationFrame(this.visibleRelayoutFrame);
        this.visibleRelayoutFrame = 0;
        this.releaseVisibleRelayout?.();
        this.releaseVisibleRelayout = undefined;
        if (this.figure.isConnected && !this.hasCurrentLayout()) await this.layout("visible");
        else if (this.figure.isConnected && this.membersDetransformed)
          mutateSearchGeometry(this.figure, () => this.repaintCamera());
      })());
    this.releaseVisibleRelayout = registerDeferredVisualLayout(this.figure, activate);
    this.visibleRelayout = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      this.visibleRelayout?.disconnect();
      this.visibleRelayoutFrame = requestAnimationFrame(() => {
        this.visibleRelayoutFrame = 0;
        void activate().catch((error) => {
          if (!this.events.signal.aborted) console.error("[diagram visible layout]", error);
        });
      });
    });
    this.visibleRelayout.observe(this.viewport);
  }

  private checkNativeResize(): void {
    clearTimeout(this.relayoutTimer);
    this.relayoutTimer = window.setTimeout(() => {
      this.relayoutTimer = 0;
      // Typography may already be preparing the replacement frame. Keep the
      // notification until adoption, then compare against its certified sizes
      // rather than restarting work for the superseded member geometry.
      if (!this.frameValid) return;
      this.nativeResizePending = false;
      if (this.viewportWidth === this.viewport.clientWidth && this.matchesMemberGeometry()) return;
      void this.layout("member-size");
    }, PUBLIC_CONFIG.reader.diagram.relayoutDebounceMs);
  }

  private startResizeTracking(): void {
    if (this.once || this.preparation || (window as any).__airiReadingStaticCapture) return;
    if (this.resizeObserver) return;
    this.resizeObserver = new ResizeObserver((entries) => {
      if (this.viewport.checkVisibility && !this.viewport.checkVisibility({ contentVisibilityAuto: true })) {
        this.relayoutWhenVisible();
        return;
      }
      if (this.viewport.clientWidth <= 0) return;
      this.updateDefaultScale();
      let changed = this.viewportWidth !== this.viewport.clientWidth;
      for (const entry of entries) {
        if (!(entry.target instanceof HTMLElement) || !entry.target.matches(".dg-node,.dg-edge-label"))
          continue;
        const signature = diagramMemberSignature(entry.target);
        const previous = this.measuredSizes.get(entry.target);
        if (previous !== undefined && signature !== previous) changed = true;
        this.measuredSizes.set(entry.target, signature);
      }
      if (!changed) return;
      if (this.recordSource?.document.manifest.nativeWindow) {
        this.nativeResizePending = true;
        this.checkNativeResize();
        return;
      }
      window.clearTimeout(this.relayoutTimer);
      this.relayoutTimer = window.setTimeout(
        () => this.layout("member-size"),
        PUBLIC_CONFIG.reader.diagram.relayoutDebounceMs,
      );
    });
    this.resizeObserver.observe(this.viewport);
    for (const chrome of this.figure.querySelectorAll<HTMLElement>(".cb-head,.dg-toolbar"))
      this.resizeObserver.observe(chrome);
    for (const element of this.nodeElements.values()) this.resizeObserver.observe(element);
    for (const element of this.labelElements.values()) this.resizeObserver.observe(element);
  }

  destroy(): void {
    if (this.presentationRequest && !this.presentationRequest.adopted) this.presentationRequest.task.abort();
    cancelAnimationFrame(this.presentationFrame);
    this.presentationFrame = 0;
    this.scaleIntent = undefined;
    this.cameraRequest?.abort();
    this.cameraDestination = undefined;
    this.scaleDestination = undefined;
    cancelAnimationFrame(this.cameraFrame);
    clearTimeout(this.viewSaveTimer);
    this.saveLogicalView();
    this.viewState?.save({
      scale: this.scale,
      mode: this.scaleMode,
      left: this.pendingScroll?.left ?? this.camera.left,
      top: this.pendingScroll?.top ?? this.camera.top,
    });
    this.layoutGeneration++;
    this.layoutCancellation?.abort();
    this.layoutCancellation = undefined;
    this.layoutJob = null;
    this.sceneRequest?.abort();
    this.edgeScene = null;
    this.memberScene = null;
    this.laidOut = false;
    this.focusRequest?.abort();
    this.focusMove = undefined;
    this.sceneJob = null;
    this.mountedMembers.clear();
    this.visibleEdges = [];
    this.preparedMemberKeys.clear();
    this.preparedTargetKeys.clear();
    this.preparedRelationIds.clear();
    this.unregisterTarget?.();
    for (const lease of [...this.targetMembers]) lease.release();
    this.paintedScene = null;
    this.residentCamera = undefined;
    cancelAnimationFrame(this.sceneFrame);
    this.resizeObserver?.disconnect();
    this.visibleRelayout?.disconnect();
    this.visibleRelayout = null;
    this.releaseVisibleRelayout?.();
    this.releaseVisibleRelayout = undefined;
    cancelAnimationFrame(this.visibleRelayoutFrame);
    window.clearTimeout(this.relayoutTimer);
    this.events.abort();
    for (const id of this.activeEdges) this.setActiveEdge(id, false);
    this.nodeElements.clear();
    this.labelElements.clear();
    this.groupElements.clear();
    this.edgeElements.clear();
    this.relationElements.clear();
    this.nodeModels.clear();
    this.edgeModels.clear();
    this.layoutEdges = undefined;
    this.adjacent.clear();
    this.highlights.pointer.clear();
    this.highlights.focus.clear();
  }
}

const controllerByFigure = new WeakMap<HTMLElement, DiagramController>();
const deferredObservers = new WeakMap<ParentNode, IntersectionObserver>();
const mountJobs = new WeakMap<ParentNode, Promise<void>>();
let nextFigureIndex = 1;

async function prepareNativeDiagrams(
  root: HTMLElement,
  options: DiagramPreparationOptions,
): Promise<PreparedDiagrams> {
  const rows: {
    controller: DiagramController;
    active?: DiagramController;
    token?: string;
    committed: boolean;
  }[] = [];
  const retained: { figure: HTMLElement; handle: RetainedReadingComponent }[] = [];
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    options.signal.removeEventListener("abort", release);
    for (const row of rows) if (!row.committed) row.controller.destroy();
  };
  options.signal.addEventListener("abort", release, { once: true });
  try {
    for (const figure of root.querySelectorAll<HTMLElement>("[data-diagram]")) {
      options.signal.throwIfAborted();
      if (options.include && !options.include(figure)) continue;
      const handle = options.retained?.get(figure.dataset.logicalNode!);
      if (handle) {
        retained.push({ figure, handle });
        continue;
      }
      const live = options.live.querySelector<HTMLElement>(
          `[data-diagram][data-logical-node="${figure.dataset.logicalNode}"]`,
        ),
        active = live ? controllerByFigure.get(live) : undefined,
        token = active?.preparationViewToken(),
        controller = new DiagramController(figure, nextFigureIndex++, false, options, root);
      rows.push({ controller, active, token, committed: false });
      await controller.prepareNative(active);
    }
    const validate = () => {
      options.signal.throwIfAborted();
      if (released) throw new DOMException("图形准备已经释放", "AbortError");
      for (const { figure, handle } of retained) {
        handle.validate();
        if (!handle.matches(figure))
          throw new ReadingComponentLayoutChanged("图形保留窗口的排版环境已经改变");
      }
      for (const row of rows) {
        row.controller.validateNative();
        if (row.active && (!row.active.figure.isConnected || row.token !== row.active.preparationViewToken()))
          throw new DOMException("图形读点在准备期间已经改变", "AbortError");
      }
    };
    return {
      validate,
      commit(article) {
        validate();
        const targets = rows.map(({ controller }) =>
          article.querySelector<HTMLElement>(
            `[data-diagram][data-logical-node="${controller.figure.dataset.logicalNode}"]`,
          ),
        );
        if (targets.some((target) => !target)) throw Error("图形原生提交缺少目标");
        rows.forEach((row, index) => {
          row.controller.commitNative(targets[index]!);
          row.committed = true;
        });
      },
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

async function mountRoot(root: ParentNode, once = false, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await waitForLayoutFonts(root, undefined, signal);
  signal?.throwIfAborted();
  const figures = [
    ...(root instanceof HTMLElement && root.matches("[data-diagram]") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>("[data-diagram]"),
  ];
  if (!figures.length) return;
  const runBatch = async (batch: HTMLElement[]) => {
    const pageControllers = batch
      .filter((figure) => figure.isConnected)
      .map((figure) => {
        let controller = controllerByFigure.get(figure);
        if (!controller) {
          controller = new DiagramController(figure, nextFigureIndex++, once);
          controllerByFigure.set(figure, controller);
          controllers.add(controller);
        }
        return controller;
      });
    await Promise.all(pageControllers.map((controller) => controller.ensureLayout(signal)));
  };
  if (once) {
    await runBatch(figures);
    return;
  }
  /* Worker 仍然负责真实 ELK 布局；只把视口附近的请求列入启动屏障。
     其余图块保留服务端回退几何，在用户看见前 1.5 个视口开始布线。 */
  const { initial, deferred } = partitionVisualLayouts(figures, (figure) => figure);
  await runBatch(initial);
  signal?.throwIfAborted();
  const observer = observeDeferredVisualLayouts(deferred, (figure) => figure, runBatch, signal);
  if (observer) deferredObservers.set(root, observer);
}

function mount(root: ParentNode, options: { once?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const existing = mountJobs.get(root);
  if (existing) return existing;
  const job = mountRoot(root, options.once, options.signal).finally(() => {
    if (mountJobs.get(root) === job) mountJobs.delete(root);
  });
  mountJobs.set(root, job);
  return job;
}

function unmount(root: HTMLElement): void {
  deferredObservers.get(root)?.disconnect();
  deferredObservers.delete(root);
  for (const figure of [
    ...(root.matches("[data-diagram]") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>("[data-diagram]"),
  ]) {
    const controller = controllerByFigure.get(figure);
    if (!controller) continue;
    controller.destroy();
    controllers.delete(controller);
    controllerByFigure.delete(figure);
  }
}

window.__airiDiagramMount = mount;
window.__airiDiagramUnmount = unmount;
window.__airiDiagramPrepare = prepareNativeDiagrams;
window.__airiDiagramRetain = (figure, document, signal) =>
  controllerByFigure.get(figure)?.retainNative(document, signal);
window.__airiDiagramPrepareWorker = prepareDiagramLayoutWorker;
window.dispatchEvent(new CustomEvent("airi:diagram-api-ready"));
const typographyLifetime = new AbortController();
observeDiagramCssEnvironment(() => {
  for (const controller of controllers) controller.typographyChanged();
}, typographyLifetime.signal);
observeLogicalComponentSnapshots(function* (root) {
  for (const controller of controllers) {
    const entry = controller.checkpoint(root);
    if (entry) yield entry;
  }
}, typographyLifetime.signal);
observeLayoutTypography((transaction, fontEvent) => {
  // Explicit font/scale values are already in the exact local layout key.
  // A font event advances the readiness epoch. A complete native frame can
  // bridge it only with its settled-font and CSS proof; other frames retain
  // the strict epoch. Returning a slider to an old value is not a font event.
  if (fontEvent) typographyRevision++;
  for (const controller of controllers) controller.typographyChanged(transaction);
}, typographyLifetime.signal);

// The isolated capture owns bounded materialization and its layout barriers.
// A second document-wide observer would race it as the capture scrolls.
// Loading the API for an inert mirror must not start source controllers.
// The reader boot owner explicitly starts document layout through its loader.
if (!document.currentScript?.hasAttribute("data-diagram-api-only")) {
  const diagramReady = (window as any).__airiReadingStaticCapture ? Promise.resolve() : mount(document);
  window.__airiDiagramReady = diagramReady;
  void diagramReady.then(
    () => window.dispatchEvent(new CustomEvent("airi:diagram-runtime-ready")),
    () => window.dispatchEvent(new CustomEvent("airi:diagram-runtime-ready")),
  );
}

window.addEventListener("pagehide", (event) => {
  // A retained browser-history document keeps its controllers and toolbar
  // listeners. Destroy only when this instance is actually discarded.
  if (event.persisted) return;
  typographyLifetime.abort();
  for (const controller of controllers) controller.destroy();
  controllers.clear();
});
