import { readingPageBootstrap } from "./reading-page-bootstrap.mjs";
export { readingPageBootstrap };
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import puppeteer from "puppeteer";
import { ensureChrome } from "../../platform/browser.mjs";
import { unwrapPayload, wrapPayload } from "../../scripts/page/payload-script.mjs";
import { buildDiagramRuntime } from "../../scripts/page/browser/diagram-runtime-bundle.mjs";
import { settleReadingPaint, readingStripOverlap } from "./reading-capture-paint.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** Real Chromium screenshots of consecutive bounded windows. The DOM and its
 * native layout remain the coordinate source; tiles never reconstruct margins. */
export async function captureReadingPage({
  html,
  css,
  session,
  viewportWidth = 1440,
  viewportHeight = 900,
  scrollbars = "hidden",
  theme = "dark",
  fontScale = 1,
  presentation = { globalSearch: "absent" },
  emit,
  continuousPixels = false,
  separateViewportLayers = false,
  windowSkeleton = false,
  dpr = 1,
  stripHeight = 2048,
  diagnosticStripLimit = 0,
  onProgress = () => {},
  onCheckpoint = async () => {},
  onSeamError = async () => {},
  resumeCheckpoint,
  initialGeometry,
  signal,
}) {
  // Checkpoints retain the exact executable snapshot, not just its hash. A
  // later build in another session must not silently change a resumed capture.
  signal?.throwIfAborted();
  if (!Number.isFinite(dpr) || dpr < 1 || dpr > 4) throw Error("Unsupported screenshot DPR");
  // The capture never executes reader/search/navigation scripts. Their bundle
  // hashes must not invalidate expensive page pixels after an interaction fix.
  const cleaned = html
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script>/giu, (all, attrs) =>
      /type=["']application\/json|data-window-content/iu.test(attrs) ? all : "",
    )
    .replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/giu, "");
  const frozen = resumeCheckpoint?.executables;
  async function executable(digest, build) {
    if (!digest) return build();
    const bytes = await session.store.get(digest);
    if (!bytes || hash(bytes) !== digest) throw Error("Screenshot executable snapshot missing or corrupt");
    return bytes.toString("utf8");
  }
  const runtime = await executable(frozen?.runtime, readingPageBootstrap),
    diagram = await executable(frozen?.diagram, buildDiagramRuntime);
  const executables = {
    runtime: await session.store.put(Buffer.from(runtime)),
    diagram: await session.store.put(Buffer.from(diagram)),
  };
  const browser = await puppeteer.launch({
    executablePath: await ensureChrome(),
    headless: true,
    args: ["--no-sandbox"],
    ignoreDefaultArgs: scrollbars === "native" ? ["--hide-scrollbars"] : [],
  });
  const abort = () => {
    void browser.close().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const version = await browser.version();
    const identity = {
      overlapProtocol: 2,
      renderer: separateViewportLayers
        ? "continuous-chromium/15"
        : continuousPixels
          ? "continuous-chromium/7"
          : "continuous-chromium/6",
      html: hash(cleaned),
      css: hash(css),
      runtime: hash(runtime + diagram),
      viewportWidth,
      viewportHeight,
      scrollbars,
      theme,
      fontScale,
      presentation,
      stripHeight,
      diagnosticStripLimit,
      browser: version,
      ...(windowSkeleton ? { windowSkeleton: true } : {}),
      ...(initialGeometry ? { seed: hash(JSON.stringify(initialGeometry)) } : {}),
      ...(dpr === 1 ? {} : { dpr }),
    };
    const checkpointKey = hash(JSON.stringify(identity));
    if (resumeCheckpoint && resumeCheckpoint.key !== checkpointKey)
      throw Error("Screenshot checkpoint belongs to another source or layout");
    const cached = await session.node(
      "reading-page-screenshots",
      1,
      identity,
      [],
      async () => {
        const page = await browser.newPage();
        await page.setViewport({ width: viewportWidth, height: viewportHeight, deviceScaleFactor: dpr });
        const failures = [];
        await page.setRequestInterception(true);
        page.on("request", async (request) => {
          try {
            const url = request.url();
            if (url.endsWith("/favicon.ico")) {
              await request.respond({ status: 204 });
              return;
            }
            if (request.isNavigationRequest() && url === "https://reading-render.invalid/") {
              await request.respond({
                status: 200,
                contentType: "text/html",
                body: "<!doctype html><html><head></head><body></body></html>",
              });
              return;
            }
            if (/^(data|blob|about):/.test(url)) {
              await request.continue();
              return;
            }
            const digest = /\/([a-f0-9]{64})(?:\.[\w]+)?(?:[?#].*)?$/.exec(url)?.[1];
            const bytes = digest ? await session.store.get(digest) : null;
            if (!bytes) {
              failures.push(url);
              await request.abort();
              return;
            }
            if (url.includes("/shard/") || url.includes("/json/")) {
              await request.respond({
                status: 200,
                headers: { "access-control-allow-origin": "*" },
                contentType: "text/html",
                body: gunzipSync(unwrapPayload(bytes)).toString("utf8"),
              });
              return;
            }
            await request.respond({
              status: 200,
              headers: { "access-control-allow-origin": "*" },
              body: bytes,
            });
          } catch (error) {
            failures.push(String(error));
            await request.abort().catch(() => {});
          }
        });
        await page.goto("https://reading-render.invalid/", { waitUntil: "domcontentloaded" });
        await page.setContent(
          cleaned.replace(/<head([^>]*)>/iu, '<head$1><base href="https://reading-render.invalid/">'),
          { waitUntil: "domcontentloaded" },
        );
        await page.addStyleTag({ content: css });
        await page.addStyleTag({
          content:
            '[data-reading-render-sandbox],[data-reading-render-sandbox] *{content-visibility:visible!important}html{scroll-behavior:auto!important}*{animation:none!important;transition:none!important;caret-color:transparent!important}#topbar,#pane-left,#pane-right,#reading-map,.cv-overlay,#reticle,#loader{visibility:hidden!important}.boot-screen{display:none!important}.content [style*="sticky"],.ctx-toolbar{position:static!important}',
        });
        await page.evaluate(
          ({ theme, fontScale, presentation }) => {
            window.__airiReadingStaticCapture = true;
            document.documentElement.dataset.readerGlobalSearch = presentation.globalSearch;
            document.documentElement.dataset.theme = theme;
            document.documentElement.classList.add("boot-ready");
            document.documentElement.classList.toggle("code-dark", theme === "dark");
            document.documentElement.classList.toggle("code-light", theme === "light");
            document.documentElement.style.setProperty("--font-scale", fontScale);
            document.documentElement.style.overflow = "auto";
            if (!document.querySelector(".content")) throw Error("No article for reading screenshot");
            for (const id of ["pane-left", "pane-right"]) document.getElementById(id)?.replaceChildren();
            document.querySelector(".boot-screen")?.remove();
          },
          { theme, fontScale, presentation },
        );
        await page.evaluate((enabled) => (window.__airiReadingWindowSkeleton = enabled), windowSkeleton);
        await page.addScriptTag({ content: diagram });
        await page.addScriptTag({ content: runtime });
        const layers = separateViewportLayers
          ? await page.evaluate(() => ({
              flow: "transparent",
              background: getComputedStyle(document.getElementById("content-wrap") ?? document.body)
                .backgroundColor,
              viewport: "separate",
            }))
          : undefined;
        if (separateViewportLayers)
          await page.addStyleTag({
            content:
              "html,body,#content-wrap{background:transparent!important}.mascot-backdrop,.wrap-deco{visibility:hidden!important}",
          });
        const anchors = new Map((resumeCheckpoint?.anchors ?? []).map((row) => [row[0], row])),
          levels = [resumeCheckpoint?.tiles ?? []];
        let from = resumeCheckpoint?.from ?? 0,
          geometry,
          peakMounted = resumeCheckpoint?.peakMounted ?? 0,
          samplingWidth = resumeCheckpoint?.samplingWidth ?? 0,
          previousOverlap = resumeCheckpoint?.overlap
            ? Array.from(Buffer.from(resumeCheckpoint.overlap, "base64"))
            : null;
        const overlap = 8;
        if (resumeCheckpoint) {
          for (const tile of levels[0])
            if (!(await session.store.get(tile.digest))) throw Error("Screenshot checkpoint tile missing");
          await page.evaluate((seed) => window.restoreReadingCapture(seed), resumeCheckpoint.geometry);
        }

        if (initialGeometry && !resumeCheckpoint)
          await page.evaluate((seed) => window.restoreReadingCapture(seed), initialGeometry);
        if (!resumeCheckpoint) {
          // Pixel coordinates are published only after every flow box has been
          // calibrated. Rendering while estimates are still changing creates seams.
          let scan = 0,
            lastPending = Infinity;
          while (true) {
            signal?.throwIfAborted();
            const measured = await page.evaluate(
              (from, height) => window.prepareReadingStrip(from, height, { measureOnly: true }),
              scan,
              stripHeight,
            );
            peakMounted = Math.max(peakMounted, measured.mounted);
            if (scan === 0 || scan % (stripHeight * 50) === 0)
              onProgress({ phase: "layout", from: scan, total: measured.total });
            if (scan + stripHeight >= measured.total) {
              const remaining = measured.pendingResidentRoots ?? 0;
              if (!remaining) break;
              if (remaining >= lastPending) throw Error("Unmeasured resident groups: " + remaining);
              lastPending = remaining;
              scan = 0;
              continue;
            }
            scan += stripHeight;
          }
        }
        const save = async (value) => {
          const bytes = wrapPayload(gzipSync(Buffer.from(JSON.stringify(value)), { level: 6, mtime: 0 })),
            digest = await session.store.put(bytes);
          return { digest, file: "reading-map/" + digest + ".bin" };
        };
        while (true) {
          signal?.throwIfAborted();
          try {
            geometry = await page.evaluate(
              (from, height) => window.prepareReadingStrip(from, height),
              from,
              stripHeight,
            );
          } catch (error) {
            throw new Error(
              "Reading strip " + from + ": " + error.message + "; resources=" + failures.slice(-8).join(", "),
              { cause: error },
            );
          }
          if (
            geometry.viewport &&
            (geometry.viewport.width !== viewportWidth ||
              geometry.viewport.height !== viewportHeight ||
              geometry.viewport.dpr !== dpr)
          )
            throw Error("Screenshot viewport changed during capture: " + JSON.stringify(geometry.viewport));
          if (from >= geometry.total) break;
          if (!samplingWidth)
            samplingWidth =
              separateViewportLayers && geometry.mapWidth > 0 && geometry.mapWidth <= 512
                ? 2 ** Math.ceil(Math.log2(Math.max(1, geometry.mapWidth * dpr)))
                : 256;
          const height = Math.min(stripHeight, geometry.total - from);
          peakMounted = Math.max(peakMounted, geometry.mounted);
          geometry.anchors.forEach((row) => anchors.set(row[0], row));
          const before = Math.min(overlap, from),
            after = Math.min(overlap, Math.max(0, geometry.total - from - height));
          const overlapCrop = readingStripOverlap({ height, before, after, overlap });
          const capturedPaint = await settleReadingPaint({
            previous: previousOverlap,
            capture: async () => {
              const png = await page.screenshot({
                type: "png",
                omitBackground: separateViewportLayers,
                captureBeyondViewport: true,
                clip: {
                  x: geometry.left,
                  y: geometry.top + from - before,
                  width: geometry.width,
                  height: height + before + after,
                },
              });
              const rendered = await page.evaluate(
                async (
                  data,
                  width,
                  height,
                  before,
                  after,
                  from,
                  continuousPixels,
                  samplingWidth,
                  overlapCrop,
                ) => {
                  const source = new Image();
                  source.src = "data:image/png;base64," + data;
                  await source.decode();
                  const density = source.width / width;
                  const exact = new OffscreenCanvas(source.width, source.height),
                    pixels = exact.getContext("2d");
                  pixels.drawImage(source, 0, 0);
                  const sample = (box) =>
                    box
                      ? [
                          ...pixels.getImageData(
                            0,
                            Math.round(box.top * density),
                            source.width,
                            Math.round(box.height * density),
                          ).data,
                        ]
                      : null;
                  const first = sample(overlapCrop.first),
                    last = sample(overlapCrop.last);
                  const scale = samplingWidth / width,
                    pixelTop = Math.round(from * scale),
                    pixelEnd = Math.round((from + height) * scale);
                  const canvas = new OffscreenCanvas(
                    samplingWidth,
                    Math.max(1, continuousPixels ? pixelEnd - pixelTop : Math.ceil(height * scale)),
                  );
                  const context = canvas.getContext("2d");
                  context.imageSmoothingQuality = "high";
                  if (continuousPixels)
                    context.drawImage(
                      source,
                      0,
                      (from - before) * scale - pixelTop,
                      samplingWidth,
                      (source.height * scale) / density,
                    );
                  else
                    context.drawImage(
                      source,
                      0,
                      before * density,
                      source.width,
                      height * density,
                      0,
                      0,
                      canvas.width,
                      canvas.height,
                    );
                  const blob = await canvas.convertToBlob({ type: "image/png" });
                  const image = await new Promise((r) => {
                    const f = new FileReader();
                    f.onload = () => r(f.result);
                    f.readAsDataURL(blob);
                  });
                  return {
                    image,
                    first,
                    last,
                    ...(continuousPixels
                      ? { pixelTop, pixelHeight: canvas.height, sampleWidth: samplingWidth }
                      : {}),
                  };
                },
                Buffer.from(png).toString("base64"),
                geometry.width,
                height,
                before,
                after,
                from,
                continuousPixels,
                samplingWidth,
                overlapCrop,
              );
              return { png, rendered };
            },
            settle: async (attempt, difference) => {
              signal?.throwIfAborted();
              await page.evaluate(
                () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
              );
              const box = await page.evaluate(() => {
                const r = document.querySelector(".content").getBoundingClientRect();
                return { left: r.left, top: r.top + scrollY, width: r.width, total: r.height };
              });
              for (const key of ["left", "top", "width", "total"])
                if (Math.abs(box[key] - geometry[key]) > 1 / 64)
                  throw Error("Reading geometry changed during repaint at " + from + " (" + key + ")");
              onProgress({ phase: "paint-retry", from, total: geometry.total, attempt, difference });
            },
          });
          const { png, rendered } = capturedPaint;
          if (!capturedPaint.matched) {
            const difference = capturedPaint.differences.at(-1);
            {
              const seam = {
                from,
                difference,
                width: geometry.width,
                previous: Buffer.from(previousOverlap),
                next: Buffer.from(rendered.first),
                png: Buffer.from(png),
                context: await page.evaluate(() =>
                  [
                    ...document.elementsFromPoint(
                      document.querySelector(".content").getBoundingClientRect().left + 400,
                      64,
                    ),
                  ].map((e) => ({
                    tag: e.tagName,
                    cls: e.className,
                    id: e.id,
                    position: getComputedStyle(e).position,
                    top: e.getBoundingClientRect().top,
                    height: e.getBoundingClientRect().height,
                    text: e.textContent.slice(0, 200),
                  })),
                ),
              };
              // Retain the failed native pixels and exact inputs, so a giant page does
              // not need another full compile merely to inspect a sixteen-pixel seam.
              let diagnostic;
              try {
                const refs = {};
                for (const [name, bytes] of Object.entries({
                  html: Buffer.from(cleaned),
                  css: Buffer.from(css),
                  previous: seam.previous,
                  next: seam.next,
                  png: seam.png,
                }))
                  refs[name] = await session.store.put(bytes);
                const record = {
                  version: 1,
                  key: checkpointKey,
                  identity,
                  executables,
                  from,
                  difference,
                  width: geometry.width,
                  samplingWidth,
                  geometry,
                  paintDifferences: capturedPaint.differences,
                  context: seam.context,
                  refs,
                };
                diagnostic = await session.store.put(Buffer.from(JSON.stringify(record)));
              } catch (error) {
                diagnostic = "unavailable: " + error.message;
              }
              await onSeamError({ ...seam, diagnostic });
              throw Error(
                "Reading screenshot seam differs at " +
                  from +
                  " (" +
                  difference +
                  " channels); diagnostic=" +
                  diagnostic +
                  "; cache=" +
                  session.root,
              );
            }
          }
          previousOverlap = rendered.last;
          const image = rendered.image;
          levels[0].push({
            ...(await save({ image })),
            top: from,
            height,
            ...(continuousPixels
              ? {
                  pixelTop: rendered.pixelTop,
                  pixelHeight: rendered.pixelHeight,
                  sampleWidth: rendered.sampleWidth,
                }
              : {}),
          });
          from += height;
          if (levels[0].length === 1 || levels[0].length % 25 === 0)
            onProgress({
              strips: levels[0].length,
              from,
              total: geometry.total,
              peakMounted,
              tile: levels[0].at(-1),
            });
          if (levels[0].length % 25 === 0)
            await onCheckpoint({
              key: checkpointKey,
              identity,
              executables,
              from,
              peakMounted,
              samplingWidth,
              tiles: levels[0],
              anchors: [...anchors.values()],
              geometry: {
                shards: geometry.shards,
                headings: geometry.headings,
                components: geometry.components,
                residents: geometry.residents,
              },
              overlap: previousOverlap ? Buffer.from(previousOverlap).toString("base64") : null,
            });
          if (diagnosticStripLimit && levels[0].length >= diagnosticStripLimit) break;
        }
        // Each parent represents twice the continuous source height, not one equal
        // cell per semantic block. Adjacent tiles share one sampling scale.
        let factor = 1;
        while (!continuousPixels && levels.at(-1).length > 1) {
          const children = levels.at(-1),
            parents = [];
          factor *= 2;
          for (let i = 0; i < children.length; i += 2) {
            const pair = children.slice(i, i + 2),
              images = [];
            for (const tile of pair)
              images.push(JSON.parse(gunzipSync(unwrapPayload(await session.store.get(tile.digest)))).image);
            const height = pair.reduce((sum, t) => sum + t.height, 0);
            const image = await page.evaluate(
              async (images, heights, width, height, factor) => {
                const canvas = new OffscreenCanvas(
                    256,
                    Math.max(1, Math.ceil((height * 256) / width / factor)),
                  ),
                  ctx = canvas.getContext("2d");
                let top = 0;
                for (let n = 0; n < images.length; n++) {
                  const image = new Image();
                  image.src = images[n];
                  await image.decode();
                  ctx.drawImage(
                    image,
                    0,
                    (top * 256) / width / factor,
                    256,
                    (heights[n] * 256) / width / factor,
                  );
                  top += heights[n];
                }
                const blob = await canvas.convertToBlob({ type: "image/png" });
                return await new Promise((r) => {
                  const f = new FileReader();
                  f.onload = () => r(f.result);
                  f.readAsDataURL(blob);
                });
              },
              images,
              pair.map((t) => t.height),
              geometry.width,
              height,
              factor,
            );
            parents.push({ ...(await save({ image })), top: pair[0].top, height });
          }
          levels.push(parents);
        }
        if (failures.length)
          throw Error(
            "Reading screenshot unresolved resources: " + [...new Set(failures)].slice(0, 8).join(", "),
          );
        await page.close();
        return {
          identity,
          executables,
          ...(layers ? { layers } : {}),
          complete: from >= geometry.total,
          profile: {
            ...geometry.componentScales,
            viewportWidth,
            viewportHeight,
            scrollbars,
            dpr,
            sampleWidth: samplingWidth,
            width: geometry.width,
            fontScale,
            theme,
            presentation,
            fontSignature: geometry.fontSignature,
          },
          total: from,
          levels,
          anchors: [...anchors.values()].sort((a, b) => a[1] - b[1]),
          peakMounted,
          components: geometry.components,
          residents: geometry.residents,
          shards: geometry.shards,
          headings: geometry.headings,
        };
      },
      {
        restore: async (value) => {
          for (const level of value.levels ?? [])
            for (const tile of level) if (!(await session.store.get(tile.digest))) return false;
          return true;
        },
      },
    );
    signal?.throwIfAborted();
    for (const level of cached.value.levels)
      for (const tile of level) await emit(await session.store.get(tile.digest), tile.digest);
    return cached.value;
  } finally {
    signal?.removeEventListener("abort", abort);
    await browser.close();
  }
}
