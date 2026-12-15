import {
  createMinimapBrowserBatch,
  createMinimapBrowserCohort,
} from "../execution/minimap-browser-batch.mjs";
import { minimapBlockFontProfile } from "../raster/minimap-font-profile.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";

const ROWS = 32,
  BYTES = 128 * 1024;
const compress = promisify(gzip);
/** Batching is host transport. Only misses enter a native producer; immutable
 * row identities contain the exact markup, CSS, profile and producer epoch. */
export async function* prepareNativeSidebarRows({
  session,
  page,
  kind,
  count,
  shape,
  profile,
  environment,
  proofDependency,
  layoutDependency,
  cacheInputs,
  signal,
}) {
  const proof = createMinimapBrowserBatch(
    (inputs) => page.evaluate((inputs) => window.minimapSidebarBuild.dependenciesMany(inputs), inputs),
    signal,
  );
  const layout = createMinimapBrowserBatch(
    (inputs) => page.evaluate((inputs) => window.minimapSidebarBuild.renderMany(inputs), inputs),
    signal,
  );
  const prepare = async (input, cohort) => {
    signal?.throwIfAborted();
    const cache = cacheInputs({ html: input.markup }, profile, environment),
      nativeInput = { markup: input.markup, sourceWidth: input.sourceWidth ?? shape.width };
    const proved = await session.node(
      "minimap-sidebar-font-dependencies",
      2,
      {
        kind,
        markup: input.markup,
        shape,
        profile: minimapBlockFontProfile(cache.profile, 0),
        environment: cache.environment,
      },
      [proofDependency],
      () => proof(nativeInput, cohort),
      { signal, waitForShared: cohort.waitForShared },
    );
    const cached = await session.node(
      "minimap-sidebar-layout",
      2,
      {
        kind,
        markup: input.markup,
        shape,
        profile: minimapBlockFontProfile(cache.profile, proved.value),
        environment: cache.environment,
      },
      [layoutDependency],
      async () => {
        const value = await layout(nativeInput, cohort);
        return {
          body: await session.store.put(wrapPayload(await compress(Buffer.from(JSON.stringify(value))))),
          height: value.height,
          paint: keyOf(value.markup, value.height, value.origin),
        };
      },
      {
        signal,
        waitForShared: cohort.waitForShared,
        restore: async (value) => await session.store.has(value.body),
      },
    );
    return { input, proof: proved, cached, cache };
  };
  for (let from = 0; from < count; from += ROWS) {
    signal?.throwIfAborted();
    const indices = Array.from({ length: Math.min(ROWS, count - from) }, (_, index) => from + index);
    const inputs = await page.evaluate(
      (kind, indices) => window.minimapSidebarBuild.describeMany(kind, indices),
      kind,
      indices,
    );
    if (inputs.length !== indices.length) throw Error("Native sidebar description batch length differs");
    for (let start = 0; start < inputs.length;) {
      let end = start,
        bytes = 0;
      do {
        bytes += Buffer.byteLength(inputs[end].markup);
        end++;
      } while (
        end < inputs.length &&
        end - start < ROWS &&
        bytes + Buffer.byteLength(inputs[end].markup) <= BYTES
      );
      // A single authored row remains indivisible, just as a singleton layout.
      const group = inputs.slice(start, end),
        cohort = createMinimapBrowserCohort(group.length);
      const settled = await Promise.allSettled(
          group.map(async (input) => {
            try {
              return await prepare(input, cohort);
            } finally {
              cohort.complete();
            }
          }),
        ),
        failure = settled.find((row) => row.status === "rejected");
      if (failure) throw failure.reason;
      yield settled.map((row) => row.value);
      start = end;
    }
  }
}
