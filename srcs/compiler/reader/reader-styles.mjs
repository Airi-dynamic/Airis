import {
  readerFontManifest,
  readerFontEntries,
  readerFontPreviewPayload,
  readerFontPreviewRule,
} from "../../scripts/page/reader-fonts.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { basename } from "node:path";
import { transform } from "esbuild";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { readerStyleEntry, readerStyleImports } from "../../scripts/page/reader-styles.mjs";
import { publicConfigCss } from "../../scripts/config/public-config.mjs";
import { projectConfig } from "../../scripts/project-config.mjs";
import { ioConcurrency, mapPool } from "../../scripts/config/hardware.mjs";
import { ContentStore } from "../storage/storage-access.mjs";

/** A nested scrollbar pseudo-element under a long :where() costs WebKit
 * selector matching on every ordinary token. Give it one indexable surface
 * per selector, retaining :where's zero specificity and the editor exclusions.
 * The standard scrollbar declarations keep their original feature queries. */
function expandScrollbarSurfaces(css) {
  const sheet = postcss.parse(css);
  for (const group of [...sheet.nodes]) {
    if (group.type !== "rule" || !group.selector.startsWith(":where(")) continue;
    const surfaces = selectorParser()
      .astSync(group.selector)
      .nodes.flatMap((selector) => {
        const where = selector.first;
        if (where.value !== ":where") return [selector.toString()];
        return where.nodes.map((surface) => {
          const one = selector.clone();
          one.first.removeAll();
          one.first.append(surface.clone());
          return one.toString();
        });
      });
    let last = group;
    group.walkRules((rule) => {
      if (!rule.selectors.every((s) => s.startsWith("&::-webkit-scrollbar"))) return;
      const parent = rule.parent;
      if (parent !== group && (parent.parent !== group || !parent.selector?.startsWith("&:is("))) return;
      const state = parent === group ? "" : parent.selector.slice(1);
      const selectors = rule.selectors.flatMap((s) => surfaces.map((base) => base + state + s.slice(1)));
      const expanded = rule.clone({ selector: selectors.join(",") });
      last.after(expanded);
      last = expanded;
      rule.remove();
    });
  }
  return sheet.toString();
}

/** Capture dynamic, ordered imports too, including files outside the ordinary
 * tool inventory. The final input recapture must call this again before commit. */
export async function captureReaderStyles(
  snapshot,
  { entry = readerStyleEntry, config = projectConfig } = {},
) {
  const source = await snapshot.text(entry);
  const files = readerStyleImports(source).map((name) => fileURLToPath(new URL(name, pathToFileURL(entry))));
  const dependencies = [];
  for (const file of new Set([entry, ...files])) dependencies.push([file, await snapshot.hash(file)]);
  const fonts = source.includes("./reader-fonts.css")
    ? readerFontEntries(await snapshot.text(readerFontManifest))
    : [];
  if (fonts.length) dependencies.push([readerFontManifest, await snapshot.hash(readerFontManifest)]);
  for (const font of fonts) {
    const hash = await snapshot.hash(font.path);
    if (hash !== font.sha256) throw Error(`Reader font integrity mismatch: ${font.file}`);
    dependencies.push([font.path, hash]);
  }
  return { files, fonts, dependencies, injectedCss: publicConfigCss(config) };
}

/** Reuse the minifier result, not just its output path. Cached bytes remain
 * digest-verified; a missing/corrupt object is recomputed, never omitted. */
