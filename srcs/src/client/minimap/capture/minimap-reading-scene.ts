import type { ReadingLiveFragment } from "../../reading/windows/reading-render-fragment";
import { copyMinimapEnvironment } from "./minimap-environment";
import { mirrorReadingCss } from "./minimap-css";
import {
  normalizeReadingCss,
  readingLiveCss,
  type ReadingNativeScene,
} from "../../reading/windows/reading-render-native";
import { CODE_PROJECTION_CSS } from "../../code/code-projection.mjs";
import { validDigestAsync } from "../../search/index/cache";
import { namespaceMirror } from "./minimap-dom-ids";
import { projectCodeViews } from "../../code/code-view-state";

const attributes = (node: Element) =>
  [...node.attributes]
    .map(
      ({ name, value }) =>
        `${name}="${value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")}"`,
    )
    .join(" ");

/** Serialize the very fragment prepared by the ordinary reader. This is a
 * native image input, never a second text/diagram layout implementation. */
export async function minimapReadingScene(
  fragment: ReadingLiveFragment,
  width: number,
  signal: AbortSignal,
): Promise<ReadingNativeScene> {
  const root = fragment.element.cloneNode(true) as HTMLElement;
  projectCodeViews(root);
  Object.assign(root.style, { position: "relative", top: "0", left: "0", overflow: "visible" });
  const sourceImages = [...fragment.element.querySelectorAll<HTMLImageElement>("img")],
    images = [...root.querySelectorAll<HTMLImageElement>("img")].map((image, index) => ({
      image,
      source: sourceImages[index].currentSrc || sourceImages[index].src,
    }));
  const originals = [...fragment.element.querySelectorAll("canvas")],
    copies = [...root.querySelectorAll("canvas")];
  for (let index = 0; index < copies.length; index++) {
    const image = document.createElement("img");
    for (const { name, value } of copies[index].attributes) image.setAttribute(name, value);
    image.src = originals[index].toDataURL("image/png");
    copies[index].replaceWith(image);
  }
  // SVG image documents cannot request an external image/font. Preserve real
  // delivered image bytes before releasing the live owner; a failed resource
  // does not become a completed, partially blank minimap.
  for (const { image, source } of images) {
    signal.throwIfAborted();
    if (!source || image.closest('.reader-media:not([data-media-state="ready"])')) {
      image.removeAttribute("src");
      continue;
    }
    image.removeAttribute("srcset");
    image.removeAttribute("loading");
    image.closest("picture")?.replaceWith(image);
    image.src = source;
    if (source.startsWith("data:")) continue;
    const response = await fetch(source, { signal });
    if (!response.ok) throw Error("原生地图图片尚不可用");
    const bytes = new Uint8Array(await response.arrayBuffer()),
      hash = /([a-f0-9]{64})\.(?:png|jpe?g|webp|avif|gif|svg)(?:$|[?#])/u.exec(source)?.[1];
    if (hash && !(await validDigestAsync(bytes, hash))) throw Error("原生地图图片摘要不一致");
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => resolve(String(reader.result));
      reader.readAsDataURL(new Blob([bytes], { type: response.headers.get("content-type") ?? "image/png" }));
    });
    image.src = data;
  }
  if (root.querySelector("iframe,video,object,embed")) throw Error("此原生地图片段仍需其媒体绘制适配");
  // The isolated SVG owns this namespace. Its generated IDs must not change
  // merely because the same logical window was mounted again elsewhere.
  namespaceMirror(root, true);
  const theme = document.createElement("html"),
    body = document.createElement("body");
  theme.dataset.minimapRoot = "";
  copyMinimapEnvironment(document.documentElement, theme, {
    width: "100%",
    height: "auto",
    overflow: "visible",
    position: "relative",
  });
  copyMinimapEnvironment(document.body, body, {
    margin: "0",
    width: "100%",
    height: "auto",
    overflow: "visible",
  });
  // IDE service readiness is already excluded from the reader's author
  // environment. It does not change this native document or its resources.
  body.removeAttribute("data-airi-symbols-ready");
  signal.throwIfAborted();
  return {
    width,
    height: fragment.height,
    origin: fragment.origin,
    markup: root.outerHTML,
    attributes: attributes(theme),
    bodyAttributes: attributes(body),
    css:
      // An SVG image has its own font environment. Unlike the live shadow
      // island, it must retain font rules so the native raster owner can embed
      // the actual delivered subsets before image decoding.
      mirrorReadingCss(normalizeReadingCss(readingLiveCss()), "[data-minimap-root]", { fontFaces: true }) +
      "\n" +
      CODE_PROJECTION_CSS +
      "\n*,*::before,*::after{animation:none!important;transition:none!important}" +
      "\n[data-reading-render-sandbox],[data-reading-render-sandbox] *{content-visibility:visible!important}",
  };
}
