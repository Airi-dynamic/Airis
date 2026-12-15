import { LogicalRange, logicalText, type LogicalRangeRef, type LogicalRangePage } from "../logical-range";
import { LogicalAddresses, type LogicalAddressIndex } from "../logical-addresses";
import { LogicalRangePositions, type RangePositionsV1 } from "../logical-range-positions";
import { payloadDirectoryFromPage, type PayloadDirectory } from "../../resources/payload-directory";
import {
  readLogicalStatePage,
  writeLogicalStatePage,
  withLogicalStatePages,
} from "../state/logical-state-store";
import {
  maskLogicalRange,
  maskLogicalRangeBatch,
  replaceLogicalRangeRows,
} from "../../../shared/logical/logical-range.mjs";
import { gramFilterMayContain } from "../../../shared/search/search-gram-filter.mjs";
import { queryGrams } from "../../../shared/search/search-core.mjs";
import { buildLogicalRange } from "../logical-range-build";
import { yieldReaderTask, createReaderTaskBudget } from "../../virtual/cooperative-yield";
import { measureSidebarRows } from "../../reader/sidebar-row-layout";
import {
  OutlineViewport,
  type Section,
  type OutlineWindowRow,
} from "../../reader/outline/reader-outline-navigation";
import type { LogicalVisibility } from "../state/logical-visibility";
import type { PreparedProjectionParticipant } from "../../reading/windows/reading-projection";
import type { LogicalOutlineMap, OutlineMapRow } from "../map/logical-outline-map";
import type {
  LogicalSectionState,
  LogicalSectionFold,
  LogicalSectionBinding,
} from "../state/logical-section-state";
import { rememberLogicalNavigationReceipt, type LogicalNavigationReceipt } from "../logical-document";
import { prepareShardContents } from "../../reading/windows/shard-content";
import {
  matchesTocFields,
  tocFieldsFromMarkup,
  type TocSearchFields,
  type TocSearchScope,
} from "../../search/results/toc";
import { summarizeSourceLocations } from "../../../shared/source/source-location-summary.mjs";
import {
  omitOutlineSources,
  outlineSourcesFromMarkup,
  presentOutlineSourceSummary,
  type TocSourceLocation,
} from "../../reader/outline/reader-outline-sources";
import { syncOutlineDetails } from "../../reader/outline/reader-outline-details";

type Record = Omit<Section, "title"> & {
  title: string | LogicalRangeRef;
  end: number;
  span?: number;
  html: string | LogicalRangeRef;
  text: LogicalRangeRef;
  searchFields?: TocSearchFields;
  sourceSummary?: TocSourceLocation[] | LogicalRangeRef | null;
  disclosure?: LogicalSectionBinding | null;
  navigation?: Omit<LogicalNavigationReceipt, "root">;
};
export type LogicalOutlineRecord = Record & { ordinal: number };
type SectionRecord = Omit<Record, "title"> & { title: string; ordinal: number };
export type LogicalOutlineDepth = { min: number; max: number; count?: number };
type DepthSummary = LogicalOutlineDepth | { min: null; max: null; count: 0 };
type Depths = { all?: DepthSummary };
const availableDepth = (value: DepthSummary | undefined): LogicalOutlineDepth | undefined =>
  value && value.min !== null && value.max !== null
    ? { min: value.min, max: value.max, count: value.count }
    : undefined;
type Coordinate = { ordinal: number };
type RangeRow<T> = NonNullable<ReturnType<LogicalRange<T>["prepared"]>>;
/** Placement changes values at the public read boundary, never authenticated
 * page bytes. Revised roots retain the original transport/cache and mapper. */
class LogicalOutlineRange<T> extends LogicalRange<T> {
  constructor(
    private input: LogicalRange<T>,
    private value: (row: RangeRow<T>) => T,
  ) {
    super(input.root);
  }
  override page(...args: Parameters<LogicalRange<T>["page"]>) {
    return this.input.page(...args);
  }
  override peek(...args: Parameters<LogicalRange<T>["peek"]>) {
    return this.input.peek(...args);
  }
  override revised(root: LogicalRangeRef) {
    return new LogicalOutlineRange(this.input.revised(root), this.value);
  }
  override prepared(ordinal: number) {
    const row = super.prepared(ordinal);
    return row && { ...row, value: this.value(row) };
  }
  override async *range(...args: Parameters<LogicalRange<T>["range"]>) {
    for await (const row of super.range(...args)) yield { ...row, value: this.value(row) };
  }
  override async *byExtent(...args: Parameters<LogicalRange<T>["byExtent"]>) {
    for await (const row of super.byExtent(...args)) yield { ...row, value: this.value(row) };
  }
  override async locate(...args: Parameters<LogicalRange<T>["locate"]>) {
    const row = await super.locate(...args);
    return { ...row, value: this.value(row) };
  }
}
type OutlinePosition = {
  generation?: string;
  position?: number;
  anchor?: { id: string; fraction: number };
};
type SearchBranch = { from: number; to: number; filter: string; children?: LogicalRangeRef };
type Manifest = {
  version: 1 | 2 | 3;
  root: LogicalRangeRef;
  geometry: LogicalRangeRef;
  search: LogicalRangeRef;
  fieldSearch?: boolean;
  index?: LogicalAddressIndex | null;
  positions?: RangePositionsV1;
  depths?: Depths;
  documentRoot?: string;
};
const BAND = 262144;
class OutlineWindowChanged extends DOMException {
  constructor() {
    super("目录窗口已经改变", "AbortError");
  }
}

/** Data consumers resolve the same immutable directory without creating a
 * viewport or staging outline DOM. The generation also owns its transport. */
