import { compactRichHeadings } from "../content/prepare-rich-headings.mjs";
import { buildPerformance } from "../../scripts/build-performance.mjs";
import { unpackReadingRendering } from "../reader/reading-render-wire.mjs";

import { prepareContentShards } from "../content/prepare-content-shards.mjs";
import { compressInlineSearchSeed } from "../content/inline-payload.mjs";
/** Web-only projection. Manifest v1, full presentation tiles v4; v2/v3 remain readable. */
import { gzipSync, gunzipSync } from "node:zlib";

export function projectNativeReadingMap() {
  return {
    manifest: { version: 1, chapters: [], intervals: [], rendering: { version: 4, profiles: [] } },
    resources: [],
    placements: [],
    chapterPositions: [],
  };
}

const escapeJson = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");

export function attachReadingMap(html, manifest) {
  if (manifest.rendering?.version === 4)
    html = html.replace(/<html(?![^>]*data-native-minimap)\b/u, '<html data-native-minimap="4"');
  if (html.includes('id="reading-map-manifest"')) return html;
  // A standalone file stores nearby-decodable packages in inert script nodes.
  // The resident manifest contains references only, just like sidecar delivery.
  // Batch small shapes to share gzip dictionaries without inflating the whole
  // document's glyph data when opening it. Each decoded package stays <=256KiB.
  const packages = [];
  let shapes = [],
    bytes = 2;
  const renderPackages = new Map();
  const intervals = manifest.intervals.map((original) => {
    let row = original;
    if (row.rendering?.packed) {
      const packed = row.rendering.packed;
      if (!renderPackages.has(packed))
        renderPackages.set(packed, `reading-render-inline-${renderPackages.size}`);
      row = { ...row, rendering: { inline: renderPackages.get(packed) } };
    }
    if (!row.packed) return row;
    const shape = gunzipSync(Buffer.from(row.packed, "base64"), { maxOutputLength: 256 * 1024 }).toString(
      "utf8",
    );
    const size = Buffer.byteLength(shape) + 1;
    if (shapes.length && (shapes.length >= 32 || bytes + size > 128 * 1024)) {
      packages.push(shapes);
      shapes = [];
      bytes = 2;
    }
    const { packed, ...entry } = row;
    entry.inline = `reading-map-inline-${packages.length}`;
    entry.slot = shapes.length;
    shapes.push(shape);
    bytes += size;
    return entry;
  });
  if (shapes.length) packages.push(shapes);
  const inline = packages
    .map((items, index) => {
      const packed = gzipSync(Buffer.from(`[${items.join(",")}]`), { level: 6, mtime: 0 }).toString("base64");
      return `<script type="application/octet-stream" id="reading-map-inline-${index}" data-search-ignore>${packed}</script>`;
    })
    .join("");
  const renderInline = [...renderPackages]
    .map(
      ([packed, id]) =>
        `<script type="application/octet-stream" id="${id}" data-search-ignore>${packed}</script>`,
    )
    .join("");
  const delivery = packages.length || renderPackages.size ? { ...manifest, intervals } : manifest;
  const plain = escapeJson(delivery);
  const wire =
    Buffer.byteLength(plain) > 8 * 1024
      ? {
          version: 1,
          encoding: "gzip-base64",
          packed: gzipSync(Buffer.from(plain), { level: 6, mtime: 0 }).toString("base64"),
        }
      : delivery;
  const script = `<script type="application/json" id="reading-map-manifest" data-search-ignore>${escapeJson(wire)}</script>`;
  // Client code can contain srcdoc strings with a literal closing body tag.
  // The last boundary belongs to the document; replacing the first corrupts JS.
  const bodyEnd = html.lastIndexOf("</body>");
  return bodyEnd >= 0
    ? html.slice(0, bodyEnd) + inline + renderInline + script + html.slice(bodyEnd)
    : html + inline + renderInline + script;
}

/** Delivery envelope only; the expanded v1 projection stays unchanged. */
export function decodeReadingMapManifest(text) {
  const wire = typeof text === "string" ? JSON.parse(text) : text;
  const value =
    wire.encoding === "gzip-base64"
      ? JSON.parse(
          gunzipSync(Buffer.from(wire.packed, "base64"), { maxOutputLength: 8 * 2 ** 20 }).toString("utf8"),
        )
      : wire;
  if (value.rendering?.encoding === "tuples-v1") {
    value.rendering = unpackReadingRendering(value.rendering);
    value.intervals = value.rendering.units.map((unit) => ({
      anchor: unit.anchor,
      ...(unit.endAnchor ? { endAnchor: unit.endAnchor } : {}),
      folds: unit.folds,
      weight: unit.seeds.light.height,
    }));
  }
  return value;
}

/** Single-file delivery keeps shard payloads inline, not the entire body DOM.
 * Reuse the site's configured bounds and existing inline-window reader. */
export function prepareStandaloneReadingMap(
  html,
  parsedArticle,
  {
    budgetBytes = buildPerformance.contentShardBudgetBytes,
    minShardBytes = buildPerformance.contentShardMinBytes,
    minimap = true,
  } = {},
) {
  let manifest;
  const result = prepareContentShards(html, {
    budgetBytes,
    minShardBytes,
    parsedArticle,
    onPartition: () => {
      if (minimap) manifest = projectNativeReadingMap().manifest;
    },
  });
  const compacted = compactRichHeadings(result.html, null, { inline: true }).html;
  return compressInlineSearchSeed(manifest ? attachReadingMap(compacted, manifest) : compacted);
}
