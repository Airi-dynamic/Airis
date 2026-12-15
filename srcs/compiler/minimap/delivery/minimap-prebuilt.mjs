import { gzipSync } from "node:zlib";
import { keyOf, digest } from "../../storage/content-identity.mjs";
import { decodeReadingMapManifest } from "../../../render/minimap/reading-map.mjs";
import { prepareMinimapRuntime } from "../browser/minimap-runtime.mjs";
import { validatePixelProfile } from "../../../render/minimap/minimap-pixels.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";
import { capturePageHtml } from "../../reader/reading-capture-html.mjs";
import { nativeMinimapRequest } from "./minimap-native-request.mjs";
import { minimapCaptureImplementation } from "./minimap-prebuilt-recipe.mjs";
import { DERIVED_DOCUMENT_IDS } from "../../output/receipts/receipt-metadata.mjs";

const pattern = /<script\b[^>]*id="reading-map-manifest"[^>]*>([\s\S]*?)<\/script>/u;
export function prebuiltPresentations(html) {
  const native = capturePageHtml(html);
  return ["gs-input", "gs-results", "gs-count", "pane-right"].every((id) =>
    new RegExp(`\\bid=["']${id}["']`, "u").test(native),
  ) && /\bdata-gs-pane/u.test(native)
    ? ["available", "offline"]
    : ["absent"];
}
export { prebuiltViewports } from "../execution/minimap-viewports.mjs";
import { prebuiltViewports } from "../execution/minimap-viewports.mjs";
export function minimapLocator(html) {
  const native = nativeMinimapRequest(html);
  if (native) return { ...native, format: "native/1" };
  const match = pattern.exec(html);
  if (!match) return null;
  const value = decodeReadingMapManifest(match[1]);
  return value.rendering?.prebuilt ?? null;
}
/** The receipt already indexes authored pages. Enumerating its resource
 * outputs also visits unrelated source/index blobs and omits the root intro. */
export function builtMinimapPages(receipt, introPage) {
  const pages = new Map();
  for (const [id, collection] of Object.entries(receipt.collections ?? {}))
    for (const document of collection[DERIVED_DOCUMENT_IDS] ?? Object.keys(collection.docs ?? {})) {
      const page = id + "/" + document + ".html",
        hash = collection.outputs?.[page] ?? collection.docs?.[document]?.outputs?.[page];
      if (hash) pages.set(page, hash);
    }
  const intro = receipt.root?.outputs?.[introPage];
  if (intro) pages.set(introPage, intro);
  return [...pages];
}
export async function attachPrebuiltMinimap({ html, css, session }) {
  const match = pattern.exec(html);
  if (!match || !/<[^>]+class="[^"]*\bcontent\b/u.test(html)) return { html, resources: new Map() };
  const resources = new Map();
  const ref = await prepareMinimapRuntime({
    session,
    prebuiltOnly: true,
    emit: async (bytes, digest) => resources.set("reading-map/" + digest + ".bin", bytes),
  });
  const normalized = capturePageHtml(html).replace(/\sdata-page-version="[^"]*"/gu, "");
  const key = keyOf(
    "minimap-prebuilt/4",
    digest(Buffer.from(normalized)),
    digest(Buffer.from(css.trim())),
    await minimapCaptureImplementation(),
    prebuiltViewports(),
  );
  const prebuilt = { key, file: "reading-map/" + key + ".json", offline: "reading-map/" + key + ".js" };
  const manifest = decodeReadingMapManifest(match[1]);
  manifest.rendering = { version: 3, profiles: [], runtime: ref, prebuilt };
  // Native rendering does not consume the old fragment/shape projection.
  manifest.intervals = [];
  const wire = JSON.stringify({
    version: 1,
    encoding: "gzip-base64",
    packed: gzipSync(Buffer.from(JSON.stringify(manifest)), { level: 6, mtime: 0 }).toString("base64"),
  });
  const script = match[0]
    .replace(/\sdata-native-render="[^"]*"/u, "")
    .replace("<script", '<script data-native-render="3"')
    .replace(match[1], () => wire);
  return { html: html.slice(0, match.index) + script + html.slice(match.index + match[0].length), resources };
}

/** Sidecars join the root output closure. Retire only resources no longer
 * owned by any unchanged page, preserving deduplicated packs shared by pages. */
export function minimapPageHashes(records = {}, collections = {}) {
  const hashes = {},
    owners = Object.values(collections).reverse();
  for (const page of Object.keys(records)) {
    const owner = owners.find((collection) => Object.hasOwn(collection.outputs, page));
    if (owner) hashes[page] = owner.outputs[page];
  }
  return hashes;
}
export function retainMinimapOutputs(
  outputs,
  records = {},
  collections = {},
  pageKeys = {},
  pageHashes = minimapPageHashes(records, collections),
) {
  const retained = Object.fromEntries(
    Object.entries(records)
      .filter(
        ([page, row]) =>
          pageHashes[page] &&
          (pageHashes[page] === row.pageHash ||
            (row.exactPage !== true && typeof row.key === "string" && pageKeys[page] === row.key)),
      )
      .map(([page, row]) => [
        page,
        pageHashes[page] === row.pageHash ? row : { ...row, pageHash: pageHashes[page] },
      ]),
  );
  const result = { ...outputs };
  // Full builds compose retained ownership leaves directly. Their empty base
  // has no files to prune, so enumerating every old atlas pack is wasted work.
  if (Object.keys(result).length) {
    const used = new Set(Object.values(retained).flatMap((row) => Object.keys(row.outputs)));
    for (const row of Object.values(records))
      for (const file of Object.keys(row.outputs)) if (!used.has(file)) delete result[file];
  }
  return { outputs: result, records: retained };
}

/** Prepare immutable products only. The output transaction owns publication. */
export async function prepareMinimapSidecar({ session, key, profiles, resources }) {
  if (!profiles.length) throw Error("Cannot publish an empty minimap sidecar");
  profiles.forEach(validatePixelProfile);
  for (const profile of profiles)
    for (const level of profile.levels)
      for (const pack of level.packs)
        for (const ref of [pack, pack.offline].filter(Boolean)) {
          if (resources.get(ref.file) !== ref.digest)
            throw Error("Missing or corrupt minimap sidecar resource");
        }
  const summaries = [];
  for (const profile of profiles) {
    const packed = gzipSync(Buffer.from(JSON.stringify(profile)), { level: 6, mtime: 0 }),
      hash = await session.store.put(packed);
    const offline = wrapPayload(packed),
      offlineHash = await session.store.put(offline);
    const file = "reading-map/" + hash + ".bin",
      offlineFile = "reading-map/" + offlineHash + ".bin";
    resources.set(file, hash);
    resources.set(offlineFile, offlineHash);
    summaries.push({
      key: profile.key,
      profile: profile.profile,
      total: profile.total,
      complete: true,
      metadata: { file, digest: hash, offline: { file: offlineFile, digest: offlineHash } },
    });
  }
  const bytes = Buffer.from(JSON.stringify({ version: 1, key, profiles: summaries }));
  const script = Buffer.from(
    "airiMinimapSidecar(" + bytes.toString("utf8").replaceAll("<", "\\u003c") + ");\n",
  );
  const outputs = Object.fromEntries(resources);
  for (const [relative, value] of [
    ["reading-map/" + key + ".js", script],
    ["reading-map/" + key + ".json", bytes],
  ]) {
    outputs[relative] = await session.store.put(value);
  }
  return outputs;
}