export class LogicalOutlineDirectory {
  protected sourceCutoff = 1;
  readonly rows: LogicalRange<Record>;
  private addresses: LogicalAddresses | LogicalRangePositions | null;
  private depthSummary?: Promise<LogicalOutlineDepth | undefined>;
  private readonly sourceSummaries = new Map<number, TocSourceLocation[]>();
  constructor(
    readonly manifest: Manifest,
    private base = document.baseURI,
    private directory: PayloadDirectory | null = payloadDirectoryFromPage(),
  ) {
    if (
      ![1, 2, 3].includes(manifest.version) ||
      manifest.root.count !== manifest.geometry.count ||
      (manifest.version === 3 && manifest.positions?.root.digest !== manifest.root.digest)
    )
      throw Error("逻辑目录入口无效");
    const rows = new LogicalRange<Record>(manifest.root, base, undefined, directory);
    this.rows =
      manifest.version === 3
        ? new LogicalOutlineRange(rows, (row) => ({ ...row.value, end: row.ordinal + row.value.span! }))
        : rows;
    // The producer emits no address tree when there are no authored sections.
    // A nonempty outline still requires its ordinary authenticated index.
    if (manifest.version !== 3 && !manifest.index && manifest.root.count !== 0)
      throw Error("逻辑地址目录无效");
    this.addresses =
      manifest.version === 3
        ? new LogicalRangePositions(manifest.positions!, base, directory)
        : manifest.index
          ? new LogicalAddresses(manifest.index, base, directory)
          : null;
  }
  /** Geometry needs original row addresses, not titles or their HTML/text
   * payloads. Share the authenticated radix descent for the active frontier. */
  async ordinals(ids: Iterable<string>, signal: AbortSignal): Promise<Map<string, number>> {
    signal.throwIfAborted();
    return this.addresses ? this.addresses.getMany(ids, signal) : new Map();
  }
  async record(id: string, signal: AbortSignal): Promise<LogicalOutlineRecord | null> {
    signal.throwIfAborted();
    const ordinal = this.addresses ? await this.addresses.get(id, signal) : null;
    return ordinal === null ? null : { ...(await this.rows.get(ordinal, signal)), ordinal };
  }
  /** Grouping needs authored hierarchy, not every title's text payload.
   * Read the bounded requested rows in order and leave rich fields lazy. */
  async recordMany(ids: Iterable<string>, signal: AbortSignal): Promise<Map<string, LogicalOutlineRecord>> {
    const positions = await this.ordinals(ids, signal),
      wanted = new Map([...positions].map(([id, ordinal]) => [ordinal, id])),
      ordinals = [...wanted.keys()].sort((a, b) => a - b),
      result = new Map<string, LogicalOutlineRecord>();
    for (let at = 0; at < ordinals.length;) {
      const from = ordinals[at++];
      let to = from + 1;
      while (ordinals[at] === to) {
        at++;
        to++;
      }
      for await (const { value, ordinal } of this.rows.range(from, to, signal))
        result.set(wanted.get(ordinal)!, { ...value, ordinal });
    }
    return result;
  }
  async path(id: string, signal: AbortSignal): Promise<LogicalOutlineRecord[]> {
    const path: LogicalOutlineRecord[] = [];
    for (
      let row = await this.record(id, signal);
      row;
      row = row.parent ? await this.record(row.parent, signal) : null
    )
      path.push(row);
    return path;
  }
  async depths(signal: AbortSignal): Promise<LogicalOutlineDepth | undefined> {
    if (this.manifest.depths) return availableDepth(this.manifest.depths.all);
    if (!this.depthSummary) {
      // Compatibility generations lack this constant-size producer summary.
      // One lifetime-owned scan supplies the missing depth range.
      const scan = async () => {
        let min = Infinity,
          max = -Infinity;
        for await (const { value: row, ordinal } of this.rows.range(0, this.rows.root.count, signal)) {
          min = Math.min(min, row.depth);
          max = Math.max(max, row.depth);
          if (ordinal % 32 === 31) await yieldReaderTask();
        }
        signal.throwIfAborted();
        return min <= max ? { min, max } : undefined;
      };
      this.depthSummary = scan().catch((error) => {
        this.depthSummary = undefined;
        throw error;
      });
    }
    return this.depthSummary;
  }
  async get(id: string, signal = new AbortController().signal): Promise<SectionRecord | null> {
    const record = await this.record(id, signal);
    if (!record) return null;
    return {
      ...record,
      title: typeof record.title === "string" ? record.title : await this.text(record.title, signal),
    };
  }
  async getMany(ids: Iterable<string>, signal: AbortSignal): Promise<Map<string, SectionRecord>> {
    const positions = await this.ordinals(ids, signal),
      result = new Map<string, SectionRecord>();
    for (const [id, ordinal] of positions) {
      const record = await this.rows.get(ordinal, signal);
      result.set(id, {
        ...record,
        ordinal,
        title: typeof record.title === "string" ? record.title : await this.text(record.title, signal),
      });
    }
    return result;
  }
  async text(ref: string | LogicalRangeRef, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (typeof ref === "string") return ref;
    let value = "";
    for await (const chunk of logicalText(
      new LogicalRange<string>(ref, this.base, undefined, this.directory),
      0,
      ref.extent,
      signal,
    ))
      value += chunk;
    return value;
  }
  /** Close the requested fields through their existing pages before decoding
   * individual strings. Each frontier shares physical address/pack discovery. */
  async texts(refs: readonly (string | LogicalRangeRef)[], signal: AbortSignal): Promise<string[]> {
    let pending = refs.flatMap((ref) =>
      typeof ref === "string"
        ? []
        : [{ ref, range: new LogicalRange<string>(ref, this.base, undefined, this.directory) }],
    );
    while (pending.length) {
      signal.throwIfAborted();
      const unique = [...new Map(pending.map((entry) => [entry.ref.digest, entry])).values()];
      const requests = (direct: boolean) =>
        unique
          .filter(
            ({ ref, range }) =>
              !range.peek(ref) &&
              Boolean(this.directory?.directRange(range.root.digest, this.base)) === direct,
          )
          .map(({ ref }) => ({ url: new URL(ref.file, this.base).href, digest: ref.digest }));
      await Promise.all([
        prepareShardContents(requests(true), signal, null),
        prepareShardContents(requests(false), signal, this.directory),
      ]);
      const next: typeof pending = [];
      for (const { ref, range } of unique) {
        const page = await range.page(ref, signal);
        for (const child of page.children ?? (page.source ? [page.source] : []))
          next.push({ ref: child, range });
      }
      pending = next;
    }
    return Promise.all(refs.map((ref) => this.text(ref, signal)));
  }
  async sourceSummary(row: LogicalOutlineRecord, signal: AbortSignal) {
    if (row.depth <= this.sourceCutoff || row.sourceSummary === null || row.end === row.ordinal + 1) return;
    if (Array.isArray(row.sourceSummary)) return row.sourceSummary;
    const cached = this.sourceSummaries.get(row.ordinal);
    if (cached) return cached;
    let sources: TocSourceLocation[];
    if (row.sourceSummary) sources = JSON.parse(await this.text(row.sourceSummary, signal));
    else {
      // Publications without stored summaries still carry their per-row source bindings.
      const locations: TocSourceLocation[] = [];
      const budget = createReaderTaskBudget(signal);
      let inherited = false;
      for await (const { value, ordinal } of this.rows.range(row.ordinal, row.end, signal, {
        prefetch: true,
      })) {
        const own = outlineSourcesFromMarkup(await this.text(value.html, signal));
        if (ordinal > row.ordinal && own.length) inherited = true;
        for (const source of own) locations.push(source);
        const pause = budget();
        if (pause) await pause;
      }
      sources = inherited ? summarizeSourceLocations(locations) : [];
    }
    signal.throwIfAborted();
    this.sourceSummaries.set(row.ordinal, sources);
    return sources;
  }
}

/** A directory is a projection of the logical document, not a resident DOM
 * tree. Payloads, geometry edits, masks and query results share range pages. */
