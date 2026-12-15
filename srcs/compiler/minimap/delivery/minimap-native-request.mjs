import { installSourceGeometry } from "../source/minimap-source-bootstrap.mjs";
import { withoutReaderFontFaces } from "../../../scripts/page/reader-fonts.mjs";
import { capturePageHtml } from "../../reader/reading-capture-html.mjs";
import { cssUsesNavigationBindings } from "../../reader/reading-projection-policy.mjs";
import { keyOf, digest } from "../../storage/content-identity.mjs";
import { minimapBuildProfiles } from "../execution/minimap-build-profiles.mjs";
import { projectNativeMinimapProduct, nativeMinimapProjectionKey } from "./minimap-native-projection.mjs";
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const pattern = /<script\b(?=[^>]*\bid=["']reading-native-demand["'])[^>]*>([\s\S]*?)<\/script>/u;
export function nativeMinimapLayouts(viewports) {
  const layouts = viewports.map((v) => ({ viewportWidth: v.width, viewportHeight: v.height, dpr: v.dpr }));
  minimapBuildProfiles({ layouts });
  return layouts;
}
export function nativeMinimapRequest(html) {
  const marker = pattern.exec(html);
  if (!marker) return null;
  const value = JSON.parse(marker[1]);
  if (
    value?.version !== 1 ||
    !hash(value.key) ||
    !hash(value.implementation) ||
    !hash(value.installer) ||
    !hash(value.stylesheet) ||
    typeof value.assetBase !== "string" ||
    !/^(?:\.\.\/)*$/u.test(value.assetBase) ||
    typeof value.pageName !== "string" ||
    typeof value.exactPage !== "boolean" ||
    typeof value.loader !== "boolean" ||
    !Array.isArray(value.layouts) ||
    !value.layouts.length
  )
    throw Error("invalid native minimap demand");
  return value;
}
/** A body declares required work without running a browser. The optional
 * classic script is published by the normal minimap transaction afterward;
 * completing site work never rewrites the body or its search generation. */
export function attachNativeMinimapRequest({
  html,
  css,
  implementation,
  layouts,
  pageName = "",
  assetBase = "",
  external = true,
  installer = nativeMinimapInstallerKey,
}) {
  if (!html.includes("reading-map-manifest")) return { html, request: null };
  css = withoutReaderFontFaces(css);
  if (!hash(implementation) || !hash(installer) || !Array.isArray(layouts) || !layouts.length)
    throw Error("native minimap demand needs frozen implementation/layouts");
  if (!/^(?:\.\.\/)*$/u.test(assetBase)) throw Error("invalid native minimap asset base");
  const existing = pattern.exec(html);
  if (existing) throw Error("native minimap demand already attached");
  // Filenames can contain arrows. A quoted `>` in data-page-current must
  // not end the root tag before its version attribute is normalized.
  const source = capturePageHtml(html).replace(/<html(?=[\s>])(?:"[^"]*"|'[^']*'|[^'">])*>/iu, (tag) =>
    tag.replace(/\sdata-page-version="[^"]*"/u, ""),
  );
  const key = keyOf(
    "native-minimap-demand/2",
    digest(source),
    digest(css),
    nativeMinimapStylesheetInputs(html),
    implementation,
    installer,
    layouts,
    pageName,
  );
  const request = {
    version: 1,
    key,
    implementation,
    installer,
    stylesheet: digest(css),
    layouts,
    pageName,
    assetBase,
    loader: external,
    exactPage:
      cssUsesNavigationBindings(css) ||
      [...source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/giu)].some((row) =>
        cssUsesNavigationBindings(row[1]),
      ),
  };
  const wire = JSON.stringify(request).replaceAll("<", "\\u003c");
  const marker = '<script type="application/json" id="reading-native-demand">' + wire + "</script>";
  const loader = external ? nativeMinimapLoader(request) : "";
  const at = html.lastIndexOf("</body>");
  if (at < 0) throw Error("native minimap demand has no page boundary");
  return { html: html.slice(0, at) + marker + loader + html.slice(at), request };
}
/** Publish optional native data when its classic script arrives. Earlier
 * parser deliveries can install initial slots; the live reader adopts a late
 * atlas without keeping basic reading behind that network request. */
