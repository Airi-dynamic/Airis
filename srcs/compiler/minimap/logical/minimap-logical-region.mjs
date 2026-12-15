import { gzipSync } from "node:zlib";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";
import { minimapResourceCssFacts, validMinimapResourceCssFacts } from "../delivery/minimap-cache-inputs.mjs";

/** A completed native scene is a reusable source product, independent of its
 * current directory position. Preparation has already exercised the ordinary
 * reader; this cache does not claim to skip that layout or its font discovery.
 * Every actual ancestor gap/style/offset remains available for raster recovery.
 * A separate paint identity is allowed only by the attached native renderer's
 * complete crop proof; missing evidence retains the raw scene identity. */
export function createLogicalNativeRegionStore({
  session,
  surface,
  environment,
  producer,
  sourceRecipe,
  logicalProgram,
  stylesheetInputs,
  signal,
}) {
  // The frozen native environment is shared by the profile's regions. Hash
  // complete CSS/program dependencies once, not once for every text window.
  const dependency = keyOf(
      sourceRecipe,
      producer.stages.logical,
      producer.browser,
      producer.fontEnvironment,
      digest(logicalProgram),
      surface.nativeContexts,
      stylesheetInputs,
    ),
    projections = new Map();
  return async (value) => {
    const publicationFacts = minimapResourceCssFacts({ html: value.markup }),
      facts = JSON.stringify(publicationFacts),
      raw = JSON.stringify({
        version: 1,
        kind: "native-logical-region",
        height: value.height,
        origin: value.origin,
        markup: value.markup,
      });
    let projection = projections.get(facts);
    if (!projection) {
      projection = keyOf(
        surface.cacheInputs.fromFacts(publicationFacts, surface.profile, environment),
        surface.proofCacheInputs.fromFacts(publicationFacts, surface.profile, environment),
      );
      projections.set(facts, projection);
    }
    let reused = false;
    const result = await session.node(
      "minimap-native-logical-region",
      1,
      {
        scene: digest(raw),
        projection,
        paint: value.localPaintKey ?? null,
      },
      [dependency],
      async () => ({
        version: 1,
        native: await session.store.put(wrapPayload(gzipSync(Buffer.from(raw), { level: 6, mtime: 0 }))),
        height: value.height,
        origin: value.origin,
        paintBytes: Buffer.byteLength(value.markup),
        publicationFacts,
        ...(value.localPaintKey ? { paint: keyOf(dependency, projection, value.localPaintKey) } : {}),
      }),
      {
        signal,
        verify: (result) =>
          result?.version === 1 &&
          /^[a-f0-9]{64}$/u.test(result.native) &&
          Number.isFinite(result.height) &&
          result.height > 0 &&
          Number.isFinite(result.origin) &&
          Number.isSafeInteger(result.paintBytes) &&
          result.paintBytes > 0 &&
          (result.paint === undefined || /^[a-f0-9]{64}$/u.test(result.paint)) &&
          validMinimapResourceCssFacts(result.publicationFacts),
        restore: (result) => Boolean(producer.fontEnvironment) && session.store.has(result.native),
        onCache: (value) => {
          reused ||= value.status === "reused";
        },
      },
    );
    return { ...result.value, reused };
  };
}
