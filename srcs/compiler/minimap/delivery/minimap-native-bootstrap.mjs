import { parseFragment, serialize } from "parse5";
import { gzipSync } from "node:zlib";
import { keyOf } from "../../storage/content-identity.mjs";
import { minimapSpritePadding } from "../raster/minimap-pyramid-sprite.mjs";

const attribute = (value) =>
  String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** Geometry profiles share immutable paint text. Keep it inert until the
 * runtime requests a row, rather than parsing every initial-band variant into
 * detached DOM at boot. Inner author/DSL styles remain part of its identity. */
export function renderMinimapNativeBootstrap(entries) {
  const trees = new Map(),
    aliases = [];
  for (const [digest, value] of entries) {
    const { markup, ...metadata } = value,
      fragment = parseFragment(markup),
      host = fragment.childNodes[0];
    if (!host?.tagName || fragment.childNodes.length !== 1) throw Error("Invalid native bootstrap root");
    const style = host.attrs.find((attr) => attr.name === "style");
    if (style) {
      metadata.rootStyle = style.value;
      host.attrs = host.attrs.filter((attr) => attr !== style);
    }
    const tree = serialize(fragment),
      identity = keyOf(tree);
    trees.set(identity, tree);
    aliases.push(
      '<template id="reading-live-dom-' +
        digest +
        '" data-native-tree="' +
        identity +
        '" data-native-metadata="' +
        attribute(JSON.stringify(metadata)) +
        '"></template>',
    );
  }
  return (
    [...trees]
      .map(
        ([id, tree]) =>
          '<script type="application/x-airi-minimap-tree" id="reading-live-tree-' +
          id +
          '">' +
          gzipSync(Buffer.from(tree), { level: 6, mtime: 0 }).toString("base64") +
          "</script>",
      )
      .join("") + aliases.join("")
  );
}

/** Decode the initial camera's exact native pixels with the HTML loader.
 * Only this bounded band enters the page; the rest stays in range delivery. */
export async function renderMinimapFitPictures(profiles, read, range) {
  let html = "";
  const seen = new Set();
  for (const prepared of profiles) {
    const p = prepared.profile,
      height = p.viewportHeight ?? 900,
      mapHeight = prepared.mapHeight ?? height;
    if ([p.fontScale, p.codeFontScale, p.dslFontScale].some((value) => value !== 1)) continue;
    const span = Math.min(
        prepared.total,
        Math.max(height, (mapHeight * p.width) / (prepared.mapWidth ?? 128)),
      ),
      density = (mapHeight * (p.dpr ?? 1)) / span,
      level = [...(prepared.overviews ?? [])]
        .reverse()
        .find(
          (level) =>
            1 / level.divisor + 1e-9 >= density &&
            1 / level.xDivisor + 1e-9 >= ((prepared.mapWidth ?? 128) * (p.dpr ?? 1)) / p.width,
        );
    if (!level) continue;
    const media = `(width:${p.viewportCssWidth ?? p.viewportWidth}px) and (height:${p.viewportCssHeight ?? height}px) and (resolution:${p.dpr ?? 1}dppx)`;
    // A fixed-density final tier can pack several independent tiles into one
    // image. Recover its full physical height from every crop of that digest;
    // using just the first tile's height would make the overview seed reject it.
    const imageHeights = new Map();
    for (const tile of level.tiles ?? []) {
      const pixels =
        tile.sourceTop !== undefined && tile.sourceHeight !== undefined
          ? tile.sourceTop + tile.sourceHeight + minimapSpritePadding
          : Math.round((tile.imageSpan ?? tile.height) / level.divisor);
      imageHeights.set(tile.digest, Math.max(imageHeights.get(tile.digest) ?? 0, pixels));
    }
    const tiles = level.tiles ?? (range ? range(level, span) : []);
    for await (const tile of tiles) {
      if (tile.top >= span || tile.top + tile.height <= 0) continue;
      const key = tile.digest + "/" + media;
      if (seen.has(key)) continue;
      seen.add(key);
      const value = await read(tile.digest),
        image = typeof value === "string" ? value : value.image,
        width =
          typeof value === "string" ? Math.ceil((prepared.mapWidth ?? 128) * (p.dpr ?? 1)) : value.width,
        pixels = typeof value === "string" ? imageHeights.get(tile.digest) : value.height;
      html +=
        '<picture hidden aria-hidden="true" inert><source media="' +
        media +
        '" srcset="' +
        attribute(image) +
        '"><img data-native-fit-image="' +
        tile.digest +
        '" data-native-fit-media="' +
        media +
        '" width="' +
        width +
        '" height="' +
        pixels +
        '" decoding="async" alt=""></picture>';
    }
  }
  if (html)
    html +=
      '<script>for(const image of document.querySelectorAll("[data-native-fit-image]"))if(matchMedia(image.dataset.nativeFitMedia).matches)image.decode().then(()=>image.dataset.nativeFitDecoded="1",()=>{});</script>';
  return html;
}
