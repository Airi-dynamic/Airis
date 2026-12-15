import { gunzipSync } from "node:zlib";
import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { logicalRangeRows, readInlineLogicalRange } from "../../../src/shared/logical/logical-range.mjs";
import { NativeMinimapRangePublisher } from "../delivery/minimap-native-range.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { validMinimapResourceCssFacts, minimapPublicationLookup } from "../delivery/minimap-cache-inputs.mjs";
import { minimapResourcesPresent } from "../delivery/minimap-resource-membership.mjs";
import {
  MINIMAP_PUBLICATION_ATTRIBUTES,
  minimapPublicationIdentity,
} from "../../../src/shared/minimap/minimap-publication-inputs.mjs";
import { createLogicalNativeRegionStore } from "./minimap-logical-region.mjs";

/** Semantic capture transform, independent of browser admission and producer
 * discovery. The exact executable, native environment and immutable input
 * roots supply its authority; this function only publishes real reader regions. */
export async function captureLogicalNativeProfile({
  surface,
  store,
  session,
  environment,
  resources,
  signal,
  logicalProgram,
  sourceRecipe,
  producer,
  stylesheetInputs,
  jobIndex,
  onProgress,
}) {
  const { page } = surface,
    temporary = new NativeMinimapRangePublisher(store, () => {}, signal),
    publish = new NativeMinimapRangePublisher(store, (file, hash) => resources.set(file, hash), signal),
    storeRegion = createLogicalNativeRegionStore({
      session,
      surface,
      environment,
      producer,
      sourceRecipe,
      logicalProgram,
      stylesheetInputs,
      signal,
    });
  onProgress?.({ phase: "native-logical-window-ready", jobIndex, groups: surface.count });
  const snapshot = () => page.evaluate(() => window.minimapLogicalBuild.snapshot()),
    read = async (ref) =>
      ref.inline
        ? readInlineLogicalRange(ref, digest)
        : JSON.parse(gunzipSync(unwrapPayload(await store.get(ref.digest)))),
    capture = async (region, expectedGeometry, attributes) => {
      signal.throwIfAborted();
      const value = await page.evaluate((region) => window.minimapLogicalBuild.region(region), region);
      if (!value.height)
        return value.geometryVersion === expectedGeometry
          ? { key: region.key, layoutRows: region.count, height: 0 }
          : null;
      const product = await storeRegion(value);
      for (const name of product.publicationFacts.attributes) attributes.add(name);
      captured++;
      reused += Number(product.reused);
      // This actual scene is complete even when its new measurements require
      // another placement pass. Retain it before discarding that old directory.
      if (value.geometryVersion !== expectedGeometry) return null;
      return {
        key: region.key,
        layoutRows: region.count,
        height: product.height,
        paintBytes: product.paintBytes,
        digest: product.native,
        file: "reading-map/" + product.native + ".bin",
        ...(product.paint ? { paint: product.paint } : {}),
      };
    };
  let captured = 0,
    reused = 0;
  signal.throwIfAborted();
  for (;;) {
    const initial = await snapshot();
    onProgress?.({
      phase: "native-logical-stabilize",
      jobIndex,
      geometry: initial.geometry.digest,
    });
    const writer = new LogicalRangeWriter(temporary.emit, { inlineBytes: 4096 }),
      attributes = new Set();
    let changed = false;
    // Each ordinary native region settles its fonts, measures and captures
    // while attached once. A later region can still change an ancestor's
    // background/support geometry or discover another font subset. Retain
    // the completed scenes, but publish only a complete stable pass; equal
    // local heights alone never certify those other drawing dependencies.
    await page.evaluate(() => window.minimapLogicalBuild.beginRegions());
    for (;;) {
      const batch = await page.evaluate(() => window.minimapLogicalBuild.regions());
      for (const region of batch.rows) {
        const row = await capture(region, initial.geometry.digest, attributes);
        if (!row) changed = true;
        else {
          writer.append(row, row.height);
          await temporary.flush();
        }
        // Visit all regions before retrying so an observed correction does not
        // repeatedly restart the prefix. Completed scene products already have
        // their own output-preparation owner; only this placement pass retries.
        onProgress?.({
          phase: row ? "native-logical-capture" : "native-logical-stabilize",
          jobIndex,
          completed: region.ordinal + region.count,
          total: initial.rows,
          unit: "layout-rows",
          capturedRegions: captured,
          reusedRegions: reused,
        });
      }
      if (batch.done) break;
    }
    if (changed) continue;
    const groups = writer.finish();
    await temporary.flush(true);
    const final = await snapshot();
    if (final.geometry.digest === initial.geometry.digest && final.fontsStable) {
      const geometry = await publish.copy(final.geometry, (ref) =>
          page.evaluate((ref) => window.minimapLogicalBuild.page(ref), ref),
        ),
        rowDirectory = await publish.copy(groups);
      for await (const { value: row } of logicalRangeRows(groups, read, { signal }))
        if (row.digest) resources.set(row.file, row.digest);
      return {
        profile: surface.profile,
        mapWidth: surface.mapWidth,
        mapHeight: surface.mapHeight,
        logicalDocument: final.document,
        logicalLayout: final.layout,
        regionEncoding: final.regionEncoding,
        geometry,
        rowDirectory,
        total: geometry.extent,
        captureProgram: digest(logicalProgram),
        publicationFacts: { version: 1, attributes: [...attributes].sort() },
        paintAlgorithm: keyOf(
          producer.stages.nativeRaster,
          sourceRecipe,
          producer.browser,
          digest(logicalProgram),
          surface.nativeContexts,
          stylesheetInputs,
        ),
      };
    }
  }
}

