import type {
  LogicalGeometry,
  LogicalMapRow,
  LogicalRangePrecision,
  LogicalGeometryMeasurement,
} from "../logical-geometry";
import type { ReadingLiveFragment } from "../../reading/windows/reading-render-fragment";
import type {
  LogicalReadingAddress,
  LogicalDocumentInterval,
  LogicalDocumentPaths,
} from "../logical-document";
import type { LogicalRange } from "../logical-range";
import { yieldReaderTask } from "../../virtual/cooperative-yield";
import type { LogicalPaintInputs } from "./logical-paint-inputs";
import type { LogicalStateChange } from "../state/logical-state-changes";
import type { captureNativeFontSettlement } from "../../figures/measurement/native-font-environment";
import type { LogicalStateView } from "../state/logical-state-store";

/** Observe the completed native cascade while this tree is still attached.
 * The observer records dependencies; it must not mutate the prepared tree. */
export type InspectLogicalNativePaint = (
  root: HTMLElement,
  paint: LogicalPaintInputs,
  signal: AbortSignal,
) => void | Promise<void>;

export type LogicalMapTransition = {
  /** Optional pixel reuse may finish after the reader has committed. */
  readonly committed: boolean;
  /** Native measurement changes coordinates at the same content/state,
   * typography and appearance. Pixel dependencies still require validation. */
  readonly geometryOnly?: boolean;
  /** Captured before this state transaction first committed. A subsequent
   * measurement may continue its pending authorization at newer coordinates. */
  readonly previous?: { profile: string; geometry: string; total: number };
  geometry: LogicalGeometry;
  profile: string;
  layoutConfigKey: string;
  appearanceRevision: number;
  /** Inspect the prepared tree before commit, or the matching live reading
   * window afterwards. A superseded state has no inspection authority. */
  inspectNativePaint(inspect: (root: HTMLElement) => void): void;
  /** Exact changed keys from the state's immutable before/after roots. */
  stateChanges(signal: AbortSignal): AsyncGenerator<LogicalStateChange>;
  /** A late capture can predate more than the immediately preceding commit. */
  stateChangesSince(previous: LogicalStateView, signal: AbortSignal): AsyncGenerator<LogicalStateChange>;
  /** This transaction's persisted draft, rather than the still visible state. */
  baselineAppearance(signal: AbortSignal): Promise<LogicalRange<null>>;
};
export type PreparedLogicalMapTransition = {
  validate(): void;
  commit(): void;
  release(): void;
};
/** Only held native mirrors participate. Preparation reads the draft alongside
 * the reader; commit never waits for a missing body or an unfinished plan. */
export type LogicalMapNativeDraft = {
  stateView: LogicalStateView;
  layoutConfigKey: string;
  appearanceRevision: number;
};
export type LogicalMapNativeParticipant = {
  prepare(geometry: LogicalGeometry): void;
  commit(profile: string): void;
  release(): void;
};
export type PrepareLogicalMapNative = (
  draft: LogicalMapNativeDraft,
  signal: AbortSignal,
) => LogicalMapNativeParticipant;
export type PreparedLogicalNativeUpdate = {
  validate(): boolean;
  attach(stage: HTMLElement): void;
  measure(): boolean;
  restore(profile?: string): void;
};
export type PreparedLogicalNativeState = {
  place(geometry: LogicalGeometry, signal: AbortSignal): Promise<PreparedLogicalNativeUpdate | null>;
};
/** A native capture carries the geometry it actually measured. Later reader
 * placement may advance independently without changing these source pixels. */
export type PreparedLogicalMapFragment = ReadingLiveFragment & {
  top: number;
  geometry: LogicalRange<{ key: string }>;
  profile: string;
  layoutConfigKey: string;
  appearanceRevision: number;
  fontSettlement: ReturnType<typeof captureNativeFontSettlement> | undefined;
  stateView: LogicalStateView;
  /** Capture-local descriptors and placement already read for this window. */
  paths: LogicalDocumentPaths;
  /** Current native camera projection is owned by the actual figure renderer.
   * It may lead durable scalar writes; it is not an immutable pixel receipt. */
  syncView(changed?: HTMLElement): boolean;
  /** Reflow retained native DOM at the new placement. A changed local input
   * or missing body asks the ordinary range preparation to replace this unit. */
  prepareNative(
    draft: LogicalMapNativeDraft,
    signal: AbortSignal,
  ): Promise<PreparedLogicalNativeState | null>;
  reconcileNative(stage: HTMLElement, signal: AbortSignal): Promise<boolean>;
};

export type PrepareLogicalMapTransition = (
  next: LogicalMapTransition,
  signal: AbortSignal,
) => Promise<PreparedLogicalMapTransition | null>;

/** The reader owns native layout and logical coordinates. A map consumes
 * bounded windows of that layout; it never expands transport placeholders or
 * writes a second set of source heights. */
