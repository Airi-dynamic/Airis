import { placeLogicalReaderWindow } from "../../../render/reader/logical-reader-entry.mjs";
import { executeNativeMinimap } from "../execution/minimap-native-host.mjs";
import {
  openNativeMinimapLayoutSurface,
  captureNativeMinimapLayoutInput,
} from "../source/minimap-native-layout-stage.mjs";
import { minimapBuildProfiles } from "../execution/minimap-build-profiles.mjs";
import { nativeMinimapProducer, prepareNativeMinimapProducer } from "../browser/minimap-native-producer.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { prepareLogicalNativeProfile } from "./minimap-logical-capture-core.mjs";
import { nativeMinimapStylesheetInputs } from "../delivery/minimap-native-request.mjs";
import { LogicalMinimapSource } from "./minimap-logical-source.mjs";
import { captureNativeMinimapAtlas, completeNativeMinimapAtlas } from "../raster/minimap-native-atlas.mjs";
import { pageMinimapTiles } from "../delivery/minimap-tile-directory.mjs";
import { logicalMinimapSourceRecipe } from "./minimap-logical-source-recipe.mjs";
import { captureMinimapSidebars } from "../delivery/minimap-sidebar-delivery.mjs";
import { createMinimapDeliveryPixels } from "../raster/minimap-delivery-pixels.mjs";

/** Prepare native map inputs through the public logical reader. This stage
 * produces paged captured groups and measured geometry, never schematic pixels.
 * The atlas stage consumes these immutable inputs separately. */
