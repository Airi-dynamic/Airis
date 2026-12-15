import { gunzipSync } from "fflate";
import { decodeBase64 } from "../../resources/base64";
import {
  inlineReaderPreviewFonts,
  absoluteReaderCssUrls,
} from "../../reader/preferences/reader-font-preview";
import { resolveReadingMedia, resolveReadingViewportUnits } from "../layout/reading-css-media.mjs";
import { minimapCssEnvironment } from "../../minimap/capture/minimap-css-environment";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
/** Native browser rasterization retains CSS backgrounds, pseudo-elements,
 * table rules, masks and SVG stacking. No glyph or diagram reconstruction. */
export type ReadingNativeScene = {
  width: number;
  height: number;
  markup: string;
  css: string;
  attributes: string;
  bodyAttributes?: string;
  origin?: number;
  marginBefore?: number;
  marginAfter?: number;
  fontSignature?: string;
};

let normalizedSource = "",
  normalizedKey = "",
  normalizedCss = "";
export function normalizeReadingCss(css: string): string {
  const environment = minimapCssEnvironment(css),
    key = [
      innerWidth,
      innerHeight,
      devicePixelRatio,
      matchMedia("(prefers-reduced-motion: reduce)").matches,
      matchMedia("(prefers-color-scheme: dark)").matches,
      environment,
    ].join("/");
  if (environment !== null && css === normalizedSource && key === normalizedKey) return normalizedCss;

  normalizedSource = css;
  normalizedKey = key;
  const media = resolveReadingMedia(css, (query: string) => matchMedia(query).matches);
  // Resolve only units present in this stylesheet. Browser measurement retains
  // dynamic/small/large viewport semantics and the document's writing mode.
  const names = [...new Set(media.match(/(?:[sld]?v(?:min|max|[whib]))\b/gi) ?? [])].map((name) =>
    name.toLowerCase(),
  );
  const units: Record<string, number> = {};
  const probes = names.map((name) => {
    const node = document.createElement("i");
    node.style.cssText = `position:fixed;visibility:hidden;pointer-events:none;contain:strict;box-sizing:content-box;border:0;padding:0;height:0;width:100${name}`;
    document.documentElement.append(node);
    return { name, node };
  });
  for (const { name, node } of probes) units[name] = node.getBoundingClientRect().width / 100;
  for (const { node } of probes) node.remove();
  return (normalizedCss = resolveReadingViewportUnits(media, units));
}
let liveStyles: string | undefined, stylesheetIdentity: string | undefined;
for (const event of ["compiler:patch-committed", "airi:reading-render-styles"])
  addEventListener(event, () => {
    liveStyles = undefined;
    stylesheetIdentity = undefined;
  });
/** Native mirrors share the viewport with the reader. Keep raw declarations,
 * media queries and viewport units; CSSOM serialization can erase shorthand
 * values containing var() when an author overrides one of their longhands. */
export function readingLiveCss(): string {
  if (liveStyles === undefined) {
    const marker = document.getElementById("reading-live-css");
    const shared = document.querySelector<HTMLStyleElement>("style[data-reading-stylesheet]");
    if (shared) {
      stylesheetIdentity = shared.dataset.readingStylesheet;
      // The raw declarations are already in the style element below.
      liveStyles = "";
    } else if (marker) {
      const value = JSON.parse(marker.textContent ?? "{}");
      if (value.encoding !== "gzip-base64") throw Error("Invalid native reading stylesheet");
      const raw = new TextDecoder().decode(gunzipSync(decodeBase64(value.data)));
      // Bind the delivered bytes before resolving URLs against this host.
      // Private CAS capture and the public page have different physical bases.
      stylesheetIdentity = portableIndexCodec.digest(raw);
      const base =
        document.querySelector<HTMLLinkElement>('link[rel=stylesheet][href*="_assets/"]')?.href ??
        document.baseURI;
      liveStyles = absoluteReaderCssUrls(raw, base);
    }
  }
  let css = liveStyles ?? "";
  // TerminalFrame scopes loader themes to its own runtime ID. Retiring that
  // loader cannot change the article or its native preparation stylesheet.
  for (const sheet of document.styleSheets) {
    if (
      (sheet.ownerNode as Element | null)?.closest?.(
        "[data-reading-render-sandbox],.content,[data-minimap-build-only],[data-airi-monaco],#boot-screen",
      )
    )
      continue;
    if (sheet.ownerNode instanceof HTMLStyleElement) {
      const text = sheet.ownerNode.textContent;
      // A CSSOM-only editor decoration sheet contributes no reader CSS text.
      // Its creation must not change this byte identity by adding a separator.
      if (text) css += "\n" + text;
    } else if (liveStyles === undefined) throw Error("Raw reader stylesheet is missing from native delivery");
  }
  return css;
}