/** Private production always starts without inherited folds/history. Its
 * executable reads publication bindings only for checkpoint identity; native
 * appearance additionally requires the complete captured CSS evidence below.
 * A new page runtime can therefore reuse measured inputs without treating its
 * old public profile as a match or skipping a real CSS dependency. */
export async function prepareLogicalNativeProfile(options) {
  const {
      surface,
      session,
      resources,
      signal,
      producer,
      sourceRecipe,
      logicalProgram,
      stylesheetInputs,
      jobIndex,
      onProgress,
    } = options,
    initial = await surface.page.evaluate(() => window.minimapLogicalBuild.snapshot()),
    environment = [
      surface.environment[0],
      surface.environment[1].map((rows, index) => {
        const values = new Map(rows);
        for (const name of MINIMAP_PUBLICATION_ATTRIBUTES) {
          const value = initial.bindings[index][name];
          if (value === null) values.delete(name);
          else values.set(name, value);
        }
        return [...values];
      }),
    ],
    lookup = minimapPublicationLookup(surface.profile, environment),
    project = (facts) => ({
      layout: surface.cacheInputs.fromFacts(facts, surface.profile, environment),
      proof: surface.proofCacheInputs.fromFacts(facts, surface.profile, environment),
    });
  let reused = false;
  const result = await session.node(
    "minimap-native-logical-input",
    1,
    {
      document: initial.document,
      layout: initial.layout,
      seed: initial.seed,
      groupRows: initial.groupRows,
      regionEncoding: initial.regionEncoding,
      lookup,
      contexts: surface.nativeContexts,
      stylesheetInputs,
      mapWidth: surface.mapWidth,
      mapHeight: surface.mapHeight,
    },
    [
      sourceRecipe,
      producer.stages.logical,
      producer.browser,
      producer.fontEnvironment,
      digest(logicalProgram),
    ],
    async () => {
      const outputs = new Map(),
        prepared = await captureLogicalNativeProfile({
          ...options,
          environment,
          resources: outputs,
          store: session.store,
        });
      return {
        version: 2,
        // Node results use canonical key ordering. Inline authenticated pages
        // retain their original JSON bytes in CAS, like existing raw products.
        prepared: await session.store.put(JSON.stringify(prepared)),
        publicationFacts: prepared.publicationFacts,
        projection: project(prepared.publicationFacts),
        resources: [...outputs.values()],
      };
    },
    {
      signal,
      verify: (value) =>
        value?.version === 2 &&
        typeof value.prepared === "string" &&
        /^[a-f0-9]{64}$/u.test(value.prepared) &&
        validMinimapResourceCssFacts(value.publicationFacts) &&
        Array.isArray(value.resources) &&
        value.resources.every((hash) => typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash)),
      restore: async (value) =>
        Boolean(producer.fontEnvironment) &&
        keyOf(project(value.publicationFacts)) === keyOf(value.projection) &&
        (await session.store.has(value.prepared)) &&
        (await minimapResourcesPresent(session.store, value.resources, signal)),
      onCache: (value) => {
        if (value.status === "reused") reused = true;
      },
    },
  );
  signal.throwIfAborted();
  for (const hash of result.value.resources) resources.set("reading-map/" + hash + ".bin", hash);
  const { publicationFacts, ...prepared } = JSON.parse(await session.store.get(result.value.prepared)),
    attributes = [
      ...new Set([
        ...surface.cacheInputs.publicationAttributes(publicationFacts, surface.profile, environment),
        ...surface.proofCacheInputs.publicationAttributes(publicationFacts, surface.profile, environment),
      ]),
    ].sort();
  onProgress?.({
    phase: "native-logical-input",
    jobIndex,
    reused,
    groups: prepared.rowDirectory.count,
    references: result.value.resources.length,
  });
  // Only proven-unread publication bindings changed; the public selector must
  // still see the actual current environment, not the cached page's header.
  return {
    rasterProfile: project(publicationFacts).layout.profile,
    prepared: {
      ...prepared,
      paintAlgorithm: keyOf(prepared.paintAlgorithm, project(publicationFacts)),
      profile: {
        ...surface.profile,
        ...(attributes.length
          ? {
              publicationAttributes: attributes,
              publicationBindings: minimapPublicationIdentity(attributes, initial.bindings),
            }
          : {}),
      },
    },
  };
}