export interface LogicalReadingMap {
  /** A consumer may prepare current-camera pixel reuse independently of the
   * reader's disclosure commit. The subscription belongs to this reader's
   * lifetime; optional reuse cannot delay the native reading window. */
  onPrepareTransition(prepare: PrepareLogicalMapTransition, signal: AbortSignal): () => void;
  onPrepareNative(prepare: PrepareLogicalMapNative, signal: AbortSignal): () => void;
  snapshot(): {
    profile: string;
    /** The visible native window has committed the current metric presentation
     * and font revision. This is not a whole-document precision proof. */
    presentationReady: boolean;
    revision: number;
    geometry: string;
    state: string | null;
    stateRoot: string | null;
    /** Committed disclosure/body visibility identity, independent of geometry. */
    appearance: string | null;
    /** Includes outline-only filtering in the same reading transaction. */
    projection: string | null;
    total: number;
    viewportTop: number;
    viewportHeight: number;
    sourceWidth: number;
    layoutConfigKey: string;
    /** Unknown component/style layout changes; known configuration changes
     * are represented by layoutConfigKey rather than a request counter. */
    appearanceRevision: number;
    totalExact: boolean;
    /** Exportable proof; null while its immutable pages are not yet durable. */
    measurement: LogicalGeometryMeasurement | null;
  };
  prepareAddress(
    address: LogicalReadingAddress,
    signal: AbortSignal,
  ): Promise<
    ReadingLiveFragment & {
      top: number;
      range: LogicalDocumentInterval;
      precision: LogicalRangePrecision;
    }
  >;
  /** Authorize completed regional pixels against the current mounted reading state. */
  reconcileMapPixels(signal: AbortSignal): Promise<boolean>;
  geometry(): LogicalGeometry;
  /** Reader-issued paged root, retaining its committed appearance provenance. */
  captureGeometry(): LogicalRange<{ key: string }>;
  fontCompletionAccounted(event: FontFaceSetLoadEvent): boolean;
  /** Private whole-document capture discovers fonts in forward native windows
   * before certifying geometry. This sweep publishes no measurement root. */
  discoverFonts(signal: AbortSignal, progress?: (completed: number, total: number) => void): Promise<void>;
  /** Reuse also requires the reader-issued content profile to match. Equal
   * environment keys alone do not prove an edited layout is unchanged. */
  measure(
    signal: AbortSignal,
    progress?: (completed: number, total: number) => void,
    environment?: string,
    /** Observe only the requested logical camera. This does not certify the
     * rest of the document; its paged uncertainty proof remains unchanged. */
    range?: { from: number; to: number },
  ): Promise<void>;
  hasDefaultFolds(signal: AbortSignal): Promise<boolean>;
  /** A frozen appearance mask uses layout ordinals: one means the authored
   * native pixels are no longer valid for that owner, even at equal height. */
  baselineAppearance(signal: AbortSignal): Promise<{
    profile: string;
    appearanceRevision: number;
    changed: LogicalRange<null>;
  }>;
  adoptGeometry(
    directory: LogicalRange<{ key: string }>,
    expectedProfile: string,
    signal: AbortSignal,
    measurement?: LogicalGeometryMeasurement,
  ): Promise<void>;
  prepare(
    row: LogicalMapRow,
    signal: AbortSignal,
    through?: number,
    inspectNativePaint?: InspectLogicalNativePaint,
  ): Promise<PreparedLogicalMapFragment>;
  /** Prepare an authored interval with its native boundary support. Regional
   * products choose stable content boundaries independently of map groups. */
  prepareRange(
    range: LogicalDocumentInterval,
    signal: AbortSignal,
    inspectNativePaint?: InspectLogicalNativePaint,
  ): Promise<PreparedLogicalMapFragment & { range: LogicalDocumentInterval }>;
  cancelNavigation(): void;
  navigate(center: number, geometry?: LogicalGeometry, edge?: "start" | "end"): Promise<void>;
}

/** Native preparation yields input between bounded groups without requiring
 * one presentation frame for every offscreen group. */
export function yieldLogicalMapTask(signal: AbortSignal, presentation = false): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    let frame = 0;
    const close = () => cancelAnimationFrame(frame),
      abort = () => {
        close();
        reject(signal.reason);
      };
    const done = () => {
      close();
      signal.removeEventListener("abort", abort);
      resolve();
    };
    signal.addEventListener("abort", abort, { once: true });
    if (presentation) frame = requestAnimationFrame(done);
    else
      void yieldReaderTask().then(done, (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      });
  });
}

let current: LogicalReadingMap | undefined;
export const logicalReadingMap = () => current;
export function configureLogicalReadingMap(next: LogicalReadingMap, signal: AbortSignal) {
  current = next;
  signal.addEventListener(
    "abort",
    () => {
      if (current === next) current = undefined;
    },
    { once: true },
  );
}