/** The frozen reader stylesheet is a publication input, not merely a list of
 * active media conditions. Missing bytes cannot certify a native profile. */
export function readingStylesheetIdentity(): string | null {
  if (liveStyles === undefined) readingLiveCss();
  return stylesheetIdentity ?? null;
}

export type ReadingNativeRaster = {
  /** Exact self-contained input, valid only within this runtime's font owner. */
  inputIdentity?: string;
  raster(top: number, height: number, width: number): Promise<ImageBitmap>;
  dispose(): void;
};

const embeddedNativeResource = (value: string) => /^(?:data:|#)/iu.test(value.trim());
/** CSSOM resolves escaped property/function spellings before the cache proof.
 * An external resource keeps the ordinary current-geometry cache identity. */
function embeddedNativeStyle(style: CSSStyleDeclaration): boolean {
  return [...style].every((name) => {
    const value = style.getPropertyValue(name);
    if (/\b(?:image-set|src)\s*\(/iu.test(value)) return false;
    return [...value.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]*))\s*\)/giu)].every((match) =>
      embeddedNativeResource(match[1] ?? match[2] ?? match[3]),
    );
  });
}
function embeddedNativeCss(css: string): boolean {
  if (/@import\b|@[^{}\s;]*\\/iu.test(css)) return false;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const embedded = (rules: CSSRuleList): boolean =>
    [...rules].every(
      (rule) =>
        (!("style" in rule) || embeddedNativeStyle(rule.style as CSSStyleDeclaration)) &&
        (!("cssRules" in rule) || embedded(rule.cssRules as CSSRuleList)),
    );
  return embedded(sheet.cssRules);
}

/** One bounded native window owns its embedded resources and parsed tree.
 * Adjacent raster strips change only the camera; they do not resolve the same
 * fonts or parse the same HTML again. This job-local closure grants no reuse
 * authority across configurations, documents or publication generations. */
