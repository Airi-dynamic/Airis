import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { wrapPayload } from "./payload-script.mjs";

export const readerFontManifest = fileURLToPath(
  new URL("../../src/styles/fonts/manifest.json", import.meta.url),
);
export const readerFontRoot = new URL("../../src/styles/fonts/", import.meta.url);
export function readerFontEntries(text = readFileSync(readerFontManifest, "utf8")) {
  const manifest = JSON.parse(text);
  if (manifest.format !== "reader-fonts/1") throw Error("Invalid reader font manifest");
  return manifest.assets.map((entry) => {
    if (!/^[a-zA-Z0-9_.-]+\.(woff2|txt)$/.test(entry.file) || !/^[a-f0-9]{64}$/.test(entry.sha256))
      throw Error("Invalid reader font asset");
    return {
      ...entry,
      path: fileURLToPath(new URL(entry.file, readerFontRoot)),
      url: "./fonts/" + entry.file,
    };
  });
}
/** A lazy, integrity-addressed companion permits font embedding in native SVG
 * previews on file: too. Normal text still uses the browser's WOFF2 loader. */
export function readerFontPreviewPayload(bytes) {
  const payload = wrapPayload(gzipSync(bytes));
  return { bytes: payload, hash: createHash("sha256").update(payload).digest("hex") };
}
export function readerFontPreviewRule(entries) {
  return (
    ":root{" + entries.map(([font, payload]) => `--reader-font-${font}:url(${payload}.bin)`).join(";") + "}"
  );
}

/** Build-time rasterization needs self-contained faces. A site's runtime can
 * instead use the same immutable, lazy faces as its stylesheet. Only rewrite
 * faces whose verified offline companion is present in this delivery. */
export function externalizeReaderPreviewFonts(css) {
  return css.replace(/@font-face\s*\{[^}]*\}/giu, (face) => {
    if (!face.includes("Reader Noto Sans SC")) return face;
    return face.replace(/data:font\/woff2;base64,([a-zA-Z0-9+/=]+)/gu, (data, base64) => {
      const hash = createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");
      return css.includes("--reader-font-" + hash + ":") ? hash + ".woff2" : data;
    });
  });
}

export function withoutReaderFontFaces(css) {
  return css.replace(/@font-face\s*\{[^}]*\}/giu, (face) =>
    face.includes("Reader Noto Sans SC") ? "" : face,
  );
}
