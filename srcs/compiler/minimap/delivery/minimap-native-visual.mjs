import {
  captureNativeMinimapSource,
  prepareNativeMinimapFragments,
} from "../source/minimap-native-fragments.mjs";
import { gunzipSync } from "node:zlib";
import { captureNativeMinimapAtlas, completeNativeMinimapAtlas } from "../raster/minimap-native-atlas.mjs";
import { captureMinimapSidebars } from "./minimap-sidebar-delivery.mjs";
import { openMinimapDescriptionCache } from "../description/minimap-description-cache.mjs";
import { createMinimapDeliveryPixels } from "../raster/minimap-delivery-pixels.mjs";
import { renderMinimapNativeBootstrap, renderMinimapFitPictures } from "./minimap-native-bootstrap.mjs";
import { sourceGeometryRuntime } from "../source/minimap-source-bootstrap.mjs";
import { pageMinimapTiles } from "./minimap-tile-directory.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { rawReaderCssTag } from "../../renderer/assets/shared-resources.mjs";
import { createMinimapDescriptionProduction } from "../description/minimap-description-production.mjs";
import { retireNativeMinimapSource } from "../source/minimap-source-retirement.mjs";

/** Visual transforms consume browser/storage capabilities; lifetime and queues belong to the host. */
export async function computeNativeMinimapVisual({
  html,
  css,
  session,
  jobs,
  producer,
  signal,
  abort,
  runProfiles,
  dispatchNodeWork,
  createFragmentDispatcher,
  onProgress = () => {},
  inline = false,
  pageName = "",
}) {
  if (!html.includes("reading-map-manifest") || !html.includes('class="content'))
    return { html, resources: new Map(), computed: 0, reused: 0 };
  const started = performance.now(),
    resources = new Map(),
    profiles = [],
    profileTimings = [];
  let computed = 0,
    reused = 0;
  const source = captureNativeMinimapSource(html);
  const descriptionCache = await openMinimapDescriptionCache({
    store: session.store,
    pageName,
    recipe: producer.descriptionAlgorithm,
    signal,
  });
  const descriptionProduction = createMinimapDescriptionProduction({ store: session.store }),
    styleContexts = new Map(),
    geometryPolicy = {};
  // Asset placement and stylesheet placement are independent. Portable pages
  // already contain their used font subsets and raw reader styles; appending
  // the full stylesheet again made external images add several MB of duplicate
  // font CSS to the interactive mirror's startup path.
  const liveCss = html.includes('id="reading-live-css"') ? "" : rawReaderCssTag(css);
  // Chrome requests only faces used by the captured content. A shared sheet
  // may declare other Unicode subsets that this document never publishes.
  // The CAS request interceptor below still rejects every missing used face.
  const { overviewAlgorithm, pixelAlgorithm } = producer;
  const saveReference = (digest) => {
    resources.set("reading-map/" + digest + ".bin", digest);
    return digest;
  };
  try {
    await runProfiles(async (worker, jobIndex, trackRequest, version) => {
      const profileStarted = performance.now(),
        job = jobs[jobIndex];
      const { theme, viewportWidth, dpr, contentWidth } = job;
      const prepared = await prepareNativeMinimapFragments({
        worker,
        pageName,
        source,
        css,
        job,
        producer,
        descriptionCache,
        descriptionProduction,
        styleContexts,
        geometryPolicy,
        version,
        session,
        signal,
        abort,
        trackRequest,
        saveReference,
        createFragmentDispatcher,
        onComputed: (n) => (computed += n),
        onReused: (n) => (reused += n),
        onProgress: (progress) => onProgress({ ...progress, computed, reused }),
      }).catch((error) => {
        throw Error(
          `Native minimap preparation failed [page=${pageName}; profile=${jobIndex}]: ${error.message}`,
          { cause: error },
        );
      });
      const {
          page,
          environment,
          profile,
          mapWidth,
          mapHeight,
          rows,
          cacheInputs,
          atlasInput,
          profilePaintAlgorithm,
        } = prepared,
        pixelProcessor = createMinimapDeliveryPixels(page, { lossless: producer.programs.lossless });
      const sourceGeometryStarted = performance.now();
      const { geometry, slots } = prepared,
        sourceSlotById = new Map(slots);
      let previousEnd = 0,
        previousBoundary = 0;
      const placed = rows.map((row, i) => {
        const visible = geometry[i].height > 0,
          gap = visible ? geometry[i].top - previousEnd : 0;
        const gapFontDependencies = row.boundaryDependencies | previousBoundary;
        if (visible) {
          previousEnd = geometry[i].top + geometry[i].height;
          previousBoundary = row.boundaryDependencies;
        }
        return {
          ...row,
          top: geometry[i].top,
          visible,
          gap,
          gapFontDependencies,
          slot: sourceSlotById.get(row.id) ?? null,
        };
      });
      const total = Math.max(1, ...geometry.map((row) => row.top + row.height));
      // The immutable fragments and their committed positions own painting.
      // Geometry and every fragment are now closed. The small native cameras read
      // those immutable inputs; only the stylesheet/font/environment context and
      // the captured sidebar continuation still belong to this Document.
      await page.evaluate(() => {
        window.minimapBuild.dispose();
        window.minimapBuild.begin();
      });
      const sourceRetirementStarted = performance.now();
      await retireNativeMinimapSource({
        page,
        pageName,
        programs: producer.programs,
        css,
        session,
        beforeMain: true,
        onProgress: (progress) => onProgress({ theme, viewportWidth, dpr, ...progress }),
      });
      const sourceRetirementMs = performance.now() - sourceRetirementStarted;
      await page.minimapBrowserPhase?.({ prepared: true });
      const sourceGeometryMs =
          prepared.timings.sourceGeometryMs + performance.now() - sourceGeometryStarted - sourceRetirementMs,
        atlasStarted = performance.now();
      const mainCapture = await captureNativeMinimapAtlas({
        script: producer.programs.atlas,
        placed,
        total,
        profile: atlasInput.profile,
        mapWidth,
        mapHeight,
        page,
        session,
        pixelProcessor,
        pixelAlgorithm: keyOf(css, version, overviewAlgorithm),
        paintAlgorithm: profilePaintAlgorithm,
        nativePixelAlgorithm: keyOf(producer.nativePixelAlgorithm, profilePaintAlgorithm),
        saveReference,
        signal,
        onProgress: (progress) => onProgress({ theme, viewportWidth, dpr, ...progress }),
      });
      const atlasCaptureMs = performance.now() - atlasStarted;
      profiles[jobIndex] = {
        profile,
        mapWidth,
        mapHeight,
        total,
        rows: placed.map(({ pixels, paint, paintBytes, ...row }) => row),
        overviews: null,
        headings: rows.flatMap((row) => row.headings ?? []),
        components: [
          ...rows.filter((row) => row.components?.length).map((row) => [row.id, row.components]),
          ...rows.flatMap((row) => (row.shards ?? []).map(([id, , components]) => [id, components])),
        ],
        shards: [
          ...rows
            .filter((row) => row.id.startsWith("airi-shard-"))
            .map((row) => [row.id, row.box ?? row.height]),
          ...rows.flatMap((row) => (row.shards ?? []).map(([id, box]) => [id, box])),
        ],
      };
      profiles[jobIndex].initialSource = contentWidth === undefined;
      // Main PNG references are immutable and have no Page capability. Queue the
      // pyramid now, while the browser advances its independent sidebar capture.
      let mainNode, atlasNodeMs, sidebarCapture, sidebarCpuPhase;
      const completeMain = () =>
        (mainNode ??= dispatchNodeWork(
          { workingBytes: mainCapture.nodeWorkingBytes, cpuSlots: 1, jobIndex },
          async ({ enterCpuPhase }) => {
            const atlasNodeStarted = performance.now();
            try {
              signal.throwIfAborted();
              profiles[jobIndex].overviews = await completeNativeMinimapAtlas(mainCapture, { enterCpuPhase });
            } finally {
              atlasNodeMs = performance.now() - atlasNodeStarted;
            }
          },
        ));
      completeMain();
      const sidebarStarted = performance.now();
      try {
        sidebarCapture = await captureMinimapSidebars({
          captureAtlas: captureNativeMinimapAtlas,
          completeAtlas: (captured) =>
            completeNativeMinimapAtlas(captured, { enterCpuPhase: sidebarCpuPhase }),
          proofAlgorithm: producer.sidebarProofAlgorithm,
          layoutAlgorithm: producer.sidebarLayoutAlgorithm,
          productAlgorithm: producer.stages.sidebar,
          programs: producer.programs,
          page,
          pageName,
          profile,
          mapWidth,
          mapHeight,
          environment,
          css,
          cacheInputs,
          paintAlgorithm: profilePaintAlgorithm,
          nativePixelAlgorithm: producer.nativePixelAlgorithm,
          version,
          session,
          pixelProcessor,
          pixelAlgorithm,
          overviewAlgorithm,
          saveReference,
          signal,
          onProgress,
        });
        const sidebarCaptureMs = performance.now() - sidebarStarted;
        await page.close();
        const completionFacts = {
          timings: prepared.timings,
          rowCount: rows.length,
          computed: prepared.computed,
          reused: prepared.reused,
        };
        const complete = async ({ enterCpuPhase } = {}) => {
          sidebarCpuPhase = enterCpuPhase;
          try {
            signal.throwIfAborted();
            await completeMain();
            const sidebarNodeStarted = performance.now();
            profiles[jobIndex].sidebars = await sidebarCapture.complete();
            const sidebarNodeMs = performance.now() - sidebarNodeStarted;
            profileTimings[jobIndex] = {
              jobIndex,
              theme,
              viewportWidth,
              dpr,
              ...completionFacts.timings,
              sourceGeometryMs,
              sourceRetirementMs,
              atlasMs: atlasCaptureMs + atlasNodeMs,
              sidebarMs: sidebarCaptureMs + sidebarNodeMs,
              atlasCaptureMs,
              sidebarCaptureMs,
              atlasNodeMs,
              sidebarNodeMs,
              nodeMs: atlasNodeMs + sidebarNodeMs,
              profileMs: performance.now() - profileStarted,
              rows: completionFacts.rowCount,
              computed: completionFacts.computed,
              reused: completionFacts.reused,
            };
          } catch (error) {
            abort(error);
            await sidebarCapture.cancel(error);
            throw error;
          }
        };
        complete.nodeWorkingBytes = sidebarCapture.nodeWorkingBytes ?? 0;
        complete.independentMain = true;
        complete.waitForNodeOwner = sidebarCapture.waitForNodeOwner;
        // The shared sidebar does not own this profile's independent article
        // pyramid. A waiter can finish that work before its sidebar owner joins.
        complete.beforeOwner = completeMain;
        complete.beforeOwnerWorkingBytes = 0;
        complete.afterOwnerWorkingBytes = sidebarCapture.nodeWorkingBytes ?? 0;
        return complete;
      } catch (error) {
        abort(error);
        await sidebarCapture?.cancel(error);
        await mainNode.catch(() => {});
        throw error;
      }
    });
  } finally {
    descriptionProduction.clear();
    styleContexts.clear();
    onProgress({ phase: "native-description-production", ...descriptionProduction.metrics });
  }
  signal.throwIfAborted();
  await descriptionCache.flush();
  const productStarted = performance.now();
  if (inline) for (const p of profiles) for (const row of p.rows) row.inline = true;
  // Parse only the initial camera band with the HTML document. Its inert
  // native DOM can be presented synchronously on the first input; the rest of
  // the page continues to use bounded, compressed fragment resources.
  const bootstraps = new Map();
  for (const prepared of profiles) {
    const viewportHeight = prepared.profile.viewportHeight;
    // Exact pixels cover the whole initial camera. Inert DOM is only the
    // nearby detailed mirror, not every row visible at miniature scale.
    const band = 3 * viewportHeight;
    for (const row of prepared.rows) {
      if (!row.visible || row.top > band) continue;
      if (!bootstraps.has(row.digest))
        bootstraps.set(
          row.digest,
          JSON.parse(gunzipSync(unwrapPayload(await session.store.get(row.digest)))),
        );
    }
  }
  const bootstrap = renderMinimapNativeBootstrap(bootstraps);
  const fitPictures = await renderMinimapFitPictures(
    profiles,
    async (digest) => JSON.parse(gunzipSync(unwrapPayload(await session.store.get(digest)))).image,
  );
  let embedded = "";
  if (inline) {
    // Standalone files use exactly the same directory pages as HTTP delivery.
    // Embed the authenticated envelopes, not one expanded tile table per tier.
    await pageMinimapTiles(profiles, session.store, resources, signal);
    for (const [file, digest] of [...resources].sort(([a], [b]) => a.localeCompare(b))) {
      const bytes = await session.store.get(digest);
      if (!bytes) throw Error("Missing native inline resource " + file);
      embedded +=
        '<script type="application/octet-stream" id="reading-live-' +
        digest +
        '">' +
        bytes.toString("base64") +
        "</script>";
    }
  }
  const marker =
    '<script type="application/json" id="reading-live-layout">' +
    JSON.stringify({ version: 1, profiles }).replaceAll("<", "\\u003c") +
    "</script>";
  const geometry =
    '<script type="application/json" id="reading-layout-seed">' +
    JSON.stringify(
      profiles.map((p) => ({
        key: keyOf(p.profile),
        profile: p.profile,
        shards: p.shards,
        headings: p.headings,
        components: p.components,
        residents: [],
      })),
    ).replaceAll("<", "\\u003c") +
    "</script>";
  const product = {
    prepend: fitPictures,
    append: liveCss + marker + geometry + bootstrap + embedded + sourceGeometryRuntime(profiles),
  };
  return {
    product,
    resources,
    computed,
    reused,
    timings: {
      computeMs: performance.now() - started,
      productMs: performance.now() - productStarted,
      profiles: profileTimings,
    },
    rows: profiles.reduce((sum, p) => sum + p.rows.length, 0),
    profileCount: profiles.length,
  };
}
