import { initLogicalReader } from "../../logical/logical-reader";
import { logicalReadingMap } from "../../logical/map/logical-reading-map";
import { LOGICAL_MAP_ROWS } from "../../logical/logical-geometry";
import { readLogicalStatePage } from "../../logical/state/logical-state-store";
import type { LogicalRangeRef } from "../../logical/logical-range";
import { minimapPublicationBindings } from "./minimap-environment";
import { logicalDocumentFromPage } from "../../logical/logical-document";
import { registerDslInspectionDecoration } from "../../dsl/inspection/dsl-inspection-decoration";
import { dslInspectionBaseline } from "../../dsl/inspection/dsl-inspection-baseline";
import { registerReadingProjectionResolver } from "../../reading/windows/reading-projection";
import { logicalMapRegions, type LogicalMapRegion } from "../../logical/map/logical-map-regions";
import { namespaceMirror } from "./minimap-dom-ids";
import { captureLocalNativePaintIdentity } from "./minimap-paint-dependencies";
import { captureNativeFontSettlement } from "../../figures/measurement/native-font-environment";
import { projectCodeViews } from "../../code/code-view-state";
import { initReaderGeometry } from "../../reading/layout/reader-geometry";

/** Private build capability. It exercises the ordinary reader's preparation
 * and geometry; capturing a giant document does not require its complete DOM
 * or a second paragraph layout implementation in the map producer. */
export async function createLogicalMinimapCapture() {
  const content = document.getElementById("content-wrap");
  if (!content) throw Error("Native logical capture has no reading surface");
  // This private entry runs without app.ts. Native figure runtimes still
  // consume the same uncovered viewport through the reader geometry owner.
  initReaderGeometry(content);
  // Capture asks for its own exact groups next. Reserving five public-reader
  // screens before consulting an authenticated input cache is wasted work.
  const lifetime = new AbortController(),
    signal = lifetime.signal;
  let runtime: Awaited<ReturnType<typeof initLogicalReader>>;
  try {
    if (document.getElementById("airi-dsl-inspection")) {
      const source = logicalDocumentFromPage();
      if (!source) throw Error("DSL inspection capture has no logical document");
      registerDslInspectionDecoration(source, signal);
      const baseline = dslInspectionBaseline(source);
      if (baseline)
        registerReadingProjectionResolver(async ({ source: candidate, initial }) => {
          if (initial && candidate.manifest.root === source.manifest.root) return { reference: baseline };
        }, signal);
    }
    runtime = await initLogicalReader(content, "", undefined, undefined, {
      overscan: { before: 0, after: 1.5 },
    });
  } catch (error) {
    lifetime.abort();
    throw error;
  }
  const reader = logicalReadingMap();
  if (!reader) {
    lifetime.abort();
    runtime.dispose();
    throw Error("Native logical reader did not connect its map");
  }
  const groupRows = LOGICAL_MAP_ROWS * 4;
  let fonts: ReturnType<typeof captureNativeFontSettlement> | undefined;
  const snapshot = () => {
    const geometry = reader.geometry(),
      source = geometry.source;
    return {
      document: source.manifest.root,
      layout: source.layout!.root.digest,
      seed: source.manifest.geometry!.digest,
      bindings: minimapPublicationBindings(),
      groups: Math.ceil(source.layout!.root.count / groupRows),
      groupRows,
      rows: source.layout!.root.count,
      regionEncoding: "native-ranges/1",
      geometry: geometry.snapshot(),
      // Each region settles its actual native glyphs before measurement and
      // serialization. A later region can discover another fallback/subset;
      // only a pass across an unchanged complete font environment may publish.
      fontsStable: fonts?.unchanged() === true,
    };
  };
  let regions: AsyncGenerator<LogicalMapRegion> | undefined;
  const closeRegions = async () => {
    const iterator = regions;
    regions = undefined;
    await iterator?.return(undefined);
  };
  const prepareRegion = async (region: LogicalMapRegion) => {
    for (;;) {
      signal.throwIfAborted();
      const geometry = reader.geometry(),
        source = geometry.source;
      let first: number | undefined,
        last = 0;
      for await (const row of geometry
        .directory()
        .range(region.ordinal, region.ordinal + region.count, signal)) {
        if (!row.extent) continue;
        first ??= row.ordinal;
        last = row.ordinal;
      }
      if (first === undefined)
        return { height: 0, origin: 0, markup: "", geometryVersion: geometry.snapshot().digest };
      const start = await source.layout!.get(first, signal),
        end = last === first ? start : await source.layout!.get(last, signal);
      try {
        const localPaint: { key?: ((height: number) => string | null) | null } = {};
        const fragment = await reader.prepareRange(
          { from: start.from, to: end.to },
          signal,
          (root, paint) => {
            localPaint.key = captureLocalNativePaintIdentity(root, paint);
          },
        );
        try {
          // Use the same canonical isolated-image namespace as the live map.
          // Authored origin IDs, ancestor gaps, CSS and coordinates stay intact.
          const clone = fragment.element.cloneNode(true) as HTMLElement;
          projectCodeViews(clone);
          namespaceMirror(clone, true);
          return {
            height: fragment.height,
            origin: fragment.origin,
            geometryVersion: reader.snapshot().geometry,
            markup: clone.outerHTML,
            localPaintKey: localPaint.key?.(fragment.height) ?? null,
          };
        } finally {
          fragment.dispose();
        }
      } catch (error) {
        if (signal.aborted || !(error instanceof DOMException) || error.name !== "AbortError") throw error;
        // The reader owns measurement and may still be finishing its native
        // first window or font update. Retry the current region after paint;
        // never replace that preparation with a separate capture layout.
        await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      }
    }
  };
  return {
    snapshot,
    async beginRegions() {
      await closeRegions();
      fonts = captureNativeFontSettlement();
      regions = logicalMapRegions(reader.geometry().source, signal);
    },
    async regions() {
      const batch: LogicalMapRegion[] = [];
      if (!regions) throw Error("Native region cursor is not open");
      for (let count = 0; count < 8; count++) {
        const next = await regions.next();
        if (next.done) return { rows: batch, done: true };
        batch.push(next.value);
      }
      return { rows: batch, done: false };
    },
    async page(ref: LogicalRangeRef) {
      const geometry = reader.geometry(),
        range = geometry.source.geometry(readLogicalStatePage)!.revised(geometry.snapshot());
      return range.page(ref, signal);
    },
    region: prepareRegion,
    async finish() {
      // Immutable inputs are closed. Release the ordinary reader's observers
      // before raster/sidebars, retaining the measured author environment in
      // this private production surface until its browser owner closes it.
      const anchor = document.documentElement.style.overflowAnchor;
      await closeRegions();
      lifetime.abort();
      runtime.dispose();
      document.documentElement.style.overflowAnchor = anchor;
    },
    async dispose() {
      lifetime.abort();
      runtime.dispose();
      await closeRegions();
    },
  };
}
