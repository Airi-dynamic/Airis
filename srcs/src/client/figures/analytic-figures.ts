import { logicalDocumentFromPage } from "../logical/logical-document";
import { logicalNodeAddress } from "../../shared/logical/logical-document.mjs";
import {
  logicalComponentState,
  observeLogicalComponentSnapshots,
  type LogicalComponentState,
  type LogicalComponentPresentation,
} from "../logical/state/logical-component-state";
import { commitFigurePresentation } from "./figure-presentation";
import type { AnalyticIR } from "../../../compiler/kernel/analytic";
import type { ChainIR } from "../../../compiler/kernel/chain";
import { layoutAnalytic, layoutConnectedChain } from "../../shared/figures/analytic-layout.mjs";
import { figureSvgOutput } from "../../shared/figures/figure-scene.mjs";
import { waitForLayoutFonts, observeLayoutTypography } from "../reading/layout/layout-font-readiness";
import { partitionVisualLayouts, observeDeferredVisualLayouts } from "../reading/layout/deferred-layout";
import { mutateSearchGeometry } from "../search/ui/presentation-mutations.mjs";
import { createFigureViewState } from "./figure-view-state";
import { DEFAULTS } from "../reader/preferences/defaults";
import { TextMeasurementCache } from "./measurement/text-measurement-cache";
import { PUBLIC_CONFIG } from "../../shared/public-config";
import { layoutQuadrantPaged } from "./layout/quadrant-paged-placement";
import { readShardContent } from "../reading/windows/shard-content";
import { readInlineContent } from "../reading/windows/inline-content";
import { placeShardContent } from "../../shared/wire/shard-placement.mjs";
import { captureNativeFontSettlement } from "./measurement/native-font-environment";
import { diagramContainsOpenContext, diagramCssEnvironment } from "../diagram/scene/diagram-css-environment";
import { nativeFoldSelector } from "../logical/state/logical-native-state";
import type { PreparedReadingComponents } from "../reading/windows/reading-component";
import { settleLayout } from "../reader/presence";
type AnalyticView = { scale: number; mode: string; left: number; top: number; focus?: string };
type AnalyticReadingPoint = { key: string; x: number; y: number; offsetX: number; offsetY: number };
type AnalyticNativeScene = {
  layout: ReturnType<typeof layoutAnalytic>;
  svg: SVGSVGElement;
};
type AnalyticPreparationOptions = {
  signal: AbortSignal;
  live: HTMLElement;
  reuseLive?: boolean;
  readState?: LogicalComponentState["read"];
  componentPresentation?: LogicalComponentPresentation;
  include?: (figure: HTMLElement) => boolean;
};
const nativeLabels = "[data-figure-node],[data-figure-edge-label]";
const nativeTypography = (element: Element) => {
  const style = getComputedStyle(element);
  return [
    style.fontFamily,
    style.fontSize,
    style.fontWeight,
    style.fontStretch,
    style.fontStyle,
    style.fontVariant,
    style.fontFeatureSettings,
    style.fontVariationSettings,
    style.lineHeight,
    style.letterSpacing,
    style.wordSpacing,
    style.whiteSpace,
    style.wordBreak,
    style.overflowWrap,
    style.textTransform,
    style.writingMode,
    style.direction,
  ];
};
function readPaintView(figure: HTMLElement): AnalyticView | undefined {
  try {
    const view = JSON.parse(figure.dataset.afView ?? "null");
    if (
      view &&
      ["readable", "fit", "actual", "in", "out", "manual"].includes(view.mode) &&
      Number.isFinite(view.scale) &&
      view.scale > 0 &&
      view.scale <= 2 &&
      Number.isFinite(view.left) &&
      view.left >= 0 &&
      Number.isFinite(view.top) &&
      view.top >= 0 &&
      (view.focus === undefined || typeof view.focus === "string")
    )
      return view;
  } catch {
    /* Invalid live paint state does not change the authored camera. */
  }
}

const controllers = new WeakMap<HTMLElement, AnalyticController>();
const traceLayout = new URL(location.href).searchParams.has("reader-timing");
const live = new Set<AnalyticController>(),
  bound = new WeakSet<HTMLElement>();
const ns = "http://www.w3.org/2000/svg";
const svgOutput = {
  text: (value: unknown) => document.createTextNode(String(value)),
  element: (tag: string, attributes: Record<string, unknown> = {}, children: unknown[] = []) => {
    const el = document.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attributes))
      if (value !== null && value !== undefined && value !== false)
        el.setAttribute(key, value === true ? "" : String(value));
    for (const child of children.flat(Infinity)) if (child instanceof Node) el.append(child);
    return el;
  },
};
function figurePresentationClass(element: HTMLElement | SVGElement, name: string, enabled: boolean) {
  if (element.classList.contains(name) === enabled) return;
  mutateSearchGeometry(element, () => element.classList.toggle(name, enabled));
}
function stageCanvas(stage: HTMLElement): SVGSVGElement | null {
  for (const svg of stage.querySelectorAll<SVGSVGElement>("svg"))
    if (svg.closest(".af-stage") === stage && !svg.closest(".af-node,.af-edge-label,.af-point-selection"))
      return svg;
  return null;
}
export function focusFigurePath(figure: HTMLElement, id: string) {
  figure
    .querySelectorAll<HTMLElement>("[data-figure-focus]")
    .forEach((button) =>
      button.setAttribute("aria-pressed", String((button.dataset.figureFocus || "") === id)),
    );
  const related = new Set<string>();
  figure.querySelectorAll<SVGElement>("[data-figure-edge]").forEach((el) => {
    const match =
      !id || [el.dataset.figurePath, el.dataset.figureSourcePath, el.dataset.figureTargetPath].includes(id);
    figurePresentationClass(el, "af-dim", !match);
    if (match) {
      related.add(el.dataset.figureSourceNode!);
      related.add(el.dataset.figureTargetNode!);
    }
  });
  figure
    .querySelectorAll<HTMLElement | SVGElement>(
      "[data-figure-node],[data-figure-mark],[data-figure-edge-label]",
    )
    .forEach((el) =>
      figurePresentationClass(
        el,
        "af-dim",
        !!id &&
          el.dataset.figurePath !== id &&
          !related.has(el.dataset.figureNode || el.dataset.figureMark || ""),
      ),
    );
}
class AnalyticController {
  private model: AnalyticIR | ChainIR;
  private modelInput: string;
  private documentInput = document.getElementById("airi-logical-document")?.textContent;
  private nativeScene?: AnalyticNativeScene;
  private nativeFonts?: ReturnType<typeof captureNativeFontSettlement>;
  private nativeGeometry = "";
  private retainedNative?: { controller: AnalyticController; token: string };
  private viewPresentation = false;
  private presentationRequest?: { task: AbortController; view: AnalyticView; adopted: boolean };
  private resize: ResizeObserver | null = null;
  private lifetime = new AbortController();
  private signature = "";
  private scale = 1;
  private mode = "readable";
  private generation = 0;
  private sceneJob?: AbortController;
  private layoutRequest?: AbortController;
  private frame = 0;
  private visibilityDepth = 0;
  private priorVisibility = { value: "", priority: "" };
  private stage: HTMLElement;
  private viewport: HTMLElement;
  private viewState: ReturnType<typeof createFigureViewState> | undefined;
  private logicalState?: LogicalComponentState;
  private pendingView?: AnalyticView;
  private writingView?: Promise<void>;
  get viewAddress(): string | undefined {
    const key = this.figure.dataset.logicalNode;
    return key ? logicalNodeAddress("analytic-view", key) : undefined;
  }
  currentView(): AnalyticView {
    return {
      scale: this.scale,
      mode: this.mode,
      left: this.pendingScroll?.left ?? this.paintScroll?.left ?? this.viewport.scrollLeft,
      top: this.pendingScroll?.top ?? this.paintScroll?.top ?? this.viewport.scrollTop,
      focus: this.focusedPath,
    };
  }
  private saveView(value: AnalyticView) {
    const key = this.viewAddress;
    if (!key || !this.logicalState) return;
    this.pendingView = value;
    if (this.presentationRequest) return;
    if (this.writingView) return;
    const state = this.logicalState;
    this.writingView = (async () => {
      while (this.pendingView) {
        if (this.presentationRequest) break;
        const next = this.pendingView;
        this.pendingView = undefined;
        await state.edit(key, next);
      }
    })()
      .catch((error) => console.error("[analytic view]", error))
      .finally(() => {
        this.writingView = undefined;
        if (this.pendingView && !this.presentationRequest && !this.lifetime.signal.aborted)
          this.saveView(this.pendingView);
      });
  }