export async function captureLogicalMinimapInput(options) {
  const html = placeLogicalReaderWindow(options.html);
  if (!/<article\b[^>]*\bdata-logical-window[\s>]/u.test(html))
    throw Error("Document does not expose a native logical reading adapter");
  const producer = nativeMinimapProducer(
      options.producer ?? (await prepareNativeMinimapProducer({ session: options.session })),
    ),
    logicalProgram = producer.programs.logical,
    sourceRecipe = await logicalMinimapSourceRecipe(),
    jobs = minimapBuildProfiles(options),
    resources = new Map(),
    profiles = [],
    styleContexts = new Map();
  await producer.assertCurrent();
  await executeNativeMinimap(
    { ...options, html, producer, jobs },
    async ({ runProfiles, signal, abort, dispatchNodeWork }) => {
      await runProfiles(async (worker, jobIndex, trackRequest, version) => {
        const surface = await openNativeMinimapLayoutSurface({
          input: captureNativeMinimapLayoutInput(html),
          css: options.css,
          job: jobs[jobIndex],
          worker,
          session: options.session,
          programs: producer.programs,
          proofAlgorithm: producer.proofAlgorithm,
          layoutAlgorithm: producer.layoutAlgorithm,
          version,
          signal,
          abort,
          trackRequest,
          styleContexts,
          logicalProgram,
          onProgress: options.onProgress,
          pageName: options.pageName,
        });
        const { page } = surface,
          store = options.session.store;
        try {
          const { prepared, rasterProfile } = await prepareLogicalNativeProfile({
            surface,
            session: options.session,
            store,
            resources,
            signal,
            logicalProgram,
            sourceRecipe,
            producer,
            stylesheetInputs: nativeMinimapStylesheetInputs(html),
            jobIndex,
            onProgress: options.onProgress,
          });
          await page.evaluate(() => window.minimapLogicalBuild.finish());
          // All logical groups are immutable and their live reader is released.
          // Only now can raster cameras exchange setup capacity for actual work.
          await page.minimapBrowserPhase?.({ prepared: true });
          if (options.renderPixels) {
            const captured = await captureNativeMinimapAtlas({
              script: producer.programs.atlas,
              source: new LogicalMinimapSource(prepared, store, signal),
              total: prepared.total,
              profile: rasterProfile,
              mapWidth: prepared.mapWidth,
              mapHeight: prepared.mapHeight,
              page,
              session: options.session,
              nativePixelAlgorithm: keyOf(producer.nativePixelAlgorithm, prepared.paintAlgorithm),
              pixelAlgorithm: keyOf(options.css, version, producer.overviewAlgorithm),
              saveReference: (hash) => resources.set("reading-map/" + hash + ".bin", hash),
              signal,
              onProgress: options.onProgress,
            });
            if (options.sidebars) {
              let main, sidebar, sidebarCpuPhase;
              const completeMain = () =>
                (main ??= dispatchNodeWork(
                  { workingBytes: captured.nodeWorkingBytes, cpuSlots: 1, jobIndex },
                  async (reservation) => {
                    prepared.overviews = await completeNativeMinimapAtlas(captured, reservation);
                  },
                ));
              completeMain();
              try {
                sidebar = await captureMinimapSidebars({
                  captureAtlas: captureNativeMinimapAtlas,
                  completeAtlas: (value) =>
                    completeNativeMinimapAtlas(value, { enterCpuPhase: sidebarCpuPhase }),
                  programs: producer.programs,
                  proofAlgorithm: producer.sidebarProofAlgorithm,
                  layoutAlgorithm: producer.sidebarLayoutAlgorithm,
                  productAlgorithm: producer.stages.sidebar,
                  page,
                  pageName: options.pageName ?? "",
                  profile: prepared.profile,
                  mapWidth: prepared.mapWidth,
                  mapHeight: prepared.mapHeight,
                  environment: surface.environment,
                  css: options.css,
                  version,
                  session: options.session,
                  pixelProcessor: createMinimapDeliveryPixels(page, { lossless: producer.programs.lossless }),
                  pixelAlgorithm: producer.pixelAlgorithm,
                  overviewAlgorithm: producer.overviewAlgorithm,
                  paintAlgorithm: prepared.paintAlgorithm,
                  nativePixelAlgorithm: producer.nativePixelAlgorithm,
                  cacheInputs: surface.cacheInputs,
                  saveReference: (hash) => resources.set("reading-map/" + hash + ".bin", hash),
                  signal,
                  onProgress: options.onProgress,
                });
                const complete = async ({ enterCpuPhase } = {}) => {
                  sidebarCpuPhase = enterCpuPhase;
                  try {
                    await completeMain();
                    prepared.sidebars = await sidebar.complete();
                    await pageMinimapTiles([prepared], store, resources, signal, {
                      page: options.pageName,
                      profile: jobIndex,
                    });
                    profiles[jobIndex] = prepared;
                  } catch (error) {
                    abort(error);
                    await sidebar.cancel(error);
                    throw error;
                  }
                };
                complete.nodeWorkingBytes = sidebar.nodeWorkingBytes ?? 0;
                complete.independentMain = true;
                complete.waitForNodeOwner = sidebar.waitForNodeOwner;
                complete.beforeOwner = completeMain;
                complete.beforeOwnerWorkingBytes = 0;
                complete.afterOwnerWorkingBytes = sidebar.nodeWorkingBytes ?? 0;
                return complete;
              } catch (error) {
                abort(error);
                await sidebar?.cancel(error);
                throw error;
              }
            }
            const complete = async (reservation) => {
              prepared.overviews = await completeNativeMinimapAtlas(captured, reservation);
              await pageMinimapTiles([prepared], store, resources, signal, {
                page: options.pageName,
                profile: jobIndex,
              });
              profiles[jobIndex] = prepared;
            };
            complete.nodeWorkingBytes = captured.nodeWorkingBytes;
            return complete;
          }
          profiles[jobIndex] = prepared;
          return;
        } finally {
          await page.evaluate(() => window.minimapLogicalBuild.dispose()).catch(() => {});
          await page.close();
        }
      });
    },
  );
  await producer.assertCurrent();
  return { profiles, resources };
}

/** Real pixels retain the existing native capture, Float64 area tree and
 * single final quantization; only their source metadata/model access differs. */
export function prepareLogicalMinimapPixels(options) {
  return captureLogicalMinimapInput({ ...options, renderPixels: true });
}