export async function prepareReadingNativeRaster(
  scene: ReadingNativeScene,
  signal?: AbortSignal,
  { cacheInput = false }: { cacheInput?: boolean } = {},
): Promise<ReadingNativeRaster> {
  signal?.throwIfAborted();
  const owner = new AbortController(),
    lifetime = signal ? AbortSignal.any([signal, owner.signal]) : owner.signal,
    sourceWidth = scene.width,
    origin = scene.origin ?? 0,
    previewCss = await inlineReaderPreviewFonts(scene.css, scene.markup, lifetime);
  signal?.throwIfAborted();
  // Native fragments are HTML, including void elements and named entities.
  // Parse as HTML before XML serialization; interpolating outerHTML into SVG
  // otherwise silently loses legal tables, images and ordinary <br> elements.
  let tree: Document | undefined = new DOMParser().parseFromString(
    `<html ${scene.attributes}><head></head><body ${scene.bodyAttributes ?? 'style="margin:0"'}></body></html>`,
    "text/html",
  );
  const style = tree.createElement("style");
  style.textContent = previewCss;
  tree.head.append(style);
  let window: HTMLDivElement | undefined = tree.createElement("div");
  window.style.cssText = "position:relative;width:100%";
  window.innerHTML = scene.markup;
  tree.body.append(window);
  const inputIdentity =
    // This SVG image owns its embedded CSS, font bytes and images. Its native
    // source does not inherit the page's FontFaceSet or its loading status;
    // the fragment's separate font/geometry proof owns main-DOM readiness.
    cacheInput &&
    [...tree.querySelectorAll("style")].every((node) => embeddedNativeCss(node.textContent ?? "")) &&
    [...tree.querySelectorAll<HTMLElement>("[style]")].every((node) => embeddedNativeStyle(node.style)) &&
    [...tree.querySelectorAll("img,image,use,feImage,link")].every((node) => {
      const url = node.getAttribute("src") ?? node.getAttribute("href") ?? node.getAttribute("xlink:href");
      return url === null || embeddedNativeResource(url);
    })
      ? portableIndexCodec.digest(
          JSON.stringify([
            "native-scene-input/1",
            sourceWidth,
            scene.height,
            origin,
            tree.documentElement.outerHTML,
          ]),
        )
      : undefined;
  const dispose = () => {
    lifetime.removeEventListener("abort", dispose);
    owner.abort(new DOMException("原生绘制作业已经释放", "AbortError"));
    tree?.documentElement.replaceChildren();
    tree = undefined;
    window = undefined;
  };
  lifetime.addEventListener("abort", dispose, { once: true });
  return {
    inputIdentity,
    dispose,
    async raster(top, height, width) {
      lifetime.throwIfAborted();
      window!.style.top = -top - origin + "px";
      const scale = width / sourceWidth,
        pixels = Math.max(1, Math.ceil(height * scale - 1e-7)),
        markup = new XMLSerializer().serializeToString(tree!.documentElement),
        svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${pixels}" viewBox="0 0 ${sourceWidth} ${height}"><foreignObject x="0" y="0" width="${sourceWidth}" height="${height}">${markup}</foreignObject></svg>`;
      // A data URL gives this self-contained SVG an origin-clean canvas source.
      // Browser image decoding performs CSS rendering; no live reader DOM is touched.
      const image = new Image();
      let canvas: HTMLCanvasElement | undefined;
      const abort = () => {
        image.src = "";
      };
      lifetime.addEventListener("abort", abort, { once: true });
      try {
        lifetime.throwIfAborted();
        image.decoding = "async";
        image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
        await image.decode();
        lifetime.throwIfAborted();
        canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = pixels;
        canvas.getContext("2d")!.drawImage(image, 0, 0);
        const bitmap = await createImageBitmap(canvas);
        if (lifetime.aborted) {
          bitmap.close();
          lifetime.throwIfAborted();
        }
        return bitmap;
      } catch (error) {
        lifetime.throwIfAborted();
        throw error;
      } finally {
        lifetime.removeEventListener("abort", abort);
        image.src = "";
        if (canvas) canvas.width = canvas.height = 1;
      }
    },
  };
}

export async function rasterReadingNativeScene(
  scene: ReadingNativeScene,
  top: number,
  height: number,
  width: number,
  signal?: AbortSignal,
): Promise<ImageBitmap> {
  const prepared = await prepareReadingNativeRaster(scene, signal);
  try {
    return await prepared.raster(top, height, width);
  } finally {
    prepared.dispose();
  }
}

/** Resolve the actual platform font, rather than trusting the family name alone. */
export function readingFontSignature(element: Element): string {
  const style = getComputedStyle(element),
    canvas = document.createElement("canvas"),
    ctx = canvas.getContext("2d")!;
  ctx.font = style.font || `${style.fontSize} ${style.fontFamily}`;
  return [
    ctx.font,
    style.lineHeight,
    ...["运行机制与对象所有权", "MWilm_(){}0123456789"].map((text) => ctx.measureText(text).width.toFixed(3)),
  ].join("|");
}

/** Font-face identity at a fixed em size, independent of reader zoom. */
export function readingFontEnvironment(element: Element): string {
  const style = getComputedStyle(element),
    context = document.createElement("canvas").getContext("2d")!;
  context.font = `${style.fontStyle} ${style.fontWeight} 16px ${style.fontFamily}`;
  return [
    context.font,
    style.fontStretch,
    style.fontVariant,
    ...["运行机制与对象所有权", "MWilm_(){}0123456789"].map((text) =>
      context.measureText(text).width.toFixed(3),
    ),
  ].join("|");
}
