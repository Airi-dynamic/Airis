import { prepareNativeGeometryPolicy } from "./minimap-geometry-policy.mjs";
import {
  captureNativeMinimapLayoutInput,
  openNativeMinimapLayoutSurface,
  prepareNativeMinimapBlock,
} from "./minimap-native-layout-stage.mjs";
import { createMinimapDescriptionScope } from "../description/minimap-description-scope.mjs";
import { createMinimapBrowserBatch } from "../execution/minimap-browser-batch.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import {
  planNativeRootBlocks,
  restoreOrCompileNativeRootBlock,
  bindCompiledRoot,
} from "./minimap-native-root-blocks.mjs";
import { nativeSourceGeometry } from "./minimap-source-geometry.mjs";
import {
  nativeMinimapSourceProfileInput,
  validNativeMinimapSourceProfile,
  nativeMinimapSourceProfilePresent,
} from "./minimap-native-source-profile.mjs";
/** Active native fragment stage: immutable description hits do not hydrate HTML.
 * Host-supplied bounded transport executes only CAS-confirmed native misses. */
export const captureNativeMinimapSource = (html) => captureNativeMinimapLayoutInput(html);
export async function prepareNativeMinimapFragments({
  worker,
  pageName = "",
  source,
  css,
  job,
  producer,
  version,
  session,
  signal,
  abort,
  trackRequest,
  saveReference,
  descriptionCache,
  descriptionProduction,
  styleContexts,
  geometryPolicy = {},
  createFragmentDispatcher,
  onProgress = () => {},
  onComputed = () => {},
  onReused = () => {},
}) {
  const started = performance.now();
  let computed = 0,
    reused = 0;
  const { theme, viewportWidth, dpr } = job,
    paintAlgorithm = keyOf(css, producer.browser, version);
  const {
    page,
    profile,
    environment,
    mapWidth,
    mapHeight,
    count,
    nativeContexts,
    styleDependencies,
    boundaryDependencies,
    layoutStyles,
    proofDependency,
    dependency,
    cacheInputs,
    proofCacheInputs,
    projectPlacement,
    proofInputs,
  } = await openNativeMinimapLayoutSurface({
    input: source,
    pageName,
    css,
    job,
    worker,
    session,
    programs: producer.programs,
    proofAlgorithm: producer.proofAlgorithm,
    layoutAlgorithm: producer.layoutAlgorithm,
    version,
    signal,
    abort,
    trackRequest,
    styleContexts,
    onProgress,
  });
  const sourceSetupMs = performance.now() - started,
    fragmentsStarted = performance.now();
  let sourceProfileReused = false,
    fragmentsMs = 0,
    sourceGeometryMs = 0;
  const atlasInput = cacheInputs({ html: "" }, profile, environment),
    profilePaintAlgorithm = keyOf(paintAlgorithm, atlasInput.environment);
  const sceneResource = { html: source.source };
  const prepared = await session.node(
    "minimap-native-source-profile",
    2,
    {
      source: nativeMinimapSourceProfileInput(
        source.source,
        css + "\n" + nativeContexts.layout.css + "\n" + nativeContexts.proof.css,
        { profile, environment, sourceCss: nativeContexts.sourceCss },
      ),
      job,
      input: cacheInputs(sceneResource, profile, environment),
      proofInput: proofCacheInputs(sceneResource, profile, environment),
      mapWidth,
      mapHeight,
    },
    [producer.stages.fragment, producer.descriptionAlgorithm, proofDependency, dependency],
    async () => {
      const rows = [],
        occurrences = new Map(),
        descriptionKeys = new Set(),
        rootBlocks = [];
      const blockMetrics = {
        reused: 0,
        computed: 0,
        rootsRestored: 0,
        proofTreesRetained: 0,
        proofTreesReused: 0,
      };
      const dispatcher = createFragmentDispatcher(page, signal, {
        styles: styleDependencies,
        boundaries: boundaryDependencies,
        layoutStyles,
      });
      const describe = createMinimapBrowserBatch((indices) => dispatcher.describeIndices(indices), signal);
      const descriptionEpoch = keyOf(
        producer.descriptionAlgorithm,
        nativeContexts.layout.css,
        nativeContexts.proof.css,
        /attr\s*\(|\\[^"\r\n]*\(/iu.test(JSON.stringify(environment)) ? environment : null,
      );
      const descriptions = createMinimapDescriptionScope({
        cache: {
          ...descriptionCache,
          getMany(keys) {
            keys.forEach((key) => descriptionKeys.add(key));
            return descriptionCache.getMany(keys);
          },
        },
        epoch: descriptionEpoch,
        describe,
        production: descriptionProduction,
        headingEvidence: dispatcher.headingEvidence,
        projectPlacement,
        environment,
      });
      const batches = async function* () {
        for (let from = 0; from < count;) {
          signal?.throwIfAborted();
          const inputRows = await dispatcher.inputBatch(from);
          yield await descriptions.prepare(inputRows);
          from += inputRows.length;
        }
      };
      const context = { profile, environment, cacheInputs, proofCacheInputs },
        dependencies = [producer.stages.fragment, producer.descriptionAlgorithm, proofDependency, dependency];
      for await (const group of planNativeRootBlocks(batches())) {
        const result = await restoreOrCompileNativeRootBlock({
          group,
          session,
          context,
          dependencies,
          dispatcher,
          signal,
          compileRoot: (pending, state, cohort) =>
            prepareNativeMinimapBlock({
              session,
              pending,
              state,
              verifyDescription: true,
              profile,
              environment,
              cacheInputs,
              proofCacheInputs,
              proofInputs,
              proofDependency,
              dependency,
              measure: cohort.measure,
              waitForShared: cohort.waitForShared,
              signal,
            }),
        });
        computed += result.computed;
        reused += result.reused;
        onComputed(result.computed);
        onReused(result.reused);
        blockMetrics.proofTreesRetained += result.proofTreesRetained;
        blockMetrics.proofTreesReused += result.proofTreesReused;
        rootBlocks.push(result.digest);
        blockMetrics[result.blockReused ? "reused" : "computed"]++;
        if (result.blockReused) blockMetrics.rootsRestored += group.length;
        for (let index = 0; index < group.length; index++) {
          const { i, content, ...row } = bindCompiledRoot(
            result.entries[index],
            group[index],
            result.metadata[index],
            result.placements[index],
          );
          const occurrence = occurrences.get(content) ?? 0;
          occurrences.set(content, occurrence + 1);
          rows.push({ ...row, address: "block:" + content + ":" + occurrence });
        }
        onProgress({ theme, viewportWidth, dpr, completed: rows.length, total: count, computed, reused });
      }
      onProgress({ phase: "native-root-blocks", theme, viewportWidth, dpr, ...blockMetrics });
      fragmentsMs = performance.now() - fragmentsStarted;
      const geometryStarted = performance.now();
      geometryPolicy.promise ??= prepareNativeGeometryPolicy(source.source, session.store, css);
      // Geometry reactivates the complete article and can force whole-tree layout.
      // Reacquire setup capacity before that unknown expansion, on the same lane.
      await page.minimapBrowserPhase?.({ prepared: false });
      const { geometry, slots, observation } = await nativeSourceGeometry(
        page,
        rows,
        await geometryPolicy.promise,
      );
      onProgress({ phase: "native-source-geometry", theme, viewportWidth, dpr, ...observation });
      sourceGeometryMs = performance.now() - geometryStarted;
      return { version: 2, rows, geometry, slots, descriptionKeys: [...descriptionKeys], rootBlocks };
    },
    {
      signal,
      verify: (value) => validNativeMinimapSourceProfile(value, count),
      restore: (value) => nativeMinimapSourceProfilePresent(session.store, value, signal),
      onCache: (row) => {
        if (row.status === "reused") sourceProfileReused = true;
      },
    },
  );
  const { rows, geometry, slots } = prepared.value;
  if (sourceProfileReused) {
    descriptionCache.retain(prepared.value.descriptionKeys);
    fragmentsMs = performance.now() - fragmentsStarted;
    reused = rows.length;
    onReused(reused);
    onProgress({
      phase: "native-source-profile",
      theme,
      viewportWidth,
      dpr,
      completed: count,
      total: count,
      computed,
      reused,
    });
  }
  for (const row of rows) saveReference(row.digest);
  return {
    page,
    profile,
    environment,
    mapWidth,
    mapHeight,
    rows,
    geometry,
    slots,
    computed,
    reused,
    sourceProfileReused,
    cacheInputs,
    atlasInput,
    profilePaintAlgorithm,
    timings: {
      sourceSetupMs,
      fragmentsMs,
      sourceGeometryMs,
      sourceProfileReused: Number(sourceProfileReused),
    },
  };
}