function installNativeMinimap(value, installGeometry) {
  const marker = document.getElementById("reading-native-demand");
  const request = marker && JSON.parse(marker.textContent || "{}");
  if (!request || request.version !== 1 || request.key !== value.key)
    throw Error("native minimap product differs from page demand");
  // An accepted editor patch retires this captured page's delayed pixels and
  // geometry. Their completion must not overwrite the current native DOM.
  if (marker.dataset.compilerGeneration || document.getElementById("reading-live-layout")) return;
  document.getElementById("reading-layout-seed")?.remove();
  const base = new URL("../", document.currentScript.src).href;
  const escaped = base.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  const append = value.append.replace(
    /<script\b(?=[^>]*\bid=["']reading-live-layout["'])[^>]*>/u,
    (tag) => tag.slice(0, -1) + ' data-resource-base="' + escaped + '">',
  );
  const html = value.prepend + append;
  if (document.readyState === "loading" && !document.currentScript?.async) document.write(html);
  else {
    document.body.insertAdjacentHTML("beforeend", html);
    const geometry = document.getElementById("reading-source-geometry");
    // Initial slots may still participate in the covered first-screen commit.
    // Once reading is visible, the live adapter adopts only verified geometry
    // while preserving its current text anchor.
    if (geometry && document.documentElement.classList.contains("is-booting"))
      installGeometry(JSON.parse(geometry.textContent));
    for (const image of document.querySelectorAll("[data-native-fit-image]"))
      if (matchMedia(image.dataset.nativeFitMedia).matches)
        image.decode().then(
          () => (image.dataset.nativeFitDecoded = "1"),
          () => {},
        );
  }
  dispatchEvent(new Event("airi:native-minimap-ready"));
}
export const nativeMinimapInstallerKey = keyOf(
  "native-minimap-installer/1",
  installNativeMinimap.toString(),
  installSourceGeometry.toString(),
  nativeMinimapSidecar.toString(),
  nativeMinimapProjectionKey,
);
export function nativeMinimapSidecar(key, product) {
  if (!hash(key) || typeof product?.append !== "string" || typeof product.prepend !== "string")
    throw Error("invalid native minimap sidecar");
  product = projectNativeMinimapProduct(product);
  return (
    "(" +
    installNativeMinimap.toString() +
    ")(" +
    JSON.stringify({ key, ...product }).replaceAll("<", "\\u003c") +
    "," +
    installSourceGeometry.toString() +
    ");\n"
  );
}

export function verifyNativeMinimapRequest(html, css, request = nativeMinimapRequest(html)) {
  if (!request) throw Error("missing native minimap demand");
  if (request.installer !== nativeMinimapInstallerKey)
    throw Error("native minimap installer differs from accepted demand");
  const original = html.replace(pattern, "");
  const current = attachNativeMinimapRequest({
    html: original,
    css,
    implementation: request.implementation,
    layouts: request.layouts,
    pageName: request.pageName,
    assetBase: request.assetBase,
    external: request.loader,
    installer: request.installer,
  }).request;
  if (
    current?.key !== request.key ||
    current.stylesheet !== request.stylesheet ||
    current.exactPage !== request.exactPage
  )
    throw Error("native minimap inputs differ from accepted page demand");
  return current;
}

export function nativeMinimapLoader(request) {
  if (
    !hash(request?.key) ||
    typeof request.assetBase !== "string" ||
    !/^(?:\.\.\/)*$/u.test(request.assetBase)
  )
    throw Error("invalid native minimap loader");
  return `<script async src="${request.assetBase}${nativeMinimapLoaderFile(request)}" data-native-minimap-product="${request.key}" onerror="this.dataset.pending='true'"></script>`;
}

export function nativeMinimapStylesheetInputs(html) {
  const result = [];
  for (const [tag] of html.matchAll(/<link\b(?:"[^"]*"|'[^']*'|[^'">])*>/giu)) {
    const attrs = new Map();
    for (const match of tag
      .slice(5, -1)
      .matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu))
      attrs.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
    if (attrs.get("rel")?.toLowerCase() !== "stylesheet") continue;
    const hash = /(?:^|\/)([a-f0-9]{64})\.css(?:$|[?#])/u.exec(attrs.get("href") ?? "")?.[1];
    if (!hash) throw Error("Native minimap requires a declared stylesheet content address");
    attrs.set("href", hash + ".css");
    result.push([...attrs].sort(([a], [b]) => a.localeCompare(b)));
  }
  return result;
}

export function nativeMinimapLoaderFile(request) {
  if (!hash(request?.key)) throw Error("invalid native minimap loader identity");
  return "reading-map/native-" + request.key + ".js";
}
