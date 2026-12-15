import { gunzipSync } from "node:zlib";
import sharp from "sharp";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { rawReaderCssTag } from "../../renderer/assets/shared-resources.mjs";
import { renderMinimapFitPictures } from "../delivery/minimap-native-bootstrap.mjs";
import { NativeMinimapRangePublisher } from "../delivery/minimap-native-range.mjs";
import { logicalRangeByExtent } from "../../../src/shared/logical/logical-range.mjs";

/** The existing native product envelope owns paged reader geometry and real
 * pixels too. No second installer, receipt or resource protocol is introduced. */
export async function logicalNativeMinimapProduct({ html, css, profiles, resources, store, inline, signal }) {
  const directory = new NativeMinimapRangePublisher(store, () => {}, signal),
    prepend = await renderMinimapFitPictures(
      profiles,
      async (digest) => {
        signal?.throwIfAborted();
        const bytes = await store.get(digest);
        if (!bytes) throw Error("Missing native initial-camera image " + digest);
        const { image } = JSON.parse(gunzipSync(unwrapPayload(bytes))),
          pixels = Buffer.from(image.slice(image.indexOf(",") + 1), "base64"),
          { width, height } = await sharp(pixels).metadata();
        return { image, width, height };
      },
      async function* (level, span) {
        for await (const { value } of logicalRangeByExtent(
          level.tileDirectory,
          (ref) => directory.read(ref),
          0,
          span,
          signal,
        ))
          yield value;
      },
    );
  let append = html.includes('id="reading-live-css"') ? "" : rawReaderCssTag(css);
  append +=
    '<script type="application/json" id="reading-live-layout">' +
    JSON.stringify({ version: 1, profiles }).replaceAll("<", "\\u003c") +
    "</script>";
  if (inline)
    for (const [file, digest] of [...resources].sort(([a], [b]) => a.localeCompare(b))) {
      signal?.throwIfAborted();
      const bytes = await store.get(digest);
      if (!bytes) throw Error("Missing native inline resource " + file);
      append +=
        '<script type="application/octet-stream" id="reading-live-' +
        digest +
        '">' +
        bytes.toString("base64") +
        "</script>";
    }
  return { prepend, append };
}