export class LogicalOutline extends LogicalOutlineDirectory {
  private mapFacade?: LogicalOutlineMap;
  private authorSectionState = true;
  private geometry: LogicalRange<Coordinate>;
  private visibility?: LogicalVisibility;
  private origin = 0;
  private installed = false;
  private current: { item: HTMLElement; ordinal: number; height: number; start: number }[] = [];
  private savedPosition?: OutlinePosition;
  private trace = new URL(location.href).searchParams.has("reader-timing");
  private metadata = new WeakMap<HTMLElement, LogicalOutlineRecord>();
  private sectionFolds = new WeakMap<HTMLElement, LogicalSectionFold>();
  private lifetime = new AbortController();
  private pending?: AbortController;
  private windowRequest?: AbortController;
  private windowSettled?: Promise<void>;
  private followRequest?: AbortController;
  private keyboardRequest?: AbortController;
  private deferredMeasure = false;
  private projection = 0;
  private viewportKey = "";
  private committedWidth = 0;
  private committedProjection = -1;
  private requestedViewport?: { key: string; controller: AbortController };
  private installing = false;
  private ready: Promise<void> = Promise.resolve();
  private requestFrame = 0;
  private decorate: (item: HTMLElement) => void = () => {};
  private change = () => {};
  private projectionSignature = "";
  private projecting = false;
  private unfilteredPosition = 0;
  private foldProjection?: {
    projection: number;
    depth?: number;
    root: LogicalRangeRef;
    folds: Map<string, boolean>;
    temporary: Set<string>;
    state?: LogicalSectionState;
  };
  private selection?: {
    depth?: number;
    folds: Map<string, boolean>;
    temporary: Set<string>;
    query: string;
    field: TocSearchScope;
    matches: (text: string) => boolean;
    approximate: boolean;
    state?: LogicalSectionState;
  };
  constructor(
    manifest: Manifest,
    private nav: HTMLElement,
    private view: OutlineViewport,
  ) {
    super(manifest);
    this.geometry = this.coordinate(manifest.geometry);
    view.bindWindow({
      request: () => this.schedule(),
      measure: (rows) => this.measure(rows),
      key: (key, item) => {
        void this.key(key, item).catch((error) => {
          if (!this.lifetime.signal.aborted && error?.name !== "AbortError")
            console.error("目录键盘导航失败", error);
        });
      },
    });
    for (const type of ["wheel", "pointerdown", "touchstart", "keydown"])
      nav.addEventListener(
        type,
        () => {
          this.cancelFollowing();
          this.windowRequest?.abort();
          this.keyboardRequest?.abort();
        },
        {
          // Cancel the previous interaction before the viewport's key handler
          // starts its replacement. Browser microtask checkpoints can otherwise
          // run that handler's resolved awaits before the next bubble listener.
          capture: true,
          passive: true,
          signal: this.lifetime.signal,
        },
      );
    document.addEventListener(
      "selectionchange",
      () => {
        const selection = getSelection();
        if (selection?.rangeCount && !selection.isCollapsed) this.cancelFollowing();
      },
      { signal: this.lifetime.signal },
    );
    addEventListener("pagehide", (event) => {
      if (!event.persisted) {
        this.lifetime.abort();
        this.pending?.abort();
        this.keyboardRequest?.abort();
        cancelAnimationFrame(this.requestFrame);
      }
    });
  }
  private coordinate(root: LogicalRangeRef) {
    const range = new LogicalRange<Coordinate>(
      root,
      document.baseURI,
      undefined,
      undefined,
      readLogicalStatePage<Coordinate>,
    );
    return this.placedCoordinates(range);
  }
  private placedCoordinates(range: LogicalRange<Coordinate>) {
    return this.manifest.version === 3
      ? new LogicalOutlineRange(range, (row) =>
          row.value.ordinal === undefined ? { ...row.value, ordinal: row.ordinal } : row.value,
        )
      : range;
  }
  bind(decorate: (item: HTMLElement) => void, changed: () => void) {
    this.decorate = decorate;
    this.change = changed;
  }
  items() {
    return this.current.map((row) => row.item);
  }
  recordFor(item: HTMLElement): LogicalOutlineRecord | undefined {
    return this.metadata.get(item);
  }
  rememberNavigation(item: HTMLElement) {
    const row = this.metadata.get(item);
    if (row?.navigation && this.manifest.documentRoot)
      rememberLogicalNavigationReceipt(row.id, { ...row.navigation, root: this.manifest.documentRoot });
  }
  foldFor(id: string, item?: HTMLElement): LogicalSectionFold | undefined {
    const row = item ?? this.current.find((row) => row.item.dataset.sectionId === id)?.item;
    return row && this.sectionFolds.get(row);
  }
  renderedRecord(id: string): LogicalOutlineRecord | undefined {
    const item = this.current.find((row) => row.item.dataset.sectionId === id)?.item;
    return item ? this.metadata.get(item) : undefined;
  }
  async item(row: LogicalOutlineRecord, signal: AbortSignal): Promise<HTMLElement> {
    return this.renderItem(row, await this.text(row.html, signal));
  }
  private renderItem(row: LogicalOutlineRecord, markup: string, fold?: LogicalSectionFold): HTMLElement {
    const template = document.createElement("template");
    template.innerHTML = markup;
    const item = template.content.firstElementChild;
    if (!(item instanceof HTMLElement) || item.dataset.sectionId !== row.id)
      throw Error("逻辑目录行身份不一致");
    this.metadata.set(item, row);
    if (fold) this.sectionFolds.set(item, fold);
    this.rememberNavigation(item);
    item.toggleAttribute("data-reader-leaf", row.end === row.ordinal + 1);
    this.decorate(item);
    return item;
  }
  private schedule() {
    if (this.installing || this.requestFrame || this.lifetime.signal.aborted) return;
    this.requestFrame = requestAnimationFrame(() => {
      this.requestFrame = 0;
      this.request();
    });
  }
  private covers(position: number) {
    if (
      !this.installed ||
      this.committedProjection !== this.projection ||
      this.committedWidth !== this.nav.clientWidth
    )
      return false;
    const first = this.current[0],
      last = this.current.at(-1);
    if (!first || !last) return this.geometry.root.extent === 0;
    const height = this.nav.clientHeight,
      start = Math.max(0, Math.min(Math.max(0, this.geometry.root.extent - height), position)),
      end = Math.min(this.geometry.root.extent, start + height);
    if (first.start > start || last.start + last.height + 4 < end) return false;
    // These are the live, bounded rows. A theme/font/detail change may be
    // observable before ResizeObserver delivers its notification; do not reuse
    // geometry merely because the previous preparation has finished.
    return this.current.every(
      ({ item, height }) => Math.abs(item.getBoundingClientRect().height - height) <= 0.5,
    );
  }
  private request(force = false) {
    // Measurement and programmatic scroll events must not cancel an explicit
    // reveal/restore. Real input and a newer projection still cancel it.
    if (this.windowRequest) {
      this.deferredMeasure ||= force;
      return;
    }
    if (this.projecting || !this.nav.clientHeight || this.nav.hidden) return;
    const key = [
      this.projection,
      Math.round(this.nav.scrollTop),
      this.nav.clientWidth,
      this.nav.clientHeight,
    ].join(":");
    if (!force && key === this.requestedViewport?.key && !this.requestedViewport.controller.signal.aborted)
      return;
    if (!force && key === this.viewportKey) {
      this.pending?.abort();
      return;
    }
    if (!force && this.covers(this.origin + this.nav.scrollTop)) {
      this.pending?.abort();
      this.viewportKey = key;
      return;
    }
    this.pending?.abort();
    const controller = new AbortController();
    this.pending = controller;
    this.requestedViewport = { key, controller };
    const run = this.load(this.origin + this.nav.scrollTop, controller.signal);
    this.ready = run
      .catch((error) => {
        if (!controller.signal.aborted) throw error;
      })
      .finally(() => {
        if (this.pending === controller) this.pending = undefined;
        if (this.requestedViewport?.controller === controller) this.requestedViewport = undefined;
      });
    void this.ready.catch((error) => console.error("目录窗口准备失败", error));
  }
  private async withWindow<T>(
    follow: boolean,
    signal: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | null> {
    signal?.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    if (follow && this.windowRequest) return null;
    const controller = new AbortController(),
      abort = () => controller.abort(),
      revision = this.projection;
    this.windowRequest?.abort();
    this.windowRequest = controller;
    if (!this.projecting) {
      this.pending?.abort();
      this.pending = controller;
    }
    signal?.addEventListener("abort", abort, { once: true });
    this.lifetime.signal.addEventListener("abort", abort, { once: true });
    const previousReady = this.ready;
    let complete!: () => void,
      fail!: (error: unknown) => void,
      failed = false,
      failure: unknown;
    this.ready = new Promise<void>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    this.windowSettled = this.ready;
    // The operation's caller owns the error. Other preparation consumers may
    // also await this same barrier, without an unhandled rejection when idle.
    void this.ready.catch(() => {});
    try {
      // The predecessor's caller still receives its cancellation. A new
      // interaction owns a different lifetime and may start after it settles.
      await previousReady.catch((error) => {
        if (error?.name !== "AbortError") throw error;
      });
      controller.signal.throwIfAborted();
      if (revision !== this.projection) return null;
      if (this.pending !== controller) this.pending?.abort();
      this.pending = controller;
      return await operation(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted || signal?.aborted || this.lifetime.signal.aborted) {
        failed = true;
        failure = error;
        throw error;
      }
      return null;
    } finally {
      if (failed) fail(failure);
      else complete();
      signal?.removeEventListener("abort", abort);
      this.lifetime.signal.removeEventListener("abort", abort);
      if (this.pending === controller) this.pending = undefined;
      if (this.windowRequest === controller) {
        this.windowRequest = undefined;
        this.windowSettled = undefined;
        const force = this.deferredMeasure;
        this.deferredMeasure = false;
        this.request(force);
      }
    }
  }
  async prepare() {
    this.request();
    for (;;) {
      const ready = this.ready;
      try {
        await ready;
      } catch (error) {
        if (ready === this.ready) throw error;
      }
      if (ready === this.ready) return;
    }
  }
  private selectionReleased(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const selected = () => {
      const selection = getSelection();
      return (
        selection &&
        !selection.isCollapsed &&
        [selection.anchorNode, selection.focusNode].some((node) => node && this.nav.contains(node))
      );
    };
    if (!selected()) return Promise.resolve();
    if (this.trace) console.debug("[reader timing] outline-selection", "waiting");
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        document.removeEventListener("selectionchange", change);
        signal.removeEventListener("abort", abort);
      };
      const change = () => {
        if (selected()) return;
        cleanup();
        if (this.trace) console.debug("[reader timing] outline-selection", "released");
        resolve();
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      document.addEventListener("selectionchange", change);
      signal.addEventListener("abort", abort, { once: true });
      change();
    });
  }
  private async load(
    position: number,
    signal: AbortSignal,
    animate = false,
    geometry = this.geometry,
    reading?: { rank: number; fraction: number; offset?: number },
  ): Promise<void> {
    const projection = this.projection;
    for (;;) {
      signal.throwIfAborted();
      const baseline = this.geometry;
      let prepared: PreparedProjectionParticipant | undefined;
      try {
        prepared = await this.prepareWindow(position, signal, animate, geometry, reading);
        signal.throwIfAborted();
        if (projection !== this.projection) throw new OutlineWindowChanged();
        if (!prepared) {
          // A hidden sidebar still accepts its logical projection. Its next
          // visible request must use that root, not rows from the old filter.
          this.geometry = geometry;
          this.committedProjection = -1;
          this.viewportKey = "";
          return;
        }
        prepared.validate();
        prepared.commit();
        return;
      } catch (error) {
        signal.throwIfAborted();
        // A sidebar resize can invalidate a private window between awaits
        // without replacing its configuration. Prepare the same demand again;
        // rejecting it would leave the new signature with the old live rows.
        if (!(error instanceof OutlineWindowChanged) || projection !== this.projection) throw error;
        if (geometry === baseline) geometry = this.geometry;
      } finally {
        prepared?.release();
      }
    }
  }
  private async prepareWindow(
    position: number,
    signal: AbortSignal,
    animate = false,
    geometry = this.geometry,
    reading?: { rank: number; fraction: number; offset?: number },
    deferNotify = false,
    state = this.selection?.state,
  ): Promise<PreparedProjectionParticipant | undefined> {
    const started = performance.now();
    let passes = 0,
      recordsMs = 0,
      stateMs = 0,
      layoutMs = 0;
    const baseline = this.geometry,
      projection = this.projection,
      height = this.nav.clientHeight,
      width = this.nav.clientWidth;
    if (!height) return;
    const previous = new Map(this.current.map((row) => [row.ordinal, row]));
    const sourceSummaries = new Map<number, TocSourceLocation[] | undefined>();
    for (;;) {
      if (reading) {
        const start = await geometry.prefix(reading.rank, signal),
          end = await geometry.prefix(reading.rank + 1, signal);
        position = start + (end - start) * reading.fraction - (reading.offset ?? 0);
      }
      position = Math.max(0, Math.min(Math.max(0, geometry.root.extent - height), position));
      const origin =
        geometry.root.extent <= BAND
          ? 0
          : Math.max(0, Math.min(geometry.root.extent - BAND, position - BAND / 2));
      const rows: OutlineWindowRow[] = [],
        records: { item: HTMLElement; ordinal: number; height: number }[] = [],
        coordinates: RangeRow<Coordinate>[] = [],
        requested: { row: RangeRow<Coordinate>; record: LogicalOutlineRecord }[] = [];
      const recordsStarted = performance.now();
      for await (const row of geometry.byExtent(Math.max(0, position - 400), position + height + 400, signal))
        coordinates.push(row);
      // These visible coordinates are already known. Their native row records
      // may occupy different physical pages; one cold title must not postpone
      // requesting the next title in the same bounded sidebar window.
      for (let start = 0; start < coordinates.length; start += 4) {
        requested.push(
          ...(await Promise.all(
            coordinates.slice(start, start + 4).map(async (row) => ({
              row,
              record: { ...(await this.rows.get(row.value.ordinal, signal)), ordinal: row.value.ordinal },
            })),
          )),
        );
      }
      // The bounded directory window's titles and disclosure states are
      // independent reads. Do not serialize every row's object-store descent.
      const [, states] = await Promise.all([
        (async () => {
          for (let start = 0; start < requested.length; start += 4) {
            const batch = await Promise.all(
              requested.slice(start, start + 4).map(async ({ row, record }) => {
                // Keep live rows unchanged until the complete projection commits.
                const old = previous.get(row.value.ordinal)?.item,
                  item = old ? (old.cloneNode(true) as HTMLElement) : await this.item(record, signal);
                this.metadata.set(item, record);
                item.toggleAttribute("data-reader-leaf", record.end === record.ordinal + 1);
                return { row, item };
              }),
            );
            for (const { row, item } of batch) {
              rows.push({
                item,
                ordinal: row.value.ordinal,
                position: row.ordinal,
                top: row.start - origin,
                height: Math.max(0, row.extent - 4),
              });
              records.push({ item, ordinal: row.ordinal, height: row.extent - 4 });
            }
          }
          recordsMs += performance.now() - recordsStarted;
        })(),
        (async () => {
          const stateStarted = performance.now(),
            states = await state?.read(
              requested.map(({ record }) => record.id),
              signal,
              new Map(
                requested.flatMap(({ record }) =>
                  record.disclosure === undefined ? [] : [[record.id, record.disclosure] as const],
                ),
              ),
              { presentation: true },
            );
          stateMs += performance.now() - stateStarted;
          return states;
        })(),
      ]);
      signal.throwIfAborted();
      for (const row of rows) {
        const record = this.metadata.get(row.item)!;
        const state = states?.get(record.id);
        if (state) this.sectionFolds.set(row.item, state);
        if (!sourceSummaries.has(row.ordinal)) {
          sourceSummaries.set(row.ordinal, await this.sourceSummary(record, signal));
        }
        presentOutlineSourceSummary(row.item, sourceSummaries.get(row.ordinal));
        this.decorate(row.item);
      }
      const layoutStarted = performance.now(),
        heights = await measureSidebarRows(
          this.nav,
          rows,
          (row) => row.item.cloneNode(true) as HTMLElement,
          signal,
        );
      layoutMs += performance.now() - layoutStarted;
      passes++;
      signal.throwIfAborted();
      const edits = heights.flatMap((height, index) =>
        height > 0 && Math.abs(height - rows[index].height) > 0.5
          ? [{ ordinal: records[index].ordinal, extent: height + 4 }]
          : [],
      );
      if (edits.length) {
        const anchor = rows.findIndex((row) => row.top + origin + row.height > position);
        const before = anchor >= 0 ? rows[anchor].top + origin : 0;
        const root = await replaceLogicalRangeRows(
          geometry.root,
          edits,
          (ref: LogicalRangeRef) => geometry.page(ref, signal),
          (page: LogicalRangePage<Coordinate>) => writeLogicalStatePage(page, signal),
          signal,
        );
        signal.throwIfAborted();
        if (baseline !== this.geometry) throw new OutlineWindowChanged();
        geometry = geometry.revised(root);
        if (anchor >= 0) position += (await geometry.prefix(records[anchor].ordinal, signal)) - before;
        continue;
      }
      signal.throwIfAborted();
      if (baseline !== this.geometry) throw new OutlineWindowChanged();
      // Keeping a directory selection is not a successful projection commit.
      // Wait for its release (or cancellation) instead of publishing a new
      // filter signature with the old geometry still on screen.
      await this.selectionReleased(signal);
      signal.throwIfAborted();
      if (baseline !== this.geometry) throw new OutlineWindowChanged();
      let released = false;
      const validate = () => {
        signal.throwIfAborted();
        if (
          released ||
          baseline !== this.geometry ||
          projection !== this.projection ||
          width !== this.nav.clientWidth ||
          height !== this.nav.clientHeight
        )
          throw new OutlineWindowChanged();
      };
      return {
        validate,
        commit: () => {
          validate();
          if (this.trace)
            console.debug(
              "[reader timing] outline-window",
              JSON.stringify({
                at: performance.now(),
                totalMs: performance.now() - started,
                recordsMs,
                stateMs,
                layoutMs,
                passes,
                rows: rows.length,
              }),
            );
          this.installing = true;
          try {
            const previousOrigin = this.origin;
            const currentPosition = previousOrigin + this.nav.scrollTop;
            const first = rows[0],
              last = rows.at(-1);
            const placement =
              this.view.followingScroll &&
              previousOrigin === origin &&
              first &&
              last &&
              currentPosition >= first.top + origin &&
              currentPosition + height <= last.top + origin + last.height + 4
                ? currentPosition
                : position;
            // Retain committed row identity for focus, selection and track motion.
            // Only this synchronous commit may decorate the live objects.
            for (const row of rows) {
              const old = previous.get(row.ordinal)?.item,
                record = this.metadata.get(row.item)!;
              if (!old) continue;
              this.metadata.set(old, record);
              const fold = this.sectionFolds.get(row.item);
              if (fold) this.sectionFolds.set(old, fold);
              old.toggleAttribute("data-reader-leaf", record.end === record.ordinal + 1);
              presentOutlineSourceSummary(old, sourceSummaries.get(row.ordinal));
              this.decorate(old);
              row.item = old;
            }
            this.geometry = geometry;
            this.origin = origin;
            this.current = rows.map((row) => ({
              item: row.item,
              ordinal: row.ordinal,
              height: row.height,
              start: row.top + origin,
            }));
            this.view.installWindow(
              rows,
              Math.min(BAND, geometry.root.extent),
              geometry.root.count,
              animate && origin === previousOrigin,
            );
            this.nav.scrollTop = placement - origin;
            this.installed = true;
            this.committedWidth = this.nav.clientWidth;
            this.committedProjection = this.projection;
            // Folding reuses the measured root of this committed projection.
            if (this.foldProjection?.projection === projection) this.foldProjection.root = geometry.root;
            this.viewportKey = [
              this.projection,
              Math.round(this.nav.scrollTop),
              this.nav.clientWidth,
              this.nav.clientHeight,
            ].join(":");
            if (!deferNotify) this.change();
          } finally {
            this.installing = false;
          }
        },
        notify: () => this.change(),
        release: () => {
          released = true;
        },
      };
    }
  }

  private measure(rows: { item: HTMLElement; height: number }[]) {
    if (!this.installed || this.installing) return;
    if (
      rows.some(
        (row) =>
          row.height > 0 &&
          Math.abs(
            row.height - (this.current.find((known) => known.item === row.item)?.height ?? row.height),
          ) > 0.5,
      )
    )
      this.request(true);
  }
  private signature(
    value: NonNullable<LogicalOutline["selection"]>,
    visibility = value.state?.visibility ?? this.visibility,
  ) {
    return JSON.stringify([
      value.depth,
      [...value.folds],
      [...value.temporary],
      value.query,
      value.field,
      value.approximate,
      value.state?.identity,
      visibility?.identity,
    ]);
  }
  configure(value: NonNullable<LogicalOutline["selection"]>) {
    const signature = this.signature(value),
      old = this.selection,
      selection = { ...value, folds: new Map(value.folds), temporary: new Set(value.temporary) },
      nextVisibility = value.state?.visibility ?? this.visibility,
      stateOnly =
        !this.projecting &&
        !!old?.state &&
        !!value.state &&
        old.matches === value.matches &&
        this.signature({ ...selection, state: old.state }, nextVisibility) === this.projectionSignature;
    if (value.query && !old?.query) this.unfilteredPosition = this.origin + this.nav.scrollTop;
    if (signature === this.projectionSignature && old?.matches === value.matches) {
      // A return to the committed state also supersedes an uncommitted
      // state-only comparison, without cancelling the same real projection.
      if (!this.projecting) this.pending?.abort();
      this.selection = selection;
      this.items().forEach(this.decorate);
      return;
    }
    this.windowRequest?.abort();
    this.keyboardRequest?.abort();
    this.pending?.abort();
    const controller = new AbortController();
    this.pending = controller;
    let revision: number | undefined;
    const run = async () => {
      if (stateOnly) {
        let changed = false;
        for await (const _change of value.state!.changes(old!.state, controller.signal)) {
          changed = true;
          break;
        }
        controller.signal.throwIfAborted();
        if (!changed) {
          // Contexts and component views share the state head, but do not
          // replace Section content or revoke an adopted outline baseline.
          // Keep the committed selection until this domain comparison finishes.
          this.selection = selection;
          this.visibility = nextVisibility;
          this.projectionSignature = signature;
          if (this.foldProjection && !value.query) this.foldProjection.state = value.state;
          return;
        }
      }
      this.selection = selection;
      this.projectionSignature = signature;
      revision = ++this.projection;
      this.projecting = true;
      this.nav.setAttribute("aria-busy", "true");
      let reusedFolds = false;
      const authorSectionState =
        (value.state ? await value.state.authorDefault(controller.signal) : true) &&
        !nextVisibility?.reference.outline?.count;
      let root = this.manifest.geometry;
      if (value.query)
        root = await this.filter(
          value.query,
          value.field,
          value.matches,
          value.approximate,
          controller.signal,
          nextVisibility,
        );
      else {
        const previous = this.foldProjection,
          reusable =
            !!previous &&
            (value.state ? !!previous.state : !previous.state && previous.depth === value.depth);
        reusedFolds = reusable;
        let geometry = this.coordinate(reusable ? previous.root : root);
        const folded = (row: Record, ordinal: number, selection: typeof value) =>
          !selection.temporary.has(row.id) &&
          (selection.folds.get(row.id) ??
            (selection.depth !== undefined && row.depth >= selection.depth && row.end > ordinal + 1));
        const mask = async (row: Record, ordinal: number, hidden: boolean) => {
          if (row.end === ordinal + 1) return;
          const root = await maskLogicalRange(
            geometry.root,
            ordinal + 1,
            row.end,
            "outline:" + row.id,
            hidden,
            (ref: LogicalRangeRef) => geometry.page(ref, controller.signal),
            (page: LogicalRangePage<Coordinate>) => writeLogicalStatePage(page, controller.signal),
            controller.signal,
          );
          geometry = geometry.revised(root);
        };
        if (value.state) {
          for await (const change of value.state.changes(
            reusable ? previous?.state : undefined,
            controller.signal,
          )) {
            const row = await this.record(change.id, controller.signal);
            if (row) await mask(row, row.ordinal, change.folded && !value.temporary.has(row.id));
          }
          // Temporary expansion follows only the active ancestor path. It is
          // not another permanent disclosure table and never mutates the body.
          const ids = new Set([...(reusable ? previous!.temporary : []), ...value.temporary]);
          const records = new Map<string, LogicalOutlineRecord>();
          for (const id of ids) {
            const row = await this.record(id, controller.signal);
            if (row) records.set(id, row);
          }
          const states = ids.size
            ? await value.state.read(
                ids,
                controller.signal,
                new Map(
                  [...records].flatMap(([id, row]) =>
                    row.disclosure === undefined ? [] : [[id, row.disclosure] as const],
                  ),
                ),
              )
            : undefined;
          for (const [id, row] of records) {
            if (row) await mask(row, row.ordinal, !!states?.get(id)?.folded && !value.temporary.has(id));
          }
        } else if (reusable) {
          const keys = new Set([
            ...previous.folds.keys(),
            ...value.folds.keys(),
            ...previous.temporary,
            ...value.temporary,
          ]);
          for (const id of keys) {
            const row = await this.record(id, controller.signal);
            if (!row) continue;
            const hidden = folded(row, row.ordinal, value);
            if (hidden !== folded(row, row.ordinal, { ...value, ...previous }))
              await mask(row, row.ordinal, hidden);
          }
        } else if (value.depth !== undefined) {
          for await (const { value: row, ordinal } of this.rows.range(
            0,
            this.rows.root.count,
            controller.signal,
          ))
            if (folded(row, ordinal, value)) await mask(row, ordinal, true);
        } else {
          for (const id of value.folds.keys()) {
            const row = await this.record(id, controller.signal);
            if (row && folded(row, row.ordinal, value)) await mask(row, row.ordinal, true);
          }
        }
        root = geometry.root;
      }
      if (nextVisibility && !value.query)
        root = await this.projectVisibility(
          root,
          nextVisibility,
          reusedFolds ? this.visibility : undefined,
          controller.signal,
        );
      controller.signal.throwIfAborted();
      const sameSearch = value.query === old?.query && (!value.query || value.field === old?.field);
      const position =
        !value.query && old?.query
          ? this.unfilteredPosition
          : !sameSearch
            ? 0
            : this.origin + this.nav.scrollTop;
      await this.load(position, controller.signal, sameSearch, this.coordinate(root));
      if (this.projection === revision) {
        this.authorSectionState = authorSectionState;
        this.visibility = nextVisibility;
      }
      if (!value.query && this.projection === revision)
        this.foldProjection = {
          projection: this.projection,
          depth: value.depth,
          root: this.geometry.root,
          folds: new Map(value.folds),
          temporary: new Set(value.temporary),
          state: value.state,
        };
    };
    this.ready = run()
      .catch((error) => {
        if (!controller.signal.aborted) throw error;
      })
      .finally(() => {
        if (this.pending === controller) this.pending = undefined;
        if (revision !== undefined && this.projection === revision) {
          this.projecting = false;
          this.nav.removeAttribute("aria-busy");
        }
      });
    void this.ready.catch((error) => console.error("目录投影准备失败", error));
  }
  private async projectVisibility(
    root: LogicalRangeRef,
    next: LogicalVisibility,
    previous: LogicalVisibility | undefined,
    signal: AbortSignal,
  ) {
    const budget = createReaderTaskBudget(signal);
    let geometry = this.coordinate(root);
    const apply = async (changes: { from: number; to: number; hidden: boolean }[]) => {
      if (!changes.length) return;
      const before = geometry,
        changed = await withLogicalStatePages(
          signal,
          (pages) =>
            maskLogicalRangeBatch(
              before.root,
              changes,
              "reading-projection-outline",
              async (ref: LogicalRangeRef) => (await pages.read<Coordinate>(ref)) ?? before.page(ref, signal),
              (page: LogicalRangePage<Coordinate>) => pages.write(page),
              signal,
            ),
          { derived: true },
        );
      geometry = before.revised(changed);
    };
    let batch: { id: string; hidden: boolean }[] = [];
    const flush = async () => {
      const requested = batch;
      batch = [];
      const positions = await this.ordinals(
          requested.map((row) => row.id),
          signal,
        ),
        rows = new Map<number, boolean>(),
        changes: { from: number; to: number; hidden: boolean }[] = [];
      for (const { id, hidden } of requested) {
        const ordinal = positions.get(id);
        if (ordinal !== undefined) rows.set(ordinal, hidden);
      }
      for (const [ordinal, hidden] of [...rows].sort((a, b) => a[0] - b[0])) {
        const previous = changes.at(-1);
        if (previous?.to === ordinal && previous.hidden === hidden) previous.to++;
        else changes.push({ from: ordinal, to: ordinal + 1, hidden });
      }
      await apply(changes);
    };
    const applyIds = async (changes: AsyncIterable<{ id: string; hidden: boolean }>) => {
      for await (const change of changes) {
        const pause = budget();
        if (pause) await pause;
        batch.push(change);
        if (batch.length === 32) await flush();
      }
      if (batch.length) await flush();
    };
    const before = previous?.reference.outlineVisibility,
      after = next.reference.outlineVisibility;
    for (const product of [before, after])
      if (
        product &&
        (product.rows !== this.manifest.root.digest || product.root.count !== this.manifest.root.count)
      )
        throw Error("目录显隐根与当前目录行不一致");
    const ordinal =
      !!(before || after) &&
      (!!before || !previous?.reference.outline) &&
      (!!after || !next.reference.outline);
    const sameBase =
      before?.root.digest === after?.root.digest && before?.exclusions?.ref === after?.exclusions?.ref;
    if (!ordinal || sameBase) {
      await applyIds(next.outlineChanges(previous, signal));
      return geometry.root;
    }
    // First remove only the previous private overlay. The fixed selection's
    // author-ID tree is never enumerated to recover ordinal positions.
    if (previous) await applyIds(previous.outlineOverlayChanges(signal, true));
    const changes: { from: number; to: number; hidden: boolean }[] = [];
    const append = async (from: number, to: number, hidden: boolean) => {
      const last = changes.at(-1);
      if (last?.to === from && last.hidden === hidden) last.to = to;
      else changes.push({ from, to, hidden });
      if (changes.length === 128) {
        await apply(changes.splice(0));
      }
    };
    if (!after) await append(0, this.manifest.root.count, false);
    else {
      const range = new LogicalRange<null>(
        after.root,
        document.baseURI,
        undefined,
        undefined,
        readLogicalStatePage,
      );
      await range.page(after.root, signal);
      const visit = async (ref: LogicalRangeRef, from: number): Promise<void> => {
        const pause = budget();
        if (pause) await pause;
        if (ref.extent === 0 || ref.extent === ref.count) {
          await append(from, from + ref.count, ref.extent === 0);
          return;
        }
        const page = await range.page(ref, signal);
        if (page.children)
          for (const child of page.children) {
            await visit(child, from);
            from += child.count;
          }
        else if (page.rows)
          for (const row of page.rows) {
            if (row.value !== null || (row.extent !== 0 && row.extent !== 1)) throw Error("目录显隐单元无效");
            await append(from, from + 1, row.extent === 0);
            from++;
          }
        else throw Error("目录显隐范围无效");
      };
      await visit(after.root, 0);
    }
    await apply(changes);
    await applyIds(next.outlineOverlayChanges(signal));
    return geometry.root;
  }
  async prepareVisibility(
    next: LogicalVisibility,
    signal: AbortSignal,
    state?: LogicalSectionState,
  ): Promise<PreparedProjectionParticipant> {
    await this.ready;
    signal.throwIfAborted();
    this.windowRequest?.abort();
    this.keyboardRequest?.abort();
    const selection = state && this.selection ? { ...this.selection, state } : this.selection,
      previous = this.visibility,
      geometry = this.geometry,
      projection = this.projection,
      authorSectionState =
        (selection?.state ? await selection.state.authorDefault(signal) : true) &&
        !next.reference.outline?.count,
      coordinate = this.coordinate(this.geometry.root);
    let folded = coordinate;
    if (state && !selection?.query)
      for await (const change of state.changes(this.selection?.state, signal)) {
        const row = await this.record(change.id, signal);
        if (!row || row.end === row.ordinal + 1) continue;
        const root = await maskLogicalRange(
          folded.root,
          row.ordinal + 1,
          row.end,
          "outline:" + row.id,
          change.folded && !selection?.temporary.has(row.id),
          (ref: LogicalRangeRef) => folded.page(ref, signal),
          (page: LogicalRangePage<Coordinate>) => writeLogicalStatePage(page, signal),
          signal,
        );
        folded = folded.revised(root);
      }
    const root = selection?.query
        ? await this.filter(
            selection.query,
            selection.field,
            selection.matches,
            selection.approximate,
            signal,
            next,
          )
        : await this.projectVisibility(folded.root, next, previous, signal),
      window = await this.prepareWindow(
        this.origin + this.nav.scrollTop,
        signal,
        false,
        this.coordinate(root),
        undefined,
        true,
        selection?.state,
      );
    if (!window && this.nav.clientHeight) throw new DOMException("目录准备被替代", "AbortError");
    let released = false;
    const validate = () => {
      signal.throwIfAborted();
      if (released || this.geometry !== geometry || projection !== this.projection)
        throw new DOMException("目录投影已经改变", "AbortError");
      window?.validate();
    };
    return {
      validate,
      commit: () => {
        validate();
        window?.commit();
        this.visibility = next;
        this.selection = selection;
        this.authorSectionState = authorSectionState;
        if (!window) this.geometry = this.coordinate(root);
        if (this.foldProjection && !selection?.query) {
          this.foldProjection.root = this.geometry.root;
          if (state) this.foldProjection.state = state;
        }
        if (selection) this.projectionSignature = this.signature(selection, next);
      },
      notify: () => window?.notify?.(),
      release: () => {
        released = true;
        window?.release();
      },
    };
  }
  private async *searchBlocks(
    root: LogicalRangeRef,
    grams: string[],
    skipGramFilter: boolean,
    signal: AbortSignal,
    base = 0,
  ): AsyncGenerator<SearchBranch> {
    const search = new LogicalRange<SearchBranch>(root);
    for await (const block of search.range(0, search.root.count, signal)) {
      if (!skipGramFilter && !gramFilterMayContain(block.value.filter, grams)) continue;
      const value =
        this.manifest.version === 3
          ? { ...block.value, from: base + block.start, to: base + block.start + block.extent }
          : block.value;
      if (value.children) yield* this.searchBlocks(value.children, grams, skipGramFilter, signal, value.from);
      else yield value;
    }
  }
  private async *filterRows(
    query: string,
    field: TocSearchScope,
    matches: (text: string) => boolean,
    approximate: boolean,
    signal: AbortSignal,
    visibility = this.visibility,
  ) {
    let last = -1;
    // Older directories indexed only the combined display text.
    const skipGramFilter = approximate || (field !== "all" && !this.manifest.fieldSearch);
    const grams = skipGramFilter ? [] : queryGrams(query.trim().replace(/\s+/gu, " "));
    for await (const block of this.searchBlocks(this.manifest.search, grams, skipGramFilter, signal)) {
      for await (const row of this.rows.range(block.from, block.to, signal)) {
        const record = row.value;
        const matched =
          field === "all"
            ? matches(await this.text(record.text, signal))
            : matchesTocFields(
                record.searchFields ?? tocFieldsFromMarkup(await this.text(record.html, signal)),
                field,
                matches,
              );
        if (!matched || (visibility && (await visibility.hiddenOutline([record.id], signal)).has(record.id)))
          continue;
        const ancestors: number[] = [];
        for (let parent = row.value.parent; parent;) {
          const record = await this.record(parent, signal);
          if (!record) break;
          ancestors.push(record.ordinal);
          parent = record.parent;
        }
        for (const ordinal of [...ancestors.reverse(), row.ordinal]) {
          if (ordinal <= last) continue;
          last = ordinal;
          if (visibility) {
            const candidate = ordinal === row.ordinal ? row.value : await this.rows.get(ordinal, signal);
            if ((await visibility.hiddenOutline([candidate.id], signal)).has(candidate.id)) continue;
          }
          yield { value: { ordinal }, extent: 74 };
        }
      }
      await yieldReaderTask();
    }
  }
  private filter(
    query: string,
    field: TocSearchScope,
    matches: (text: string) => boolean,
    approximate: boolean,
    signal: AbortSignal,
    visibility = this.visibility,
  ) {
    return buildLogicalRange(this.filterRows(query, field, matches, approximate, signal, visibility), signal);
  }
  private async rank(ordinal: number, signal: AbortSignal): Promise<number | null> {
    if (!this.selection?.query) return ordinal;
    let low = 0,
      high = this.geometry.root.count;
    while (low < high) {
      const middle = Math.floor((low + high) / 2),
        value = await this.geometry.get(middle, signal);
      if (value.ordinal < ordinal) low = middle + 1;
      else high = middle;
    }
    return low < this.geometry.root.count && (await this.geometry.get(low, signal)).ordinal === ordinal
      ? low
      : null;
  }
  cancelFollowing() {
    this.followRequest?.abort();
    this.followRequest = undefined;
  }
  async reveal(
    id: string,
    follow = false,
    signal?: AbortSignal,
    canFollow = () => true,
  ): Promise<HTMLElement | null> {
    signal?.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    this.cancelFollowing();
    if (!follow) return this.revealWindow(id, false, signal);
    const controller = new AbortController(),
      combined = AbortSignal.any([controller.signal, this.lifetime.signal, ...(signal ? [signal] : [])]);
    this.followRequest = controller;
    try {
      for (;;) {
        combined.throwIfAborted();
        // Keep only the latest reading target. Explicit directory operations
        // finish first; their completion, not a timer, wakes this follower.
        while (this.windowRequest || this.projecting) {
          const ready = this.windowRequest ? this.windowSettled! : this.ready;
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(combined.reason);
            combined.addEventListener("abort", abort, { once: true });
            void ready
              .then(resolve, (error) => (error?.name === "AbortError" ? resolve() : reject(error)))
              .finally(() => combined.removeEventListener("abort", abort));
          });
          combined.throwIfAborted();
        }
        if (!canFollow()) return null;
        const revision = this.projection,
          result = await this.revealWindow(id, true, combined, () => {
            if (!canFollow() || signal?.aborted) return;
            void this.reveal(id, true, signal, canFollow).catch((error) => {
              if (error?.name !== "AbortError") console.error("目录跟随失败", error);
            });
          });
        combined.throwIfAborted();
        if (revision === this.projection) return result;
        // Configuration replacement cancels its window, but not the newest
        // reading intent. Resolve that target in the replacement projection.
      }
    } catch (error) {
      if (!controller.signal.aborted || signal?.aborted || this.lifetime.signal.aborted) throw error;
      return null;
    } finally {
      if (this.followRequest === controller) this.followRequest = undefined;
      controller.abort();
    }
  }
  private async revealWindow(
    id: string,
    follow: boolean,
    signal?: AbortSignal,
    arrived?: () => void,
  ): Promise<HTMLElement | null> {
    const revision = this.projection;
    return this.withWindow(follow, signal, async (signal) => {
      if (revision !== this.projection) return null;
      // The introduction has no active section. Follow it to the beginning
      // of the current visible directory, without selecting its first row.
      let record = id ? await this.record(id, signal) : null;
      if (!id && this.geometry.root.extent) {
        const ordinal = (await this.geometry.locate(0, signal)).value.ordinal;
        record = { ...(await this.rows.get(ordinal, signal)), ordinal };
      }
      if (revision !== this.projection || !record) return null;
      // Filtered projections carry original ordinals as values; normal geometry
      // retains the original row count and supports direct prefix lookup.
      const rank = await this.rank(record.ordinal, signal);
      if (rank === null) return null;
      const position = await this.geometry.prefix(rank, signal);
      if (revision !== this.projection || this.projecting) return null;
      const retained = this.current.find((row) => row.ordinal === record.ordinal);
      if (retained && this.covers(position - this.nav.clientHeight / 2 + retained.height / 2)) {
        this.view.reveal(retained.item, follow);
        return retained.item;
      }
      const height = this.nav.clientHeight;
      const extent = follow ? (await this.geometry.prefix(rank + 1, signal)) - position : 0;
      const fraction = follow && extent > 0 ? Math.min(extent, height) / extent / 2 : 0;
      const destination = Math.max(
        0,
        Math.min(this.geometry.root.extent - height, position + extent * fraction - height / 2),
      );
      if (follow && !document.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        // Let the ordinary virtual scroll prepare intermediate windows. If
        // the target spans physical bands, rebase at the visible position.
        const bounded = () =>
          Math.max(0, Math.min(this.nav.scrollHeight - height, destination - this.origin));
        if (
          Math.abs(bounded() - this.nav.scrollTop) <= 1 &&
          Math.abs(destination - this.origin - this.nav.scrollTop) > 1
        )
          await this.load(this.origin + this.nav.scrollTop, signal);
        if (Math.abs(bounded() - this.nav.scrollTop) > 1) {
          this.view.scrollFollowing(bounded(), arrived);
          return null;
        }
      }
      // Measuring a distant window may change every row around the target.
      // Keep its logical rank through that preparation, rather than keeping
      // the old pixel offset and leaving the requested row outside the window.
      await this.load(destination, signal, false, this.geometry, {
        rank,
        fraction,
        offset: height / 2,
      });
      signal.throwIfAborted();
      const item = this.items().find((item) => item.dataset.sectionId === record.id) ?? null;
      if (item) this.view.reveal(item, follow);
      return item;
    });
  }
  private async key(key: string, item?: HTMLElement) {
    this.keyboardRequest?.abort();
    const controller = new AbortController(),
      signal = controller.signal,
      abort = () => controller.abort();
    this.keyboardRequest = controller;
    this.lifetime.signal.addEventListener("abort", abort, { once: true });
    const revision = this.projection,
      started = performance.now(),
      trace = (phase: string, id?: string) => {
        if (this.trace)
          console.debug(
            "[reader timing] outline-key",
            JSON.stringify({
              key,
              phase,
              id,
              elapsedMs: performance.now() - started,
              revision,
              current: this.projection,
              scroll: this.origin + this.nav.scrollTop,
            }),
          );
      };
    trace("started");
    try {
      await this.ready.catch((error) => {
        if (error?.name !== "AbortError") throw error;
      });
      signal.throwIfAborted();
      trace("ready");
      if (revision !== this.projection) return;
      let position = this.origin + this.nav.scrollTop;
      if (key === "Home") position = 0;
      else if (key === "End") position = Math.max(0, this.geometry.root.extent - 1);
      else {
        const record = item ? this.current.find((row) => row.item === item) : undefined;
        const rank = record ? await this.rank(record.ordinal, signal) : null;
        const row = rank === null ? position : await this.geometry.prefix(rank, signal);
        position = Math.max(
          0,
          Math.min(this.geometry.root.extent - 1, row + (key === "ArrowUp" ? -1 : (record?.height ?? 0) + 4)),
        );
      }
      if (!this.geometry.root.extent) return;
      const row = await this.geometry.locate(position, signal);
      const target = await this.rows.get(row.value.ordinal, signal);
      trace("target", target.id);
      if (revision !== this.projection) return;
      signal.throwIfAborted();
      const element = await this.reveal(target.id, false, signal);
      trace(element ? "settled" : "cancelled", target.id);
      element?.querySelector<HTMLElement>(":scope > a")?.focus({ preventScroll: true });
    } finally {
      this.lifetime.signal.removeEventListener("abort", abort);
      if (this.keyboardRequest === controller) this.keyboardRequest = undefined;
    }
  }
  setActive(id: string) {
    this.view.setActive(id);
  }
  setSourceCutoff(cutoff: number) {
    if (cutoff === this.sourceCutoff) return;
    this.sourceCutoff = cutoff;
    for (const { item } of this.current) {
      if (Number(item.dataset.depth) <= cutoff) presentOutlineSourceSummary(item);
      this.decorate(item);
    }
    this.request(true);
  }
  snapshot() {
    const position = this.origin + this.nav.scrollTop;
    if (!this.nav.clientHeight && this.savedPosition) return this.savedPosition;
    const first = this.current.find((row) => row.start + row.height + 4 > position);
    return (this.savedPosition = {
      generation: this.manifest.root.digest,
      position,
      ...(first
        ? {
            anchor: {
              id: first.item.dataset.sectionId!,
              fraction: (position - first.start) / (first.height + 4),
            },
          }
        : {}),
    });
  }
  async restore(value: OutlinePosition | undefined, signal?: AbortSignal) {
    if (value?.generation !== this.manifest.root.digest || !Number.isFinite(value.position)) return;
    signal?.throwIfAborted();
    this.cancelFollowing();
    // At the start the new projection is already preparing the right window.
    // Keep its in-flight reads and let a hidden drawer prepare on first open.
    if (!value.position && !this.origin && !this.nav.scrollTop && !this.windowRequest) {
      this.request();
      return;
    }
    const revision = this.projection;
    await this.withWindow(false, signal, async (signal) => {
      if (revision !== this.projection) return;
      let reading: { rank: number; fraction: number } | undefined;
      if (value.anchor && Number.isFinite(value.anchor.fraction)) {
        for (let id: string | null = value.anchor.id; id;) {
          const row = await this.record(id, signal);
          if (!row) break;
          const rank = await this.rank(row.ordinal, signal);
          if (
            rank !== null &&
            (await this.geometry.prefix(rank + 1, signal)) > (await this.geometry.prefix(rank, signal))
          ) {
            reading = { rank, fraction: id === value.anchor.id ? value.anchor.fraction : 0 };
            break;
          }
          id = row.parent;
        }
      }
      if (revision !== this.projection) return;
      await this.load(value.position!, signal, false, this.geometry, reading);
    });
  }
  get count() {
    return this.geometry.root.extent > 0 ? this.geometry.root.count : 0;
  }
  get preparing() {
    return this.projecting && this.committedProjection !== this.projection;
  }
  map(): LogicalOutlineMap {
    if (this.mapFacade) return this.mapFacade;
    const baseline = () => {
      const value = this.selection,
        depth = availableDepth(this.manifest.depths?.all);
      return Boolean(
        value &&
        !this.projecting &&
        this.authorSectionState &&
        this.sourceCutoff === 1 &&
        !this.visibility?.filtered &&
        !value.query &&
        (value.depth === undefined || (depth && value.depth > depth.max)) &&
        value.folds.size === 0,
      );
    };
    const present = (
      record: LogicalOutlineRecord,
      top: number,
      height: number,
      markup?: string,
      fold?: LogicalSectionFold,
    ): OutlineMapRow => {
      const state = this.selection?.state;
      const omitted = record.depth <= this.sourceCutoff;
      let sources = !omitted && Array.isArray(record.sourceSummary) ? record.sourceSummary : undefined;
      let sourcesReady =
        omitted ||
        sources !== undefined ||
        record.sourceSummary === null ||
        record.end === record.ordinal + 1;
      const warm = async (signal: AbortSignal) => {
        if (markup === undefined) {
          const [text, states] = await Promise.all([
            this.text(record.html, signal),
            statesFor([record], signal, state),
          ]);
          signal.throwIfAborted();
          markup = text;
          fold = states?.get(record.id);
        }
        if (!sourcesReady) sources = await this.sourceSummary(record, signal);
        signal.throwIfAborted();
        sourcesReady = true;
      };
      const ready = () => markup !== undefined && sourcesReady;
      const render = () => {
        if (!ready()) return null;
        const item = this.renderItem(record, markup!, fold);
        omitOutlineSources(item, omitted);
        presentOutlineSourceSummary(item, sources);
        syncOutlineDetails(item);
        return item;
      };
      return {
        id: record.id,
        ordinal: record.ordinal,
        top: top + 2,
        height: Math.max(0, height - 4),
        warm,
        bootstrapReady: () => ready() && !/<img\b/iu.test(markup!),
        render,
        prepare: async (signal) => {
          await warm(signal);
          return render()!;
        },
      };
    };
    const row = async (ordinal: number, top: number, height: number, signal: AbortSignal) =>
      present({ ...(await this.rows.get(ordinal, signal)), ordinal }, top, height);
    const directoryRows = this.rows,
      directoryTexts = this.texts.bind(this),
      directoryState = async () => {
        const state = this.selection?.state;
        await this.ready;
        return state;
      },
      statesFor = (
        records: LogicalOutlineRecord[],
        signal: AbortSignal,
        state: LogicalSectionState | undefined,
      ) =>
        state?.read(
          records.map((record) => record.id),
          signal,
          new Map(
            records.flatMap((record) =>
              record.disclosure === undefined ? [] : [[record.id, record.disclosure] as const],
            ),
          ),
          { presentation: true },
        );
    return (this.mapFacade = {
      snapshot: () => ({
        generation: this.manifest.root.digest,
        geometry: this.geometry.root.digest,
        // A requested filter can still be preparing against the old geometry.
        // Publish the identity committed with the rows, not that pending intent.
        revision: this.committedProjection,
        total: this.geometry.root.extent,
        viewportTop: this.origin + this.nav.scrollTop,
        viewportHeight: this.nav.clientHeight,
        origin: this.origin,
        baseline: baseline(),
      }),
      geometry: () => this.geometry.revised(this.geometry.root),
      adopt: async (directory, signal) => {
        await this.ready;
        signal.throwIfAborted();
        if (!baseline() || this.projecting || directory.root.count !== this.manifest.geometry.count)
          throw new DOMException("目录呈现正在改变", "AbortError");
        const before = this.geometry,
          position = this.origin + this.nav.scrollTop,
          anchor = before.root.extent
            ? await before.locate(
                Math.min(before.root.extent - Number.EPSILON * before.root.extent, position),
                signal,
              )
            : null,
          next = this.placedCoordinates(directory),
          offset = anchor ? position - anchor.start : 0,
          top = anchor ? await next.prefix(anchor.ordinal, signal) : 0;
        signal.throwIfAborted();
        if (before !== this.geometry || !baseline()) throw new DOMException("目录位置已经改变", "AbortError");
        this.pending?.abort();
        const controller = new AbortController(),
          combined = AbortSignal.any([signal, controller.signal, this.lifetime.signal]);
        this.pending = controller;
        this.foldProjection = undefined;
        await this.load(top + offset, combined, false, next);
      },
      range: async function* (from, to, signal) {
        const state = await directoryState();
        signal.throwIfAborted();
        const geometry = this.geometry();
        const prepare = async function* (coordinates: RangeRow<Coordinate>[]) {
          // The geometry has already selected these authored ordinals. Traverse
          // each contiguous run once, within the same finite native-row batch.
          for (let start = 0; start < coordinates.length;) {
            let end = start + 1;
            while (
              end < coordinates.length &&
              coordinates[end].value.ordinal === coordinates[end - 1].value.ordinal + 1
            )
              end++;
            const selected = coordinates.slice(start, end),
              records = [];
            for await (const value of directoryRows.range(
              selected[0].value.ordinal,
              selected.at(-1)!.value.ordinal + 1,
              signal,
              { prefetch: true },
            ))
              records.push({ ...value.value, ordinal: value.ordinal });
            const [markup, states] = await Promise.all([
              directoryTexts(
                records.map((record) => record.html),
                signal,
              ),
              statesFor(records, signal, state),
            ]);
            for (let index = 0; index < selected.length; index++)
              yield present(
                records[index],
                selected[index].start,
                selected[index].extent,
                markup[index],
                states?.get(records[index].id),
              );
            start = end;
          }
        };
        let batch: RangeRow<Coordinate>[] = [];
        for await (const value of geometry.byExtent(from, to, signal)) {
          batch.push(value);
          if (batch.length === 64) {
            yield* prepare(batch);
            batch = [];
          }
        }
        yield* prepare(batch);
      },
      locate: async (id, signal) => {
        const record = await this.record(id, signal);
        if (!record || !baseline()) return null;
        for await (const value of this.geometry.range(record.ordinal, record.ordinal + 1, signal))
          return value.extent ? row(record.ordinal, value.start, value.extent, signal) : null;
        return null;
      },
      locateReady: (id) => {
        const current = this.current.find((row) => row.item.dataset.sectionId === id),
          record = current && this.metadata.get(current.item);
        if (!record || !baseline()) return;
        const value = this.geometry.prepared(record.ordinal);
        return value
          ? value.extent
            ? present(
                record,
                value.start,
                value.extent,
                current!.item.outerHTML,
                this.sectionFolds.get(current!.item),
              )
            : null
          : undefined;
      },
      measure: async (measurements, signal) => {
        const projection = this.projection;
        // The rows belong to the committed directory. A filter being prepared
        // must publish its geometry before these heights can revise that root.
        await this.ready;
        for (;;) {
          signal.throwIfAborted();
          if (projection !== this.projection) throw new DOMException("目录投影已经改变", "AbortError");
          const before = this.geometry,
            position = this.origin + this.nav.scrollTop,
            anchor = before.root.extent
              ? await before.locate(Math.min(position, before.root.extent - 1), signal)
              : null,
            edits = [];
          for (const { ordinal, height } of measurements) {
            const rank = await this.rank(ordinal, signal);
            if (rank === null || height <= 0) continue;
            const start = await before.prefix(rank, signal),
              end = await before.prefix(rank + 1, signal);
            if (end > start && Math.abs(end - start - height - 4) > 0.5)
              edits.push({ ordinal: rank, extent: height + 4 });
          }
          if (before !== this.geometry) continue;
          if (!edits.length) return;
          const root = await replaceLogicalRangeRows(
            before.root,
            edits,
            (ref: LogicalRangeRef) => before.page(ref, signal),
            (page: LogicalRangePage<Coordinate>) => writeLogicalStatePage(page, signal),
            signal,
          );
          if (before !== this.geometry) continue;
          let prepared: PreparedProjectionParticipant | undefined;
          try {
            const next = before.revised(root),
              top = anchor ? await next.prefix(anchor.ordinal, signal) : 0;
            prepared = await this.prepareWindow(
              top + (anchor ? position - anchor.start : 0),
              signal,
              false,
              next,
            );
            signal.throwIfAborted();
            if (projection !== this.projection) throw new DOMException("目录投影已经改变", "AbortError");
            if (!prepared) return;
            if (this.origin + this.nav.scrollTop !== position) continue;
            prepared.validate();
            prepared.commit();
            return;
          } catch (error) {
            if (!(error instanceof OutlineWindowChanged)) throw error;
          } finally {
            prepared?.release();
          }
        }
      },
      navigate: async (position, signal) => {
        await this.ready;
        signal.throwIfAborted();
        this.pending?.abort();
        const controller = new AbortController();
        this.pending = controller;
        await this.load(position, AbortSignal.any([signal, controller.signal, this.lifetime.signal]));
      },
    });
  }
}

const directories = new WeakMap<HTMLElement, { wire: string; value: LogicalOutlineDirectory }>();
export function logicalOutlineDirectoryFromPage(): LogicalOutlineDirectory | null {
  const marker = document.getElementById("airi-logical-outline");
  if (!marker) return null;
  const wire = marker.textContent ?? "",
    saved = directories.get(marker);
  if (saved?.wire === wire) return saved.value;
  const value = new LogicalOutlineDirectory(JSON.parse(wire));
  directories.set(marker, { wire, value });
  return value;
}
export function logicalOutlineFromPage(nav: HTMLElement, view: OutlineViewport): LogicalOutline | null {
  const directory = logicalOutlineDirectoryFromPage();
  return directory ? new LogicalOutline(directory.manifest, nav, view) : null;
}
