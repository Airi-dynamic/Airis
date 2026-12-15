import { gzipSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import postcss from "postcss";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { encodeInlinePayload } from "../../../render/content/inline-payload.mjs";
import { readerCompanions } from "../../../scripts/page/browser/reader-companions.mjs";
import {
  sharedResourcePattern,
  liveReaderStylePattern,
  readerStyleEntryPattern,
} from "./reader-resource-paths.mjs";

export {
  sharedResourcePattern,
  liveReaderStylePattern,
  readerStyleEntryPattern,
  readerStyleBodyPattern,
} from "./reader-resource-paths.mjs";
export const resourceWrappers = {
  css: ["<style>", "</style>"],
  clientJS: ["<script>", "</script>"],
  diagramJS: ['<script type="application/airi-diagram-runtime" data-diagram-runtime>', "</script>"],
};

/** One immutable producer per resource, shared by every collection. The caller
 * owns the resulting output manifest; page workers receive only short names. */
export async function saveSharedResources(
  store,
  assets,
  names = [
    ...Object.keys(resourceWrappers),
    ...Object.keys(readerCompanions).filter((name) => assets[name] !== undefined),
  ],
  { liveReaderStyle = false } = {},
) {
  const files = {},
    outputs = { ...(assets.fontOutputs ?? {}) };
  for (const [file, hash] of Object.entries(outputs)) {
    if (
      !/^_assets\/[a-f0-9]{64}\.(woff2|txt|bin)$/.test(file) ||
      file !== `_assets/${hash}.${file.split(".").at(-1)}`
    )
      throw Error("invalid shared font resource");
  }
  // Keep the shared font closure in one immutable control object, rather than
  // copying every subset into every page's delivery descriptor. Licenses are
  // export outputs, not browser preparation dependencies.
  const fontResources = Object.fromEntries(
    Object.entries(outputs)
      .filter(([file]) => /\.(?:woff2|bin)$/u.test(file))
      .map(([file, hash]) => [path.posix.basename(file), hash]),
  );
  if (Object.keys(fontResources).length) {
    const hash = await store.put(JSON.stringify({ version: 1, resources: fontResources }));
    files.fonts = `_assets/${hash}.bin`;
    outputs[files.fonts] = hash;
  }
  for (const name of names) {
    if (!Object.hasOwn(resourceWrappers, name) && !Object.hasOwn(readerCompanions, name))
      throw Error(`unknown shared resource: ${name}`);
    if (typeof assets[name] !== "string") throw Error(`missing shared resource: ${name}`);
    if (name === "css" && liveReaderStyle) continue;
    // The live document gateway can discard Content-Encoding. Pack the
    // entry before addressing it, so the digest always names the delivered
    // bytes. Static hosts (including Blog) retain native HTTP compression.
    const body =
      name === "clientJS" && liveReaderStyle ? await packedReaderEntry(assets[name]) : assets[name];
    const hash = await store.put(body);
    const relative = `_assets/${hash}.${name === "css" ? "css" : "js"}`;
    files[name] = relative;
    outputs[relative] = hash;
  }
  const readerStyles = {};
  if (liveReaderStyle) {
    // A retained page keeps the stylesheet that goes with its reader and fonts.
    files.css = `_assets/reader-style-entry-${keyOf("live-reader-style/2", files)}.js`;
    Object.assign(readerStyles, await saveLiveReaderStyle(store, files.css, assets.css));
  }
  return { files, outputs, readerStyles };
}

export function liveReaderStyleScript(css, value = JSON.stringify(css)) {
  // The native mirror reads this same style element. Resolve URL references at
  // the script's location just as a linked stylesheet would.
  return String.raw`(() => {
  const source = document.currentScript;
  const style = document.createElement("style");
  style.dataset.readingStylesheet = ${JSON.stringify(digest(css))};
  style.textContent = ${value}.replace(/url\(\s*(["']?)([^)"']+)\1\s*\)/g, (token, _quote, url) => {
    if (/^(?:data:|blob:|#)/i.test(url)) return token;
    try {
      return "url(" + JSON.stringify(new URL(url, source.dataset.readerStyleBase || source.src).href) + ")";
    } catch {
      return token;
    }
  });
  source.replaceWith(style);
})();
`;
}

// Both resources run synchronously, before their script's load event. Reuse
// the checked wire codec, including its length and CRC checks, on file: too.
async function bundleDecoder(source) {
  const result = await build({
    stdin: {
      contents: 'import { decodeInlinePayload } from "./inline-payload.mjs";\n' + source,
      resolveDir: fileURLToPath(new URL("../../../src/shared/wire/", import.meta.url)),
    },
    bundle: true,
    minify: true,
    target: "es2019",
    write: false,
  });
  return result.outputFiles[0].text;
}

async function packedReaderStyle(css) {
  return bundleDecoder(liveReaderStyleScript(css, `decodeInlinePayload(${encodeInlinePayload(css)})`));
}

async function packedReaderEntry(source) {
  const payload = encodeInlinePayload(source);
  if (!payload.startsWith("{")) return source;
  // Keep the external script in place for boot recovery. Its synchronous
  // child uses the same nonce and resolves companions next to that script.
  const packed = await bundleDecoder(`
    const entry = document.currentScript;
    const script = document.createElement("script");
    script.nonce = entry.nonce;
    script.dataset.readerEntryBase = entry.src;
    script.textContent = decodeInlinePayload(${payload});
    try { entry.after(script); } finally { script.remove(); }
  `);
  return Buffer.byteLength(packed) < Buffer.byteLength(source) ? packed : source;
}

// The entry runs in <head>, but its immutable child loads asynchronously.
// Paint the real boot terminal during that request, including its mobile
// and reduced-motion rules. Use the frozen stylesheet, not a second theme.
function bootStyles(css) {
  const terminal =
    /^(?:\.terminal-|\.boot-|#boot-|html\.(?:is-booting|boot-failed)|\.system-mark|\.header-(?:channel|clock)|\.terminal-ascii|\.prompt-)/u;
  const select = (parent) =>
    parent.nodes
      .map((node) => {
        if (node.type === "rule" && terminal.test(node.selector)) return node.toString();
        if (node.type !== "atrule") return "";
        if (node.name === "keyframes" && node.params === "boot-cursor") return node.toString();
        if (node.name !== "media" || !node.nodes) return "";
        const nested = select(node);
        return nested ? `@media ${node.params}{${nested}}` : "";
      })
      .join("");
  return (
    "html.is-booting{background:#080b0c;--layer-boot:2147483645}html.is-booting body{visibility:hidden;margin:0} .boot-screen,.boot-screen *{box-sizing:border-box}" +
    select(postcss.parse(css))
  );
}

/** A stylesheet-only release can keep every existing HTML reference. The
 * checked entry changes, while the stylesheet bytes have an immutable URL. */
export async function saveLiveReaderStyle(store, binding, css) {
  // Previously published clients expect the legacy script to install CSS
  // synchronously. Keep that contract when updating their existing binding.
  if (!readerStyleEntryPattern.test(binding))
    return { [binding]: await store.put(liveReaderStyleScript(css)) };
  const body = await store.put(await packedReaderStyle(css));
  const name = binding.slice(0, -3);
  const file = `${name}/${body}.js`;
  const relative = file.slice("_assets/".length);
  const loader = `(() => {
    const source = document.currentScript;
    const boot = document.createElement("style");
    boot.nonce = source.nonce;
    boot.textContent = ${JSON.stringify(bootStyles(css))};
    source.before(boot);
    const sheet = document.createElement("script");
    sheet.fetchPriority = "high";
    sheet.src = new URL(${JSON.stringify(relative)}, source.src).href;
    sheet.dataset.readerStyleBase = source.src;
    window.airiReaderStyleReady = new Promise((resolve) => {
      sheet.onload = () => {
        if (!sheet.isConnected) boot.remove();
        resolve(!sheet.isConnected);
      };
      sheet.onerror = () => { sheet.remove(); resolve(false); };
    });
    source.after(sheet);
  })();`;
  return { [binding]: await store.put(loader), [file]: body };
}

export function sharedResourceTags(files, pageRelative) {
  if (
    !pageRelative ||
    path.posix.isAbsolute(pageRelative) ||
    pageRelative.includes("\\") ||
    pageRelative.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw Error("unsafe resource page path");
  const urls = {};
  const liveReaderStyle = liveReaderStylePattern.test(files.css);
  for (const name of Object.keys(resourceWrappers)) {
    if (!(name === "css" && liveReaderStyle) && !sharedResourcePattern.test(files[name]))
      throw Error(`invalid shared resource: ${name}`);
    urls[name] = path.posix.relative(path.posix.dirname(pageRelative), files[name]);
  }
  let companionAttributes = "";
  for (const [name, { attribute }] of Object.entries(readerCompanions)) {
    if (!files[name]) continue;
    if (!sharedResourcePattern.test(files[name])) throw Error(`invalid shared resource: ${name}`);
    const relative = path.posix.relative(path.posix.dirname(pageRelative), files[name]);
    companionAttributes += ` ${attribute}="${relative}"`;
  }
  // Generated paths contain only safe ASCII. Classic scripts intentionally
  // work under file://, unlike module scripts or fetch-based JS loaders.
  return {
    css: liveReaderStyle
      ? `<script src="${urls.css}"></script>`
      : `<link rel="stylesheet" href="${urls.css}">`,
    clientJS: `<script src="${urls.clientJS}"${companionAttributes}></script>`,
    diagramJS: `<script type="application/airi-diagram-runtime" data-diagram-runtime data-runtime-src="${urls.diagramJS}"></script>`,
  };
}

/** Native preview/seed renderers have no stylesheet URL base. Embed only this
 * sheet's fixed font references in their existing self-contained CSS payload.
 * Shared pages themselves retain external Unicode subsets and lazy requests. */
export async function inlineSharedReaderFonts(store, css) {
  const names = [
    ...new Set([...css.matchAll(/url\(["']?([a-f0-9]{64})\.woff2["']?\)/gu)].map((match) => match[1])),
  ];
  if (!names.length) return css;
  const fonts = new Map();
  for (const hash of names) {
    const bytes = await store.get(hash);
    if (!bytes) throw Error(`Missing reader font for native rendering: ${hash}`);
    fonts.set(hash, `url("data:font/woff2;base64,${bytes.toString("base64")}")`);
  }
  return css.replace(/url\(["']?([a-f0-9]{64})\.woff2["']?\)/gu, (_, hash) => fonts.get(hash));
}

/** Preserve original declarations for native Shadow DOM layouts on file:// too. */
export function rawReaderCssTag(css) {
  return (
    '<script type="application/json" id="reading-live-css">' +
    JSON.stringify({ encoding: "gzip-base64", data: gzipSync(Buffer.from(css)).toString("base64") }) +
    "</script>"
  );
}

/** Lightweight final-page input for native mirrors. It performs no layout,
 * browser launch or raster production, for cached and standalone entrypoints. */
export function attachNativeReaderStyles(html, css) {
  if (!html.includes("reading-map-manifest")) return html;
  html = html.replace(/<html(?![^>]*data-native-minimap)\b/u, '<html data-native-minimap="4"');
  if (!html.includes('id="reading-live-css"')) {
    const at = html.lastIndexOf("</body>");
    if (at < 0) throw Error("Native reader styles need a page body boundary");
    html = html.slice(0, at) + rawReaderCssTag(css) + html.slice(at);
  }
  return html;
}
