import { CompilerSession } from "../storage/store.mjs";
import { gunzipSync } from "node:zlib";
import { unwrapPayload } from "../../scripts/page/payload-script.mjs";
import { createReadingSeedRenderer, prepareReadingRenderSeed } from "./reading-render-seed.mjs";

/** Runs as an admitted Web-render leaf. Messages carry CAS references only;
 * browser state and decoded HTML never cross the document-worker boundary. */
export async function prepareReadingRenderBatch(task) {
  if (!Array.isArray(task.fragments) || task.fragments.length > 64)
    throw Error("Invalid reading render batch");
  const session = new CompilerSession(task.cacheRoot, {}),
    cssBytes = await session.store.get(task.cssDigest);
  if (!cssBytes) throw Error("Missing reading render stylesheet");
  const css = cssBytes.toString(),
    values = [];
  let renderer;
  try {
    for (const resourceDigest of task.fragments) {
      const bytes = await session.store.get(resourceDigest);
      if (!bytes) throw Error("Missing reading render source " + resourceDigest);
      const resource = JSON.parse(gunzipSync(unwrapPayload(bytes), { maxOutputLength: 8 * 2 ** 20 })),
        seeds = {};
      for (const theme of ["light", "dark"])
        seeds[theme] = await prepareReadingRenderSeed({
          session,
          resource,
          resourceDigest,
          css,
          profile: { width: task.width, fontScale: 1, theme },
          emit: async (_bytes, hash) => "reading-map/" + hash + ".bin",
          render: async (resource, profile) => {
            renderer ??= await createReadingSeedRenderer(css);
            return renderer.render(resource, profile);
          },
        });
      values.push({ resourceDigest, seeds });
    }
    return values;
  } finally {
    await renderer?.close();
  }
}