  private pendingScroll: { left: number; top: number } | undefined;
  private paintScroll: { left: number; top: number } | undefined;
  private focusedPath = "";
  private viewportBudget = 1;
  private publishedView = "";
  private publishedAuthored: boolean | undefined;
  private attention = {
    pointer: { edge: "", node: "" },
    focus: { edge: "", node: "" },
  };
  private highlighted = new Set<HTMLElement | SVGElement>();
  invalidateNativeContent() {
    this.signature = "";
    delete this.figure.dataset.figureReady;
  }
  releaseNativeContent(root: ParentNode) {
    for (const element of this.highlighted)
      if (root.contains(element)) {
        element.classList.remove("is-hot");
        this.highlighted.delete(element);
      }
  }
  private contentHeld = new Set<HTMLElement>();
  private contentJob?: { ready: Promise<void>; signal: AbortSignal };
  private contentObserver: IntersectionObserver | null = null;
  private contentNear = true;
  constructor(
    readonly figure: HTMLElement,
    public once = false,
  ) {
    this.modelInput = figure.querySelector(".af-spec")!.textContent!;
    this.model = JSON.parse(this.modelInput);
    this.stage = figure.querySelector(".af-stage")!;
    this.viewport = figure.querySelector(".af-scroll")!;
    this.viewState = once ? undefined : createFigureViewState(figure, "analytic");
    // Immutable captures must not inherit runtime scale attributes or button
    // selections from an arbitrary source clone. Only explicit live state opts in.
    const prior = once
      ? (readPaintView(figure) ?? createFigureViewState(figure, "analytic").read())
      : this.viewState?.read();
    this.scale = prior?.scale ?? (once ? 1 : Number(figure.dataset.figureScale) || 1);
    this.mode = prior?.mode ?? (once ? "readable" : figure.dataset.figureMode || "readable");
    this.focusedPath =
      prior?.focus ??
      (once
        ? ""
        : (figure.querySelector<HTMLElement>('[data-figure-focus][aria-pressed="true"]')?.dataset
            .figureFocus ?? ""));
    if (this.focusedPath && !figure.querySelector(`[data-figure-focus="${CSS.escape(this.focusedPath)}"]`))
      this.focusedPath = "";
    if (prior) this.pendingScroll = { left: prior.left, top: prior.top };
    this.updateViewportBudget();
    if (!this.viewport.hasAttribute("tabindex")) this.viewport.tabIndex = 0;
    this.viewport.setAttribute("role", "region");
    this.viewport.setAttribute("aria-label", `${this.model.title}，可横向和纵向滚动`);
    const readable = figure.querySelector<HTMLButtonElement>('[data-figure-action="readable"]');
    const fit = figure.querySelector<HTMLButtonElement>('[data-figure-action="fit"]');
    if (readable) readable.title = "保持文字大小，在图内滚动阅读";
    if (fit) fit.title = "缩小到完整图形可见；阅读细节可切回可读";
    if (!once) this.activateObservers();
  }
  activate(): void {
    if (!this.once) return;
    this.once = false;
    this.pendingScroll = this.paintScroll ?? this.pendingScroll;
    this.paintScroll = undefined;
    this.stage.style.removeProperty("transform");
    this.viewState = createFigureViewState(this.figure, "analytic");
    const source = logicalDocumentFromPage();
    if (source?.manifest.nativeWindow && this.viewAddress) this.logicalState = logicalComponentState(source);
    this.activateObservers();
    this.applyView();
    this.active();
  }
  private activateObservers(): void {
    const figure = this.figure;
    live.add(this);
    if (this.stage.querySelector("[data-shard]") && typeof IntersectionObserver !== "undefined") {
      const margin = Math.max(
        PUBLIC_CONFIG.reader.layout.deferredMarginPx,
        Math.round(innerHeight * PUBLIC_CONFIG.reader.layout.deferredMarginRatio),
      );
      this.contentObserver = new IntersectionObserver(
        (entries) => {
          this.contentNear = entries.some((entry) => entry.isIntersecting);
          if (this.contentNear) this.schedule();
          else if (!this.visibilityDepth) this.releaseContent();
        },
        { rootMargin: `${margin}px` },
      );
      this.contentObserver.observe(figure);
    }
    this.resize = new ResizeObserver(() => this.schedule());
    this.resize.observe(this.viewport);
    for (const chrome of figure.children)
      if (chrome instanceof HTMLElement && chrome !== this.viewport && chrome.tagName !== "SCRIPT")
        this.resize.observe(chrome);
    window.addEventListener("resize", () => this.schedule(), { signal: this.lifetime.signal });
    this.viewport.addEventListener(
      "scroll",
      () => {
        if (this.figure.dataset.figureReady === "true") this.publishView(false);
      },
      { signal: this.lifetime.signal, passive: true },
    );
    observeLayoutTypography((transaction) => {
      this.signature = "";
      if (this.figure.checkVisibility && !this.figure.checkVisibility({ contentVisibilityAuto: true })) {
        this.defer();
        return;
      }
      if (transaction) {
        cancelAnimationFrame(this.frame);
        this.frame = 0;
        void this.layout().catch((error) => this.fail(error));
      } else this.schedule();
    }, this.lifetime.signal);
    figure.addEventListener("toggle", () => this.schedule(), {
      capture: true,
      signal: this.lifetime.signal,
    });
    for (const type of ["pointerover", "pointerout", "focusin", "focusout"])
      figure.addEventListener(type, (e) => this.highlight(e), { signal: this.lifetime.signal });
    figure.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape") this.clearAttention();
      },
      { signal: this.lifetime.signal },
    );
  }

  invalidateContent(): void {
    this.signature = "";
  }
  private releaseContent() {
    for (const root of this.contentHeld)
      root.dispatchEvent(new CustomEvent("airi:content-hold", { bubbles: true, detail: { held: false } }));
    this.contentHeld.clear();
  }
  /** The compatibility renderer needs complete native labels to measure its
   * current component. Reuse its existing authenticated deliveries and leases;
   * do not let a physical shard's arrival leave its ancestor controller stale.
   * Interior model/geometry paging is still required for giant components. */
  private async prepareContent(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.contentJob) {
      const current = this.contentJob;
      try {
        await current.ready;
      } catch (error) {
        if (!current.signal.aborted) throw error;
      }
      signal.throwIfAborted();
      // A replacement owns fresh resource demand after the old owner has
      // retired. It must neither inherit an aborted receipt nor race another
      // complete preparation for the same native roots.
      if (current.signal.aborted) return this.prepareContent(signal);
      return;
    }
    const roots = [...this.stage.querySelectorAll<HTMLElement>("[data-shard]")];
    if (!roots.length) return Promise.resolve();
    if (!this.once)
      for (const root of roots) {
        if (this.contentHeld.has(root)) continue;
        this.contentHeld.add(root);
        root.dispatchEvent(new CustomEvent("airi:content-hold", { bubbles: true, detail: { held: true } }));
      }
    const task = (async () => {
      for (let from = 0; from < roots.length; from += 4) {
        signal.throwIfAborted();
        const results = await Promise.allSettled(
          roots.slice(from, from + 4).map(async (root) => {
            if (root.childNodes.length) return;
            if (this.once) {
              const inline = root.nextElementSibling;
              const text = inline?.matches("[data-window-content]")
                ? await readInlineContent(inline, signal)
                : await readShardContent(
                    new URL(root.dataset.shardFile!, document.baseURI).href,
                    root.dataset.shardDigest!,
                    signal,
                  );
              signal.throwIfAborted();
              root.innerHTML = placeShardContent(text, root.dataset.shardPlacement);
              root.style.minHeight = "0";
            } else {
              const jobs: Promise<void>[] = [];
              root.dispatchEvent(
                new CustomEvent("airi:materialize", {
                  bubbles: true,
                  detail: { pin: true, signal, waitUntil: (job: Promise<void>) => jobs.push(job) },
                }),
              );
              await Promise.all(jobs);
              signal.throwIfAborted();
              if (!root.childNodes.length) throw Error("分析图原文尚未完整准备");
            }
          }),
        );
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      }
    })().finally(() => {
      if (this.contentJob?.ready === task) this.contentJob = undefined;
    });
    this.contentJob = { ready: task, signal };
    return task;
  }
  private defer() {
    if (this.figure.dataset.visualLayoutDeferred === "true") return;
    this.figure.dataset.visualLayoutDeferred = "true";
    observeDeferredVisualLayouts(
      [this],
      (c) => c.figure,
      (items) => Promise.all(items.map((c) => c.layout())).then(() => {}),
    );
  }
  private schedule() {
    if (this.figure.dataset.visualLayoutDeferred === "true") return;
    if (!this.frame)
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        void this.layout().catch((error) => this.fail(error));
      });
  }
  private fail(error: unknown) {
    if (this.lifetime.signal.aborted || (error instanceof DOMException && error.name === "AbortError"))
      return;
    this.figure.dataset.visualLayoutFailed = "true";
    this.figure.classList.add("has-runtime-error");
    console.error("[analytic layout]", error);
  }
  private clearAttention() {
    this.attention.pointer = { edge: "", node: "" };
    this.attention.focus = { edge: "", node: "" };
    this.active();
  }
  private active() {
    const targets = Object.values(this.attention);
    if (!targets.some(({ edge, node }) => edge || node)) {
      for (const el of this.highlighted) figurePresentationClass(el, "is-hot", false);
      this.highlighted.clear();
      return;
    }
    const related = new Set<string>(),
      edges = new Set<string>(),
      next = new Set<HTMLElement | SVGElement>();
    for (const el of this.figure.querySelectorAll<SVGElement>("[data-figure-edge]")) {
      const on = targets.some(
        ({ edge, node }) =>
          (edge && el.dataset.figureEdge === edge) ||
          (node && (el.dataset.figureSourceNode === node || el.dataset.figureTargetNode === node)),
      );
      if (on) {
        next.add(el);
        if (el.dataset.figureEdge) edges.add(el.dataset.figureEdge);
        if (el.dataset.figureSourceNode) related.add(el.dataset.figureSourceNode);
        if (el.dataset.figureTargetNode) related.add(el.dataset.figureTargetNode);
      }
    }
    // Scan native members once, rather than querying the complete label DOM
    // separately for every edge. Retain only the active interaction set.
    for (const el of this.figure.querySelectorAll<HTMLElement | SVGElement>(
      "[data-figure-node],[data-figure-mark],[data-figure-point],[data-figure-edge-label]",
    )) {
      const id = el.dataset.figureNode || el.dataset.figureMark || el.dataset.figurePoint;
      if (
        (id && (targets.some(({ node }) => id === node) || related.has(id))) ||
        edges.has(el.dataset.figureEdgeLabel ?? "")
      )
        next.add(el);
    }
    for (const el of this.highlighted) if (!next.has(el)) figurePresentationClass(el, "is-hot", false);
    for (const el of next) if (!this.highlighted.has(el)) figurePresentationClass(el, "is-hot", true);
    this.highlighted = next;
  }
  private highlight(e: Event) {
    const outgoing = e.type === "pointerout" || e.type === "focusout";
    const target = (outgoing ? (e as FocusEvent).relatedTarget : e.target) as Element | null;
    const channel = e.type.startsWith("pointer") ? "pointer" : "focus";
    const inside = target instanceof Element && this.figure.contains(target);
    const edge = inside ? target.closest<HTMLElement>("[data-figure-edge],[data-figure-edge-label]") : null;
    const node = inside ? target.closest<HTMLElement>("[data-figure-node]") : null;
    const next = {
      edge: edge?.dataset.figureEdge || edge?.dataset.figureEdgeLabel || "",
      node: node?.dataset.figureNode || "",
    };
    const prior = this.attention[channel];
    if (next.edge === prior.edge && next.node === prior.node) return;
    this.attention[channel] = next;
    this.active();
  }
  private updateViewportBudget() {
    const style = getComputedStyle(this.figure),
      configuredTop = parseFloat(style.getPropertyValue("--topbar-h"));
    const top = Number.isFinite(configuredTop) ? configuredTop : DEFAULTS.metrics.topbarH;
    // The disclosure shell can contain the viewport as well as its controls.
    // Subtract that viewport from the shell's flow height: including it would
    // feed the previous camera height back into the next budget indefinitely.
    const chrome =
      [...this.figure.children].reduce((sum, child) => {
        if (child === this.viewport || !(child instanceof HTMLElement)) return sum;
        const item = getComputedStyle(child);
        if (item.display === "none" || item.position === "absolute" || item.position === "fixed") return sum;
        return (
          sum +
          child.offsetHeight -
          (child.contains(this.viewport) ? this.viewport.offsetHeight : 0) +
          (parseFloat(item.marginTop) || 0) +
          (parseFloat(item.marginBottom) || 0)
        );
      }, 0) +
      [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth].reduce(
        (sum, value) => sum + (parseFloat(value) || 0),
        0,
      );
    const next = Math.max(120, Math.floor(innerHeight - top - chrome - 24));
    if (next !== this.viewportBudget) {
      this.viewportBudget = next;
      this.viewport.style.setProperty("--af-viewport-budget", `${next}px`);
    }
  }
  private fit() {
    this.updateViewportBudget();
    const style = getComputedStyle(this.viewport);
    const horizontal = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const vertical = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    return Math.max(
      Number.EPSILON,
      Math.min(
        1,
        Math.max(1, this.viewport.clientWidth - horizontal - 1) /
          Math.max(1, parseFloat(this.stage.style.width)),
        Math.max(1, this.viewportBudget - vertical - 1) / Math.max(1, parseFloat(this.stage.style.height)),
      ),
    );
  }
  focusPath(id: string) {
    this.focusedPath = id;
    focusFigurePath(this.figure, id);
    this.publishView(false);
  }
  zoom(action: string) {
    const previous = this.presentationRequest?.view.scale ?? this.scale,
      scale =
        action === "fit"
          ? this.fit()
          : action === "readable"
            ? 1
            : action === "in"
              ? Math.min(2, previous * 1.2)
              : action === "out"
                ? Math.max(0.01, previous / 1.2)
                : 1,
      key = this.viewAddress,
      owner = this.figure.dataset.logicalNode;
    if (!this.once && key && owner && this.logicalState?.present) {
      this.presentationRequest?.task.abort();
      const request = {
        task: new AbortController(),
        view: { ...this.currentView(), scale, mode: action },
        adopted: false,
      };
      this.presentationRequest = request;
      const output = this.figure.querySelector<HTMLOutputElement>("[data-figure-scale]");
      output?.setAttribute("aria-busy", "true");
      void this.logicalState
        .present(key, request.view, owner, request.task.signal, { input: "unchanged" })
        .catch((error) => {
          if (!request.task.signal.aborted && !request.adopted) console.error("分析图缩放准备失败", error);
        })
        .finally(() => {
          if (this.presentationRequest !== request) return;
          this.presentationRequest = undefined;
          output?.removeAttribute("aria-busy");
          if (!this.lifetime.signal.aborted) this.saveView(this.currentView());
        });
      return;
    }
    this.mode = action;
    this.scale = scale;
    this.applyScale();
    this.publishView(false);
  }
  private applyScale() {
    this.updateViewportBudget();
    this.figure.dataset.figureMode = this.mode;
    this.figure.dataset.figureScale = String(this.scale);
    this.stage.style.zoom = String(this.scale);
    for (const button of this.figure.querySelectorAll<HTMLElement>(".af-mode-controls [data-figure-action]"))
      button.setAttribute("aria-pressed", String(button.dataset.figureAction === this.mode));
    const output = this.figure.querySelector<HTMLOutputElement>("[data-figure-scale]");
    if (output) output.value = Math.round(this.scale * 100) + "%";
    const zoomOut = this.figure.querySelector<HTMLButtonElement>('[data-figure-action="out"]');
    const zoomIn = this.figure.querySelector<HTMLButtonElement>('[data-figure-action="in"]');
    if (zoomOut) zoomOut.disabled = this.scale <= 0.01;
    if (zoomIn) zoomIn.disabled = this.scale >= 2;
    this.stage.style.marginInline =
      this.stage.offsetWidth * this.scale < this.viewport.clientWidth ? "auto" : "0";
  }
  private readingPoint(): AnalyticReadingPoint | undefined {
    if (this.once || this.mode === "fit" || this.pendingScroll || this.figure.dataset.figureReady !== "true")
      return;
    const view = this.viewport.getBoundingClientRect(),
      centerX = view.left + view.width / 2,
      centerY = view.top + view.height / 2;
    let best: AnalyticReadingPoint | undefined,
      distance = Infinity;
    for (const element of this.stage.querySelectorAll<HTMLElement>(
      "[data-figure-node],[data-figure-edge-label]",
    )) {
      const box = element.getBoundingClientRect();
      if (
        !box.width ||
        !box.height ||
        box.right <= view.left ||
        box.left >= view.right ||
        box.bottom <= view.top ||
        box.top >= view.bottom
      )
        continue;
      const x = Math.max(box.left, Math.min(box.right, centerX)),
        y = Math.max(box.top, Math.min(box.bottom, centerY)),
        next = (x - centerX) ** 2 + (y - centerY) ** 2;
      if (next >= distance) continue;
      distance = next;
      best = {
        key: element.dataset.figureEdgeLabel
          ? "label:" + element.dataset.figureEdgeLabel
          : "node:" + element.dataset.figureNode,
        x: (x - box.left) / box.width,
        y: (y - box.top) / box.height,
        offsetX: x - view.left,
        offsetY: y - view.top,
      };
    }
    return best;
  }
  private applyView(
    layoutCommit = false,
    reading?: AnalyticReadingPoint,
    elements?: ReadonlyMap<string, HTMLElement>,
  ) {
    this.applyScale();
    if (this.once && !this.pendingScroll) this.pendingScroll = this.paintScroll;
    const element = reading && elements?.get(reading.key);
    if (element && reading) {
      const box = element.getBoundingClientRect(),
        view = this.viewport.getBoundingClientRect();
      this.pendingScroll = {
        left: this.viewport.scrollLeft + box.left + box.width * reading.x - view.left - reading.offsetX,
        top: this.viewport.scrollTop + box.top + box.height * reading.y - view.top - reading.offsetY,
      };
    }
    if (this.model.dialect === "flow") focusFigurePath(this.figure, this.focusedPath);
    if (this.pendingScroll && this.viewport.clientWidth > 0 && this.viewport.clientHeight > 0) {
      const left = Math.max(
        0,
        Math.min(this.pendingScroll.left, Math.max(0, this.viewport.scrollWidth - this.viewport.clientWidth)),
      );
      const top = Math.max(
        0,
        Math.min(
          this.pendingScroll.top,
          Math.max(0, this.viewport.scrollHeight - this.viewport.clientHeight),
        ),
      );
      if (this.once) {
        // CSS zoom scales transforms too; scroll offsets are physical CSS pixels.
        // Bake in logical coordinates so serialized native paint sees the same pan.
        this.stage.style.transform = `translate(${-left / this.scale}px, ${-top / this.scale}px)`;
        this.paintScroll = { left, top };
      } else {
        this.viewport.scrollLeft = left;
        this.viewport.scrollTop = top;
      }
      this.pendingScroll = undefined;
    }
    this.publishView(this.mode === "readable", layoutCommit);
  }
  private publishView(authored: boolean, layoutCommit = false) {
    if (this.once) return;
    const view: AnalyticView = {
      scale: this.scale,
      mode: this.mode,
      left: this.pendingScroll?.left ?? this.viewport.scrollLeft,
      top: this.pendingScroll?.top ?? this.viewport.scrollTop,
      focus: this.focusedPath,
    };
    authored =
      authored &&
      view.mode === "readable" &&
      view.scale === 1 &&
      view.left === 0 &&
      view.top === 0 &&
      !view.focus;
    const serialized = JSON.stringify(view);
    this.figure.dataset.afView = serialized;
    if (!layoutCommit && serialized === this.publishedView && authored === this.publishedAuthored) return;
    this.publishedView = serialized;
    this.publishedAuthored = authored;
    this.saveView(view);
    commitFigurePresentation(this.figure, view, authored, layoutCommit);
  }
  private labels() {
    const elements = new Map<string, HTMLElement>();
    for (const element of this.stage.querySelectorAll<HTMLElement>(nativeLabels)) {
      const key = element.dataset.figureEdgeLabel
        ? "label:" + element.dataset.figureEdgeLabel
        : "node:" + element.dataset.figureNode;
      if (!elements.has(key)) elements.set(key, element);
    }
    return elements;
  }
  private contentState() {
    return [...this.stage.querySelectorAll<HTMLElement>(nativeFoldSelector + ",input,textarea,select")].map(
      (node) => [
        node.dataset.logicalNode,
        node.localName,
        node.hidden,
        node instanceof HTMLDetailsElement ? node.open : undefined,
        node instanceof HTMLInputElement ? [node.value, node.checked] : undefined,
        node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement ? node.value : undefined,
      ],
    );
  }
  private layoutKey(): string {
    const css = diagramCssEnvironment(!!this.documentInput || diagramContainsOpenContext(this.figure));
    if (css === null) return "";
    const viewport = getComputedStyle(this.viewport);
    return JSON.stringify([
      css,
      this.viewport.clientWidth,
      innerHeight,
      nativeTypography(this.figure),
      viewport.paddingTop,
      viewport.paddingRight,
      viewport.paddingBottom,
      viewport.paddingLeft,
      getComputedStyle(this.figure).getPropertyValue("--topbar-h"),
      this.contentState(),
    ]);
  }
  private labelGeometry(): string {
    return JSON.stringify(
      [...this.labels()].map(([key, element]) => {
        const label = element.querySelector<HTMLElement>(".af-label") ?? element;
        return [
          key,
          element.dataset.logicalNode,
          element.offsetWidth,
          element.offsetHeight,
          label.offsetWidth,
          label.offsetHeight,
          label.scrollWidth,
          label.scrollHeight,
          nativeTypography(element),
          nativeTypography(label),
        ];
      }),
    );
  }
  private sameSource(other: AnalyticController): boolean {
    return (
      !!this.documentInput &&
      this.documentInput === other.documentInput &&
      this.figure.dataset.logicalNode === other.figure.dataset.logicalNode &&
      this.modelInput === other.modelInput
    );
  }
  private sceneCurrent(): boolean {
    return (
      !!this.nativeScene &&
      !!this.signature &&
      !this.layoutRequest &&
      !this.lifetime.signal.aborted &&
      this.figure.isConnected &&
      this.figure.dataset.figureReady === "true" &&
      !!this.nativeFonts?.unchanged() &&
      this.signature === this.layoutKey() &&
      this.nativeGeometry === this.labelGeometry()
    );
  }
  private preparationToken(): string {
    // Pan, highlighting and selection do not alter native layout. Zoom does
    // change the component's flow allocation and must match its measured copy.
    return JSON.stringify([this.signature, this.scale, this.viewportBudget, this.labelGeometry()]);
  }
  async prepareNative(active: AnalyticController | undefined, signal: AbortSignal, viewPresentation = false) {
    this.viewPresentation = viewPresentation;
    signal = AbortSignal.any([signal, this.lifetime.signal]);
    await this.prepareContent(signal);
    await waitForLayoutFonts(this.figure, undefined, signal);
    signal.throwIfAborted();
    if (active && this.sameSource(active) && active.sceneCurrent() && this.layoutKey() === active.signature) {
      const scene = active.nativeScene!,
        requested = this.currentView();
      this.applyScene(scene);
      const view = viewPresentation ? requested : active.currentView();
      this.scale = view.scale;
      this.mode = view.mode;
      this.focusedPath = view.focus ?? "";
      this.pendingScroll = { left: view.left, top: view.top };
      this.applyView();
      if (this.labelGeometry() === active.nativeGeometry) {
        this.nativeScene = scene;
        this.nativeFonts = active.nativeFonts;
        this.nativeGeometry = active.nativeGeometry;
        this.signature = active.signature;
        this.figure.dataset.figureReady = "true";
        this.retainedNative = { controller: active, token: active.preparationToken() };
        return;
      }
    }
    await this.layout(signal);
  }
  validateNative() {
    if (
      this.nativeScene &&
      (!this.nativeFonts?.unchanged() ||
        (this.signature && this.layoutKey() !== this.signature) ||
        this.labelGeometry() !== this.nativeGeometry)
    )
      throw new DOMException("分析图候选的原生布局依赖已经改变", "AbortError");
    const retained = this.retainedNative;
    if (
      retained &&
      (!retained.controller.sceneCurrent() ||
        retained.token !== retained.controller.preparationToken() ||
        retained.controller.nativeScene !== this.nativeScene ||
        this.layoutKey() !== this.signature ||
        this.labelGeometry() !== this.nativeGeometry)
    )
      throw new DOMException("分析图原生布局在准备期间已经改变", "AbortError");
  }
  commitNative(target: HTMLElement, previous?: AnalyticController) {
    if (this.viewPresentation && previous?.presentationRequest) previous.presentationRequest.adopted = true;
    if (this.retainedNative) {
      if (target !== this.retainedNative.controller.figure) throw Error("分析图保留的原生窗口已经改变");
      if (this.viewPresentation) this.commitScale(this.retainedNative.controller);
      this.dispose();
      return;
    }
    if (target === this.figure) {
      this.activate();
      return;
    }
    const active = controllers.get(target);
    if (active && this.sameSource(active) && this.nativeScene) {
      // The reader retained these native labels to preserve focus and selection.
      // Install the completed layout in their existing controller, with the
      // camera as it is now, rather than replaying the candidate's older view.
      const view = active.currentView();
      active.generation++;
      active.layoutRequest?.abort();
      active.sceneJob?.abort();
      cancelAnimationFrame(active.frame);
      active.frame = 0;
      active.applyScene(this.nativeScene);
      active.nativeScene = this.nativeScene;
      active.signature = this.signature;
      active.nativeFonts = this.nativeFonts;
      active.figure.dataset.figureReady = "true";
      if (this.viewPresentation) {
        if (active.presentationRequest) active.presentationRequest.adopted = true;
        active.mode = this.mode;
        active.scale = this.scale;
        active.focusedPath = view.focus ?? "";
      } else if (active.mode === "fit") active.scale = active.fit();
      active.pendingScroll = { left: view.left, top: view.top };
      active.applyView(true);
      active.nativeGeometry = active.labelGeometry();
    } else if (active) {
      active.invalidateContent();
      active.schedule();
    }
    this.dispose();
  }
  private commitScale(active: AnalyticController) {
    // The complete scene is already prepared. Only its measured scale/mode
    // changes; current pan, focus, selection and the live controller survive.
    const view = active.currentView();
    if (active.presentationRequest) active.presentationRequest.adopted = true;
    active.scale = this.scale;
    active.mode = this.mode;
    active.focusedPath = view.focus ?? "";
    active.pendingScroll = { left: view.left, top: view.top };
    active.applyView();
  }
  private applyScene(native: AnalyticNativeScene) {
    const scene = native.layout,
      elements = this.labels();
    mutateSearchGeometry(this.figure, () => {
      // This is the completed renderer output, never a clone of live authored
      // labels, controls or a canvas whose pixels would disappear on cloning.
      const svg = native.svg.cloneNode(true) as SVGSVGElement,
        canvas = stageCanvas(this.stage);
      if (!canvas) throw Error("分析图画布缺失");
      for (const attribute of svg.attributes) canvas.setAttribute(attribute.name, attribute.value);
      canvas.replaceChildren(...svg.childNodes);
      for (const b of scene.boxes) {
        const el = elements.get("node:" + b.item.id);
        if (!el) continue;
        Object.assign(el.style, {
          left: b.x + "px",
          top: b.y + "px",
          width: b.width + "px",
          height: b.height + "px",
          maxWidth: "none",
        });
        if (b.headerHeight) el.style.setProperty("--af-header-height", `${b.headerHeight}px`);
        el.style.setProperty(
          "--af-shape-inset",
          b.width * (b.shape === "circle" ? 0.18 : b.shape === "diamond" ? 0.25 : 0) + "px",
        );
        if (b.shape === "diamond" || b.shape === "circle")
          el.style.paddingBlock = b.height * (b.shape === "diamond" ? 0.25 : 0.125) + "px";
        el.classList.toggle("af-port-trailing", !!b.portAnchorOffset);
        el.classList.toggle("af-narrow", !!b.narrow);
        el.classList.toggle("af-external-point", !!b.external);
      }
      for (const l of scene.lines) {
        if (!l.labelBox) continue;
        const el = elements.get("label:" + l.item.id),
          b = l.labelBox;
        if (el)
          Object.assign(el.style, {
            left: b.x + "px",
            top: b.y + "px",
            width: b.width + "px",
            height: b.height + "px",
            maxWidth: "none",
          });
      }
      this.stage.style.width = scene.width + "px";
      this.stage.style.height = scene.height + "px";
      this.figure.dataset.figureWidth = String(scene.width);
      const picker = this.figure.querySelector<HTMLElement>(".af-point-picker");
      if (picker && this.model.dialect === "intervals") {
        picker.hidden = !scene.narrowIntervals?.length;
        picker
          .querySelectorAll<HTMLOptionElement>("option")
          .forEach((o) => (o.hidden = !scene.narrowIntervals?.includes(o.value)));
        const select = picker.querySelector<HTMLSelectElement>("select")!;
        if (!scene.narrowIntervals?.includes(select.value) && scene.narrowIntervals?.length) {
          select.value = scene.narrowIntervals[0];
          select.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      if (!this.once) this.active();
    });
  }
  async layout(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const started = traceLayout ? performance.now() : 0;
    const generation = ++this.generation;
    this.sceneJob?.abort();
    if (!this.figure.isConnected) return;
    const request = new AbortController();
    this.layoutRequest?.abort();
    this.layoutRequest = request;
    signal = AbortSignal.any([request.signal, this.lifetime.signal, ...(signal ? [signal] : [])]);
    signal.throwIfAborted();
    if (this.visibilityDepth++ === 0) {
      this.priorVisibility = {
        value: this.figure.style.getPropertyValue("content-visibility"),
        priority: this.figure.style.getPropertyPriority("content-visibility"),
      };
      this.figure.style.setProperty("content-visibility", "visible");
    }
    try {
      if (!this.viewport.getClientRects().length) {
        this.signature = "";
        this.releaseContent();
        return;
      }
      this.figure.dataset.visualLayoutPending = "true";
      await this.prepareContent(signal);
      signal.throwIfAborted();
      // Other prepared components may load fonts this figure never uses.
      // Keep the browser-resolved dependencies with its native geometry.
      const fonts = await waitForLayoutFonts(this.figure, undefined, signal, { include: [] });
      if (generation !== this.generation || !this.figure.isConnected) return;
      const fontSize = parseFloat(getComputedStyle(this.figure).fontSize) || 17;
      const key = this.layoutKey();
      if (
        key &&
        this.signature === key &&
        this.nativeFonts?.unchanged() &&
        this.nativeGeometry === this.labelGeometry()
      ) {
        if (this.mode === "fit") this.scale = this.fit();
        this.applyView();
        return;
      }
      const reading = this.readingPoint();
      this.figure.dataset.visualLayoutPending = "true";
      const nativeStarted = traceLayout ? performance.now() : 0;
      const measures: Record<string, { width: number; height: number }> = {};
      const nodes = [
        ...this.stage.querySelectorAll<HTMLElement>("[data-figure-node],[data-figure-edge-label]"),
      ];
      const elements = new Map<string, HTMLElement>();
      for (const element of nodes) {
        const key = element.dataset.figureEdgeLabel
          ? "label:" + element.dataset.figureEdgeLabel
          : "node:" + element.dataset.figureNode;
        if (!elements.has(key)) elements.set(key, element);
      }
      this.figure.classList.add("is-measuring");
      const saved = nodes.map((el) => el.getAttribute("style"));
      // Keep the same readable character budget as the DSL font grows. A
      // fixed pixel cap turns a paragraph into a tall strip at combined scales.
      const budgetScale = Math.max(1, fontSize / 17);
      const widthBudget = Math.max(
        160 * budgetScale,
        Math.min(340 * budgetScale, this.viewport.clientWidth * 0.42),
      );
      nodes.forEach((el) => {
        el.style.width = "max-content";
        el.style.height = "auto";
        el.style.setProperty("--af-shape-inset", "0px");
        el.style.maxWidth = widthBudget + "px";
      });
      // A lexical unit such as a quoted string may exceed that budget. Read
      // all shortages before widening probes, then measure their new heights.
      const overflowWidths = nodes.map((el) => {
        const label = el.querySelector<HTMLElement>(".af-label") ?? el;
        const shortage = label.scrollWidth - label.clientWidth;
        return label.clientWidth > 1 && shortage > 1 ? el.offsetWidth + shortage : 0;
      });
      nodes.forEach((el, index) => {
        if (overflowWidths[index]) el.style.maxWidth = overflowWidths[index] + "px";
      });
      const shapeWidths = nodes.map((el) => {
        const shape = el.dataset.figureShape;
        const inset = shape === "diamond" ? 0.25 : shape === "circle" ? 0.18 : 0;
        return inset ? Math.ceil(el.offsetWidth / (1 - inset * 2)) : 0;
      });
      nodes.forEach((el, index) => {
        if (!shapeWidths[index]) return;
        const inset = el.dataset.figureShape === "diamond" ? 0.25 : 0.18;
        el.style.width = shapeWidths[index] + "px";
        el.style.maxWidth = "none";
        el.style.paddingInline = shapeWidths[index] * inset + "px";
        el.style.paddingBlock = "0px";
      });
      // offset sizes ignore stage zoom, unlike viewport rectangles.
      nodes.forEach((el) => {
        const shape = el.dataset.figureShape;
        const inset = shape === "diamond" ? 0.25 : shape === "circle" ? 0.18 : 0;
        const kind = el.dataset.figureEdgeLabel
          ? "label"
          : el.classList.contains("af-constraint")
            ? "constraint"
            : "node";
        measures[kind + ":" + (el.dataset.figureEdgeLabel || el.dataset.figureNode)] = {
          width: Math.ceil(el.offsetWidth) + 3,
          height:
            Math.ceil(el.offsetHeight / (shape === "diamond" ? 0.5 : shape === "circle" ? 0.75 : 1)) +
            (inset ? 8 : 2),
        };
      });
      nodes.forEach((el, i) => {
        if (saved[i] === null) el.removeAttribute("style");
        else el.setAttribute("style", saved[i]!);
      });
      this.figure.classList.remove("is-measuring");
      const probeShell = document.createElement("span"),
        textProbe = document.createElement("span");
      // This temporary measuring text is never an authored contribution.
      probeShell.setAttribute("data-search-ignore", "");
      Object.assign(probeShell.style, {
        position: "fixed",
        contain: "strict",
        width: "0",
        height: "0",
        overflow: "clip",
        visibility: "hidden",
        pointerEvents: "none",
      });
      // Wrapping measures many prefixes. Keep real DOM font shaping, but make
      // each text write lay out only this probe rather than its document owner.
      Object.assign(textProbe.style, { display: "inline-block", whiteSpace: "pre" });
      probeShell.append(textProbe);
      this.figure.append(probeShell);
      const textWidths = new TextMeasurementCache();
      try {
        const sceneStarted = traceLayout ? performance.now() : 0;
        const options = {
          measures,
          available: this.viewport.clientWidth,
          fontSize,
          measureText: (text: string, small: boolean) =>
            textWidths.measure(text, small ? "small" : "normal", () => {
              textProbe.style.fontSize = fontSize * (small ? 0.82 : 1) + "px";
              textProbe.textContent = text;
              return textProbe.getBoundingClientRect().width;
            }),
        };
        let scene;
        if (this.model.dialect === "quadrant") {
          const job = new AbortController(),
            abort = () => job.abort(signal.reason);
          this.sceneJob = job;
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
          try {
            scene = await layoutQuadrantPaged(this.model, options, job.signal);
          } catch (error) {
            if (job.signal.aborted) {
              signal.throwIfAborted();
              return;
            }
            throw error;
          } finally {
            signal.removeEventListener("abort", abort);
            if (this.sceneJob === job) this.sceneJob = undefined;
          }
          if (generation !== this.generation || !this.figure.isConnected) return;
        } else
          scene = (this.model.dialect === "flow" ? layoutConnectedChain : layoutAnalytic)(
            this.model,
            options,
          );
        const sceneReady = traceLayout ? performance.now() : 0;
        signal.throwIfAborted();
        const native: AnalyticNativeScene = {
          // Keep completed geometry and paint, not the temporary text probe's
          // measureText closure or its prefix cache.
          layout: { ...scene, measureText: undefined },
          svg: figureSvgOutput(scene, svgOutput) as SVGSVGElement,
        };
        this.applyScene(native);
        this.nativeScene = native;
        this.signature = key;
        this.figure.dataset.figureReady = "true";
        settleLayout(this.figure);

        delete this.figure.dataset.visualLayoutFailed;
        this.figure.classList.remove("has-runtime-error");
        if (this.mode === "fit") this.scale = this.fit();
        else if (this.mode === "readable") this.scale = 1;
        this.applyView(true, reading, elements);
        this.nativeFonts = captureNativeFontSettlement(fonts?.dependencies);
        this.nativeGeometry = this.labelGeometry();
        if (traceLayout)
          console.debug(
            "[analytic timing] layout",
            JSON.stringify({
              dialect: this.model.dialect,
              nodes:
                this.model.dialect === "flow"
                  ? this.model.paths.reduce((count, path) => count + path.steps.length, 0)
                  : this.model.nodes.length,
              totalMs: performance.now() - started,
              nativeMs: sceneStarted - nativeStarted,
              sceneMs: sceneReady - sceneStarted,
              commitMs: performance.now() - sceneReady,
            }),
          );
      } finally {
        probeShell.remove();
        delete this.figure.dataset.visualLayoutPending;
        if (!this.once) dispatchEvent(new Event("airi:visual-layout-commit"));
      }
    } finally {
      if (this.layoutRequest === request) this.layoutRequest = undefined;
      if (--this.visibilityDepth === 0) {
        delete this.figure.dataset.visualLayoutPending;
        if (!this.contentNear) this.releaseContent();
        // A failed owner must release the old native flow allocation too; the
        // error remains observable rather than leaving an unrelated blank slab.
        const reservation = this.figure.dataset.readingFlowReservation;
        if (reservation) {
          const previous = JSON.parse(reservation);
          if (previous.value) this.figure.style.setProperty("min-height", previous.value, previous.priority);
          else this.figure.style.removeProperty("min-height");
          delete this.figure.dataset.readingFlowReservation;
        }
        if (this.priorVisibility.value)
          this.figure.style.setProperty(
            "content-visibility",
            this.priorVisibility.value,
            this.priorVisibility.priority,
          );
        else this.figure.style.removeProperty("content-visibility");
      }
    }
  }
  dispose() {
    if (this.presentationRequest && !this.presentationRequest.adopted) this.presentationRequest.task.abort();
    if (!this.once) this.saveView(this.currentView());
    this.viewState?.save({
      scale: this.scale,
      mode: this.mode,
      left: this.pendingScroll?.left ?? this.viewport.scrollLeft,
      top: this.pendingScroll?.top ?? this.viewport.scrollTop,
      focus: this.focusedPath,
    });
    this.generation++;
    this.sceneJob?.abort();
    this.layoutRequest?.abort();
    cancelAnimationFrame(this.frame);
    this.resize?.disconnect();
    this.contentObserver?.disconnect();
    this.releaseContent();
    this.lifetime.abort();
    this.clearAttention();
    this.highlighted.clear();
    live.delete(this);
    controllers.delete(this.figure);
  }
}
export async function layoutAnalyticFigures(
  root: ParentNode,
  options: { once?: boolean; contentChanged?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  const figures = [
    ...(root instanceof HTMLElement && root.matches("[data-figure]") ? [root] : []),
    ...root.querySelectorAll<HTMLElement>("[data-figure]"),
  ];
  const items = figures.map((figure) => {
    let controller = controllers.get(figure);
    if (!controller) {
      controller = new AnalyticController(figure, !!options.once);
      controllers.set(figure, controller);
    }
    if (options.contentChanged) controller.invalidateContent();
    return controller;
  });
  if (options.once) {
    await Promise.all(items.map((c) => c.layout(options.signal)));
    return;
  }
  const { initial, deferred } = partitionVisualLayouts(items, (c) => c.figure);
  observeDeferredVisualLayouts(
    deferred,
    (c) => c.figure,
    (items) => Promise.all(items.map((c) => c.layout(options.signal))).then(() => {}),
  );
  await Promise.all(initial.map((c) => c.layout(options.signal)));
}
export function disposeAnalyticFigures(root: ParentNode) {
  for (const c of live) if (root.contains(c.figure)) c.dispose();
  for (const figure of root.querySelectorAll<HTMLElement>("[data-figure]"))
    controllers.get(figure)?.dispose();
}
/** Delegation owns inputs; layout owners are disposed with their content shard. */
export function initAnalyticFigures(root: HTMLElement): void {
  if (bound.has(root)) return;
  bound.add(root);
  root.addEventListener("change", (event) => {
    const select = (event.target as Element).closest<HTMLSelectElement>("[data-figure-point-select]"),
      figure = select?.closest<HTMLElement>("[data-figure]");
    if (!select || !figure) return;
    figure
      .querySelectorAll<HTMLElement>("[data-figure-point-owner]")
      .forEach((el) => (el.hidden = el.dataset.figurePointOwner !== select.value));
    figure
      .querySelectorAll<HTMLElement | SVGElement>("[data-figure-node],[data-figure-point]")
      .forEach((el) =>
        el.classList.toggle(
          "af-point-selected",
          (el.dataset.figureNode || el.dataset.figurePoint) === select.value,
        ),
      );
  });
  root.addEventListener("click", (event) => {
    const target = event.target as Element,
      figure = target.closest<HTMLElement>("[data-figure]");
    if (!figure) return;
    const action = target.closest<HTMLElement>("[data-figure-action]");
    if (action) {
      controllers.get(figure)?.zoom(action.dataset.figureAction!);
    }
    const focus = target.closest<HTMLElement>("[data-figure-focus]");
    if (focus) {
      const id = focus.dataset.figureFocus || "";
      const controller = controllers.get(figure);
      if (controller) controller.focusPath(id);
      else focusFigurePath(figure, id);
    }
  });
}

/** Promote the same measured candidate; no second layout is needed on commit. */
export async function prepareAnalyticComponents(
  root: HTMLElement,
  options: AnalyticPreparationOptions,
): Promise<PreparedReadingComponents> {
  const { signal, readState } = options,
    prepared: {
      controller: AnalyticController;
      active?: AnalyticController;
      scale?: number;
      viewPresentation: boolean;
      passive: boolean;
    }[] = [];
  try {
    const source = logicalDocumentFromPage();
    const figures = [...root.querySelectorAll<HTMLElement>("[data-figure][data-logical-node]")].filter(
      (figure) => !options.include || options.include(figure),
    );
    if (source?.manifest.nativeWindow && figures.length) {
      const state = logicalComponentState(source);
      const read = readState ?? state.read.bind(state);
      const keys = figures.map((figure) => logicalNodeAddress("analytic-view", figure.dataset.logicalNode!));
      const values = await read(keys, signal);
      signal.throwIfAborted();
      for (const [at, figure] of figures.entries()) {
        const value = values.get(keys[at]);
        if (value) figure.dataset.afView = JSON.stringify(value);
      }
    }
    const activeFigures = new Map(
      [...options.live.querySelectorAll<HTMLElement>("[data-figure][data-logical-node]")].map((figure) => [
        figure.dataset.logicalNode,
        controllers.get(figure),
      ]),
    );
    for (const figure of root.querySelectorAll<HTMLElement>("[data-figure]")) {
      if (options.include && !options.include(figure)) continue;
      const active = activeFigures.get(figure.dataset.logicalNode),
        intent = options.componentPresentation,
        viewPresentation =
          !!intent &&
          intent.owner === figure.dataset.logicalNode &&
          intent.key === logicalNodeAddress("analytic-view", figure.dataset.logicalNode!) &&
          intent.input === "unchanged",
        passive = !readState || (!!intent && intent.owner !== figure.dataset.logicalNode);
      // Mounted input may be newer than its asynchronous state-store write.
      if (active && passive) figure.dataset.afView = JSON.stringify(active.currentView());
      const controller = new AnalyticController(figure, true);
      controllers.set(figure, controller);
      prepared.push({ controller, active, scale: active?.currentView().scale, viewPresentation, passive });
    }
    await Promise.all(
      prepared.map(({ controller, active, viewPresentation, passive }) =>
        controller.prepareNative(
          (options.reuseLive && passive) || viewPresentation || (!!options.componentPresentation && passive)
            ? active
            : undefined,
          signal,
          viewPresentation,
        ),
      ),
    );
  } catch (error) {
    disposeAnalyticFigures(root);
    throw error;
  }
  let committed = false;
  return {
    validate() {
      signal.throwIfAborted();
      for (const { controller, active, scale, passive } of prepared) {
        controller.validateNative();
        if (active && passive && active.currentView().scale !== scale)
          throw new DOMException("分析图缩放在准备期间已经改变", "AbortError");
      }
    },
    commit(liveRoot: HTMLElement) {
      signal.throwIfAborted();
      for (const { controller, active } of prepared) {
        if (liveRoot.contains(controller.figure)) controller.commitNative(controller.figure, active);
        else if (active && liveRoot.contains(active.figure)) controller.commitNative(active.figure, active);
        else controller.dispose();
      }
      committed = true;
    },
    release() {
      if (!committed) for (const { controller } of prepared) controller.dispose();
    },
  };
}

// Checkpoints capture mounted scalar choices without waiting for storage.
observeLogicalComponentSnapshots((root) => {
  if (logicalDocumentFromPage()?.manifest.root !== root) return [];
  return [...live].flatMap((controller): [string, unknown][] =>
    controller.viewAddress ? [[controller.viewAddress, controller.currentView()]] : [],
  );
}, new AbortController().signal);
