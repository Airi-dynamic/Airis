import type { MinimapLayoutRow, MinimapPaintCoverage } from "./minimap-overview";
import type { ReadingSurfaceSnapshot } from "./minimap-interaction";
import type { ReadingLiveFragment } from "../reading/windows/reading-render-fragment";
import type { VirtualFlowMetrics } from "../virtual/virtual-flow";
import type { MinimapNativeCamera } from "./tiles/minimap-logical-cold";
import type { MinimapTileDirectory, MinimapTile } from "./tiles/minimap-tile-directory";
import type { ownPointer } from "../overlay/pointer-ownership";
import type { subscribeReadingSurface } from "../reader/reader-surface";
import type { LogicalMapTransition, PreparedLogicalMapTransition } from "../logical/map/logical-reading-map";

export type Row = MinimapLayoutRow & {
  bootstrapReady?: () => boolean;
  subflows?: ReadingLiveFragment["subflows"];
  exact?: boolean;
  slot?: VirtualFlowMetrics | null;
  id: string;
  address?: string;
  root: HTMLElement;
  height: number;
  gap: number;
  top: number;
  index: number;
};
export type MinimapDecorationRow = { element: HTMLElement; top: number; height: number };
export type LiveProvider = {
  id: string;
  preparationProgress?: () => { completed: number; total: number } | null;
  /** null means this surface cannot currently present or navigate. A valid
   * snapshot with pending overview/rows keeps the same source's preparation
   * alive; lack of pixels alone must not turn it into an unavailable surface. */
  snapshot: (width: number, height: number) => ReadingSurfaceSnapshot | null;
  range: (from: number, to: number, required?: ReadonlySet<string>) => Row[];
  ready?: (from: number, to: number, required?: ReadonlySet<string>) => boolean;
  prefetchSource?: (row: Row, signal: AbortSignal) => Promise<void>;
  prepare: (row: Row, signal: AbortSignal) => Promise<ReadingLiveFragment>;
  prepareBatch?: (rows: readonly Row[], signal: AbortSignal) => Promise<ReadingLiveFragment[]>;
  layout?: (fragments: ReadingLiveFragment[]) => void;
  reuseLayout?: boolean;
  nativeCount?: () => number;
  refresh?: (id: string, fragment: ReadingLiveFragment) => void;
  bootstrap?: (row: Row, existing?: ReadingLiveFragment) => ReadingLiveFragment | null;
  preparedIdentity?: (row: Row) => string | undefined;
  rowRevision?: (id: string) => number | undefined;
  /** A known visibility decision, independent of whether a row is resident. */
  rowVisible?: (id: string) => boolean;
  invalidatePresentation?: (target: Element) => string | undefined;
  invalidateProjection?: (placementOnly?: boolean) => void;
  prepareTransition?: (
    next: LogicalMapTransition,
    camera: MinimapNativeCamera,
    signal: AbortSignal,
  ) => Promise<PreparedLogicalMapTransition | null>;
  presentationRow?: (target: Element) => Row | undefined;
  overview?: (from?: number, to?: number) => any;
  /** An accepted baseline is resolving its current geometric projection.
   * Missing projected pixels are not a request to rebuild native content. */
  pendingOverview?: () => boolean;
  paintMissing?: (
    canvas: HTMLCanvasElement,
    camera: MinimapNativeCamera,
    interactive?: boolean,
    background?: MinimapPaintCoverage | null,
    native?: { from: number; to: number; coverage: MinimapPaintCoverage["coverage"] },
  ) => MinimapPaintCoverage | null;
  decoration?: (
    from: number,
    to: number,
    rows: readonly MinimapDecorationRow[],
    pixels: MinimapPaintCoverage["coverage"],
  ) => ReadingLiveFragment | null;
  begin?: () => void;
  end?: (cancelled: boolean) => void;
  commit?: (rows: { row: Row; fragment: ReadingLiveFragment }[]) => boolean;
  position?: (id: string) => number | undefined;
  row?: (id: string) => Row | undefined;
  navigate: (
    center: number,
    final: boolean,
    surface: ReadingSurfaceSnapshot,
    touchDrag?: "track" | "map",
  ) => void;
  navigateEdge?: (end: boolean) => void;
};
/** The optional painter receives domain operations, never module registries.
 * Reader geometry, state, resource caches and pointer ownership stay in the host. */
export type MinimapRuntimeHost = {
  /** The real source owner may defer new native work until reading is ready. */
  readingPending?(): boolean;
  providers(options: {
    signal: AbortSignal;
    stage: HTMLElement;
    invalidate(): void;
    syncEnvironment(): void;
    documentAvailable: boolean;
  }): Map<string, LiveProvider>;
  surface: {
    current(): string;
    refresh(): void;
    subscribe: typeof subscribeReadingSurface;
    cancelNavigation(): void;
  };
  pointer: { own: typeof ownPointer };
  projection: {
    subscribe(
      provider: LiveProvider | undefined,
      discard: (placementOnly?: boolean) => void,
      ready: () => void,
      signal: AbortSignal,
      camera: () => MinimapNativeCamera | undefined,
    ): void;
  };
  mirror: {
    css(): string;
    environment(root: HTMLElement, body: HTMLElement): void;
    syncView(row: Row, fragment: ReadingLiveFragment): void;
    paintSubflows(fragment: ReadingLiveFragment, from: number, to: number): void;
  };
  tiles: {
    directory(
      signal: AbortSignal,
      ready: () => void,
    ): Pick<MinimapTileDirectory, "setView" | "paintIdentity" | "range" | "dispose">;
    read(tile: MinimapTile, signal: AbortSignal): Promise<Uint8Array>;
  };
};
export type MinimapRuntime = (
  element: HTMLElement,
  signal: AbortSignal,
  host: MinimapRuntimeHost,
  documentAvailable?: boolean,
) => void;

declare global {
  interface Window {
    __airiMinimapRuntime?: MinimapRuntime;
  }
}
