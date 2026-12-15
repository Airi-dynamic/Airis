/** Default presentation pre-generation. The browser runs only the bounded
 * renderer, never the reader application or its source/shard/search services. */
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";
import { ensureChrome } from "../../platform/browser.mjs";
import { buildDiagramRuntime } from "../../scripts/page/browser/diagram-runtime-bundle.mjs";

let runtime, renderingKey;
async function nativeRenderingKey() {
  return (renderingKey ??= Promise.all([rendererRuntime(), buildDiagramRuntime()]).then((parts) =>
    createHash("sha256").update("reading-native-raster/2").update(parts[0]).update(parts[1]).digest("hex"),
  ));
}
async function rendererRuntime() {
  return (runtime ??= build({
    stdin: {
      contents: `import {renderReadingFragment} from './src/client/reading/windows/reading-render-fragment';
      import {rasterReadingNativeScene} from './src/client/reading/windows/reading-render-native';
      globalThis.renderSeed = async (resource,profile) => {
        document.documentElement.dataset.theme = profile.theme;
        document.documentElement.classList.toggle('code-dark',profile.theme==='dark');
        document.documentElement.classList.toggle('code-light',profile.theme==='light');
        const result = await renderReadingFragment(resource,profile,new AbortController().signal);
        const totalHeight=result.height;
        const tiles=[];
        const stamp=new OffscreenCanvas(16,32),stampContext=stamp.getContext('2d');
        let top=0;
        for (let offset=0;offset<result.height;offset+=2048) {
          const chunkHeight=Math.min(2048,result.height-offset);
          const levels=[];
          // Decode the native scene once. Lower levels are mipmaps of exactly
          // these pixels, rather than a second independent browser render.
          const bitmap=await rasterReadingNativeScene(result,offset,chunkHeight,256);
          for (const width of [256,32]) {
            const canvas=new OffscreenCanvas(width,Math.max(1,Math.ceil(bitmap.height*width/bitmap.width)));
            canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
            if(width===32)stampContext.drawImage(canvas,0,top/totalHeight*32,16,chunkHeight/totalHeight*32);
            const blob=canvas.convertToBlob ? await canvas.convertToBlob({type:'image/webp',quality:.9}) : await new Promise(r=>canvas.toBlob(r,'image/webp',.9));
            levels.push(await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(blob)}));
          }
          bitmap.close();
          tiles.push({top,height:chunkHeight,levels});top+=chunkHeight;
        }
        const stampBlob=await stamp.convertToBlob({type:'image/png'});
        const overview=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(stampBlob)});
        return {width:result.width,height:result.height,marginBefore:result.marginBefore,marginAfter:result.marginAfter,fontSignature:result.fontSignature,tiles,overview};
      };`,
      resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    write: false,
    minify: true,
  }).then((result) => result.outputFiles[0].text));
}

async function rasterAtlas(stamps, cellHeight) {
  const canvas = new OffscreenCanvas(16, cellHeight * stamps.length),
    context = canvas.getContext("2d");
  for (let i = 0; i < stamps.length; i++) {
    const image = new Image();
    image.src = stamps[i];
    await image.decode();
    context.drawImage(image, 0, i * cellHeight, 16, cellHeight);
    image.src = "";
  }
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

export async function createReadingSeedRenderer(css) {
  const browser = await puppeteer.launch({
    executablePath: await ensureChrome(),
    headless: true,
    args: ["--no-sandbox"],
  });
  let page,
    diagram = false,
    uses = 0;
  const reset = async () => {
    await page?.close();
    page = await browser.newPage();
    await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
    // Font/image references must be supplied by the compiler, not silently fetched
    // from an arbitrary origin during deterministic layout.
    await page.setRequestInterception(true);
    page.on("request", (request) =>
      /^(data|blob|about):/.test(request.url()) ? request.continue() : request.abort(),
    );
    await page.setContent(
      '<!doctype html><html data-page-kind="document" data-appearance="instrument" data-theme="dark" class="code-dark"><head></head><body></body></html>',
    );
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: await rendererRuntime() });
    diagram = false;
    uses = 0;
  };
  await reset();
  return {
    async render(resource, profile) {
      // Release browser image/style caches between bounded batches. They are
      // separate from our closed ImageBitmaps and otherwise grow with a chapter.
      if (uses++ >= 64) await reset();
      if (
        (resource.html.includes("data-diagram") ||
          resource.ancestors?.some((item) => item.attributes.includes("data-diagram"))) &&
        !diagram
      ) {
        await page.addScriptTag({ content: await buildDiagramRuntime() });
        diagram = true;
      }
      return page.evaluate(
        (resource, profile) => globalThis.renderSeed(resource, profile),
        resource,
        profile,
      );
    },
    async atlas(stamps, cellHeight = 32) {
      return page.evaluate(rasterAtlas, stamps, cellHeight);
    },
    async close() {
      await browser.close();
    },
  };
}

/** Explicit service for CAS-backed default tiles. Callers own output transaction
 * and record every emitted resource; no page or output tree is patched here. */
export async function prepareReadingRenderSeed({
  session,
  resource,
  resourceDigest,
  css,
  profile,
  render,
  emit,
  signal,
}) {
  signal?.throwIfAborted();
  const { gzipSync } = await import("node:zlib");
  const { wrapPayload } = await import("../../scripts/page/payload-script.mjs");
  const { digest } = await import("../storage/store.mjs");
  const result = await session.node(
    "reading-render-seed",
    2,
    { resourceDigest, css: digest(css), profile },
    [await nativeRenderingKey()],
    async () => {
      const value = await render(resource, profile),
        tiles = [];
      for (const tile of value.tiles) {
        const bytes = wrapPayload(gzipSync(Buffer.from(JSON.stringify(tile)), { level: 6, mtime: 0 }));
        const body = await session.store.put(bytes);
        tiles.push({ top: tile.top, height: tile.height, body, bytes: bytes.length });
      }
      return {
        version: 1,
        width: value.width,
        height: value.height,
        marginBefore: value.marginBefore,
        marginAfter: value.marginAfter,
        fontSignature: value.fontSignature,
        profile,
        tiles,
        overview: value.overview,
      };
    },
    {
      signal,
      verify: (value) => value?.version === 1 && Array.isArray(value.tiles),
      restore: async (value) => {
        for (const tile of value.tiles) if (!(await session.store.get(tile.body))) return false;
        return true;
      },
    },
  );
  return {
    ...result.value,
    tiles: await Promise.all(
      result.value.tiles.map(async (tile) => ({
        top: tile.top,
        height: tile.height,
        digest: tile.body,
        file: await emit(await session.store.get(tile.body), tile.body),
      })),
    ),
  };
}