export async function compileReaderStyles(session, snapshot, input, algorithmKey) {
  let built = 0,
    fontDeliveryBuilt = 0,
    fontSourceBytes = 0,
    fontPreviewPayloadsProduced = 0;
  let fontRepairSubsets = 0;
  // Availability checks share the CAS's authenticated file stamps across
  // builds. Keep their IO counters separate from concurrent page producers.
  const fontStore = new ContentStore(session.store.root);
  const hashPattern = /^[a-f0-9]{64}$/u;
  function verifyFontDelivery(value, manifest) {
    if (!value?.fontOutputs || Array.isArray(value.fontOutputs) || !Array.isArray(value.previews))
      return false;
    for (const [file, hash] of Object.entries(value.fontOutputs))
      if (!hashPattern.test(hash) || !new RegExp("^_assets/" + hash + "\\.(?:woff2|txt|bin)$").test(file))
        return false;
    if (
      manifest &&
      (Object.keys(value.fontOutputs).length !==
        manifest.length + manifest.filter((font) => font.kind === "font").length ||
        value.previews.length !== manifest.filter((font) => font.kind === "font").length ||
        manifest.some(
          (font) =>
            value.fontOutputs[`_assets/${font.sha256}.${font.kind === "font" ? "woff2" : "txt"}`] !==
            font.sha256,
        ))
    )
      return false;
    return value.previews.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        pair.every((value) => hashPattern.test(value)) &&
        value.fontOutputs["_assets/" + pair[0] + ".woff2"] === pair[0] &&
        value.fontOutputs["_assets/" + pair[1] + ".bin"] === pair[1],
    );
  }
  const subsetNode = (font, { verifyObjects = false } = {}) =>
    session.node(
      "reader-font-subset",
      1,
      font,
      [algorithmKey],
      async () => {
        const current = await snapshot.capture(font.path, true);
        if (current.hash !== font.sha256 || current.bytes.length !== font.bytes)
          throw Error(`Reader font changed while building: ${font.file}`);
        fontSourceBytes += current.bytes.length;
        const hash = await session.store.put(current.bytes);
        const fontOutputs = { [`_assets/${hash}.${font.kind === "font" ? "woff2" : "txt"}`]: hash },
          previews = [];
        if (font.kind === "font") {
          const payload = readerFontPreviewPayload(current.bytes);
          await session.store.put(payload.bytes);
          fontOutputs[`_assets/${payload.hash}.bin`] = payload.hash;
          previews.push([hash, payload.hash]);
          fontPreviewPayloadsProduced++;
        }
        return { fontOutputs, previews };
      },
      {
        verify: async (value) => {
          if (!verifyFontDelivery(value, [font])) return false;
          if (verifyObjects)
            for (const hash of Object.values(value.fontOutputs))
              if (!(await fontStore.has(hash))) return false;
          return true;
        },
      },
    );
  // Font payload production owns only the font inputs. A page/client binding or
  // a stylesheet edit must not reread and repack every unchanged font subset.
  const fonts = await session.node(
    "reader-font-delivery",
    1,
    input.fonts ?? [],
    [algorithmKey],
    async () => {
      fontDeliveryBuilt++;
      const fontOutputs = {},
        previews = [];
      for (const font of input.fonts ?? []) {
        const subset = await subsetNode(font);
        Object.assign(fontOutputs, subset.value.fontOutputs);
        previews.push(...subset.value.previews);
      }
      return { fontOutputs, previews };
    },
    { verify: (value) => verifyFontDelivery(value, input.fonts ?? []) },
  );
  const { fontOutputs, previews } = fonts.value;
  /** Publication supplies its accepted output delta. Unchanged font objects
   * are not read merely to bind CSS/JS; actual readers and full verification
   * authenticate their own closure. Repair finishes before transaction entry. */
  const ensureOutputs = async (outputs, { full = false, signal } = {}) => {
    const owners = new Map((input.fonts ?? []).map((font) => [font.sha256, font]));
    for (const [font, preview] of previews) owners.set(preview, owners.get(font));
    const damaged = new Set();
    const entries = Object.entries(full ? fontOutputs : outputs).filter(([file]) =>
      Object.hasOwn(fontOutputs, file),
    );
    await mapPool(entries, ioConcurrency(entries.length), async ([file, hash]) => {
      signal?.throwIfAborted();
      if (fontOutputs[file] !== hash) throw Error("font output delta differs from producer manifest");
      if (!(await fontStore.has(hash))) {
        const owner = owners.get(hash);
        if (!owner) throw Error("font output has no source owner");
        damaged.add(owner);
      }
    });
    for (const font of damaged) {
      signal?.throwIfAborted();
      const repaired = await subsetNode(font, { verifyObjects: true });
      fontRepairSubsets++;
      for (const [file, hash] of Object.entries(repaired.value.fontOutputs))
        if (fontOutputs[file] !== hash) throw Error("font repair changed delivery identity");
    }
  };
  const result = await session.node(
    "reader-styles",
    3,
    { injectedCss: input.injectedCss, files: input.files },
    [algorithmKey, input.dependencies],
    async () => {
      const hashes = new Map(input.dependencies),
        texts = new Map();
      for (const file of new Set(input.files)) {
        const current = await snapshot.capture(file, true);
        if (current.hash !== hashes.get(file)) throw Error(`stylesheet changed while building: ${file}`);
        const text = current.bytes.toString("utf8");
        texts.set(file, basename(file) === "scrollbars.css" ? expandScrollbarSurfaces(text) : text);
      }
      built++;
      let css = input.files.map((file) => texts.get(file)).join("\n") + "\n" + input.injectedCss;
      for (const font of input.fonts ?? [])
        if (font.kind === "font") css = css.replaceAll(font.url, `${font.sha256}.woff2`);
      if (previews.length) css += readerFontPreviewRule(previews);
      return (
        await transform(css, {
          loader: "css",
          minify: true,
        })
      ).code;
    },
    { verify: (value) => typeof value === "string" },
  );
  return {
    css: result.value,
    fontOutputs,
    ensureOutputs,
    get counters() {
      return {
        readerStylesBuilt: built,
        readerStylesReused: 1 - built,
        readerFontDeliveryBuilt: fontDeliveryBuilt,
        readerFontDeliveryReused: 1 - fontDeliveryBuilt,
        readerFontSourceBytes: fontSourceBytes,
        readerFontPreviewPayloadsProduced: fontPreviewPayloadsProduced,
        readerFontObjectReads: fontStore.readMetrics.reads,
        readerFontObjectBytes: fontStore.readMetrics.bytes,
        readerFontObjectMetadataHits: fontStore.readMetrics.metadataHits,
        readerFontRepairSubsets: fontRepairSubsets,
      };
    },
  };
}
