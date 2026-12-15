import { parse } from "parse5";
import { respondNativeResource } from "../browser/minimap-native-resource-response.mjs";
import { capturePageHtml } from "../../reader/reading-capture-html.mjs";
import { minimapStyleDependencies } from "./minimap-style-dependencies.mjs";
import { minimapBlockFontProfile } from "../raster/minimap-font-profile.mjs";
import { minimapCacheInputs } from "../delivery/minimap-cache-inputs.mjs";
import { minimapPlacementProjector } from "./minimap-placement.mjs";
import { createMinimapProofInputs } from "./minimap-proof-inputs.mjs";
import { bindMinimapShards } from "../../../src/shared/minimap/minimap-placement.mjs";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
const compress = promisify(gzip);

export function captureNativeMinimapLayoutInput(html) {
  return { source: capturePageHtml(html, { stylesheets: true }) };
}
/** Delivered stylesheet URLs may retain their original origin. The CAS responder
 * permits anonymous CORS; opt actual links into that mode before loading so
 * capture policy can inspect their real CSSOM. Parse only the generated head,
 * preserving rawtext/comments, body links and existing credential policies. */
function nativeStylesheetCors(html) {
  const closing = /<\/head\s*>/giu;
  let head;
  while (closing.exec(html)) {
    const prefix = parse(html.slice(0, closing.lastIndex), { sourceCodeLocationInfo: true });
    head = prefix.childNodes
      .find((node) => node.tagName === "html")
      ?.childNodes.find((node) => node.tagName === "head");
    // A literal closing tag inside script/style/comment is not the real boundary.
    if (head?.sourceCodeLocation?.endTag) break;
  }
  if (!head?.sourceCodeLocation?.startTag || !head.sourceCodeLocation.endTag) return html;
  const offsets = [];
  for (const link of head.childNodes) {
    const attrs = link.attrs ?? [];
    if (
      link.tagName === "link" &&
      link.sourceCodeLocation?.startTag &&
      attrs.some(
        ({ name, value }) =>
          name === "rel" &&
          value
            .toLowerCase()
            .split(/[\t\n\f\r ]+/u)
            .includes("stylesheet"),
      ) &&
      !attrs.some(({ name }) => name === "crossorigin")
    )
      offsets.push(link.sourceCodeLocation.startTag.startOffset + 5);
  }
  let cursor = 0;
  const parts = [];
  for (const offset of offsets) {
    parts.push(html.slice(cursor, offset), ' crossorigin="anonymous"');
    cursor = offset;
  }
  parts.push(html.slice(cursor));
  return parts.join("");
}
/** Browser source setup and exact native programs, with lifetime supplied by host. */
export async function openNativeMinimapLayoutSurface({
  input,
  css,
  job,
  worker,
  session,
  programs,
  proofAlgorithm,
  layoutAlgorithm,
  version,
  signal,
  abort,
  trackRequest,
  styleContexts,
  logicalProgram,
  onProgress = () => {},
  pageName = "",
}) {
  const { source } = input;
  const { viewportWidth, viewportHeight, contentWidth, dpr, theme, fontScale, codeFontScale, dslFontScale } =
    job;
  signal?.throwIfAborted();
  const page = await worker.newPage();
  page.on("pageerror", (error) => onProgress({ phase: "native-page-error", error: String(error) }));
  await page.setViewport({ width: viewportWidth, height: viewportHeight, deviceScaleFactor: dpr });
  await page.setRequestInterception(true);
  // Native adapters share secure-context APIs and the reader's local CAS.
  // Every capture uses this intercepted document, without a network server
  // or the user's browser profile. Other requests still require authenticated
  // CAS addresses, including documents using the legacy fragment adapter.
  const sourceURL = "http://localhost/airi-native/" + keyOf(source) + "/index.html";
  const setupStyle =
      "<style data-minimap-build-only data-minimap-source-setup>.content{content-visibility:hidden!important;contain-intrinsic-size:0px!important}</style>",
    preparedSource = nativeStylesheetCors(source).replace(
      /<head([^>]*)>/iu,
      '<head$1><base href="' + new URL("./", sourceURL).href + '">' + setupStyle,
    );
  const requestStates = new Map();
  const reportRequest = (state, outcome, extra = {}) =>
    console.error(
      "[minimap:resource] " +
        JSON.stringify({
          page: pageName,
          profile: { theme, viewportWidth, dpr },
          url: state.url,
          stage: state.stage,
          elapsedMs: Math.round(performance.now() - state.started),
          readMs: state.readMs,
          respondMs: state.respondMs,
          packBytes: state.packBytes,
          status: state.status,
          responseBytes: state.responseBytes,
          outcome,
          ...extra,
        }),
    );
  const reportPendingRequests = () => {
    const pending = [...requestStates.values()].filter((state) => performance.now() - state.started >= 1000);
    for (const state of pending.slice(0, 6))
      reportRequest(state, "cancelled-pending", {
        pendingRequests: pending.length,
        cause: String(signal.reason),
      });
  };
  signal.addEventListener("abort", reportPendingRequests, { once: true });
  page.on("close", () => {
    signal.removeEventListener("abort", reportPendingRequests);
    requestStates.clear();
  });
  page.on("requestfinished", (request) => {
    const state = requestStates.get(request);
    if (state && performance.now() - state.started >= 1000) reportRequest(state, "finished");
    requestStates.delete(request);
  });
  page.on("requestfailed", (request) => {
    const state = requestStates.get(request);
    if (state && !signal.aborted) reportRequest(state, "failed", { failure: request.failure()?.errorText });
    requestStates.delete(request);
  });
  page.on("request", (request) => {
    const pending = (async () => {
      const match = /([a-f0-9]{64})\.(bin|css|woff2?|ttf|otf|png|jpe?g|webp|avif|gif|svg)(?:$|[?#])/u.exec(
        request.url(),
      );
      const state = { url: request.url(), started: performance.now(), stage: "intercept" };
      if (match) requestStates.set(request, state);
      try {
        if (request.url() === sourceURL)
          return await request.respond({
            status: 200,
            contentType: "text/html; charset=utf-8",
            body: preparedSource,
          });
        if (/^(data|blob|about):/u.test(request.url())) return await request.continue();
        if (!match) return await request.abort();
        state.stage = "cas-read";
        const readStarted = performance.now();
        const bytes = await session.store.get(match[1]);
        state.readMs = Math.round(performance.now() - readStarted);
        state.packBytes = bytes?.byteLength;
        if (!bytes) throw Error("Native capture resource missing: " + match[1]);
        const type =
          match[2] === "css"
            ? "text/css; charset=utf-8"
            : match[2] === "bin"
              ? "text/javascript"
              : match[2].startsWith("woff")
                ? "font/" + match[2]
                : match[2] === "svg"
                  ? "image/svg+xml"
                  : "application/octet-stream";
        state.stage = "respond";
        const respondStarted = performance.now();
        await respondNativeResource(request, bytes, type, (response) => Object.assign(state, response));
        state.respondMs = Math.round(performance.now() - respondStarted);
        state.stage = "browser-body";
      } catch (error) {
        if (match && !signal.aborted) {
          reportRequest(state, "error", { error: String(error) });
          abort(
            Error(
              `Native resource failed [page=${pageName}; url=${state.url}; stage=${state.stage}]: ${error.message}`,
              { cause: error },
            ),
          );
        }
        await request.abort().catch(() => {});
      }
    })();
    trackRequest(pending);
  });
  // Loading CSS and configuring the profile do not consume source geometry.
  // Keep that large subtree out of layout until all of those writes finish.
  // This stylesheet never enters the native mirror or the author's attributes.
  await page.goto(sourceURL, { waitUntil: "load" });
  if (logicalProgram) onProgress({ phase: "native-logical-source-loaded" });
  await page.evaluate(() => {
    for (const link of document.querySelectorAll("link[rel=stylesheet]")) {
      if (!link.disabled && (!link.media || matchMedia(link.media).matches) && !link.sheet)
        throw Error("Native reader stylesheet failed to load");
    }
  });
  await page.addStyleTag({ content: css });
  const buildOnly = await page.addStyleTag({
    content:
      "\nhtml{overflow:auto!important}*,*::before,*::after,*::marker,*::backdrop{animation:none!important;transition:none!important}.boot-screen,#loader{display:none!important}#topbar,#pane-left,#pane-right,#reading-map,.cv-overlay{visibility:hidden!important}[data-reading-render-sandbox],[data-reading-render-sandbox] *{content-visibility:visible!important}",
  });
  await buildOnly.evaluate((node) => (node.dataset.minimapBuildOnly = ""));
  await page.evaluate(
    ({ theme, fontScale, codeFontScale, dslFontScale, contentWidth }) => {
      const root = document.documentElement;
      root.dataset.theme = theme;
      root.dataset.pageKind = "document";
      root.classList.add("boot-ready");
      root.classList.toggle("code-dark", theme === "dark");
      root.classList.toggle("code-light", theme === "light");
      for (const [key, value] of Object.entries({
        "--font-scale": fontScale,
        "--code-font-scale": codeFontScale,
        "--dsl-font-scale": dslFontScale,
      }))
        root.style.setProperty(key, String(value));
      if (contentWidth !== undefined) {
        const article = document.querySelector(".content");
        article.style.setProperty("width", contentWidth + "px", "important");
        article.style.setProperty("max-width", "none", "important");
      }
    },
    { theme, fontScale, codeFontScale, dslFontScale, contentWidth },
  );
  // Restore normal source layout before topology discovery, font loading and
  // profile measurement. Each bundled producer is an independent IIFE; one
  // script keeps their original order without five browser round trips.
  await page.addScriptTag({
    content:
      "document.querySelector('style[data-minimap-source-setup]')?.remove();\n" +
      [programs.diagram, programs.fragment, programs.proof, programs.layout, programs.description].join(
        ";\n",
      ),
  });
  if (logicalProgram) onProgress({ phase: "native-logical-fonts" });
  await page.evaluate(() => document.fonts.ready);
  if (logicalProgram) {
    onProgress({ phase: "native-logical-reader-initialize" });
    await page.addScriptTag({ content: logicalProgram });
    await page.evaluate(() => window.minimapLogicalBuildReady);
  }
  const nativeContexts = await page.evaluate(() => {
    let sourceCss;
    try {
      sourceCss = [...document.styleSheets]
        .map((sheet) => [...sheet.cssRules].map((rule) => rule.cssText).join("\n"))
        .join("\n");
    } catch {
      // An opaque stylesheet cannot prove compiler bindings visually unused.
      sourceCss = null;
    }
    return {
      proof: window.minimapNativeProof.context(),
      layout: window.minimapNativeLayout.context(),
      sourceCss,
    };
  });
  // CSS analysis consumes these exact stylesheet bytes and producer programs,
  // independent of theme/width inputs. Keep one result for the pinned page,
  // rather than reparsing the same large stylesheets in every profile.
  const contextKey = keyOf(
    proofAlgorithm,
    layoutAlgorithm,
    version,
    nativeContexts.proof.css,
    nativeContexts.layout.css,
  );
  let context = styleContexts?.get(contextKey);
  if (!context) {
    const styleDependencies = minimapStyleDependencies(nativeContexts.proof.css),
      boundaryDependencies = minimapStyleDependencies(nativeContexts.proof.css, { boundaries: true }),
      layoutStyles =
        nativeContexts.layout.css === nativeContexts.proof.css
          ? styleDependencies
          : minimapStyleDependencies(nativeContexts.layout.css),
      proofDependency = keyOf(
        proofAlgorithm,
        version,
        nativeContexts.proof.css,
        styleDependencies,
        boundaryDependencies,
      ),
      dependency = keyOf(layoutAlgorithm, version, nativeContexts.layout.css, layoutStyles),
      cacheInputs = minimapCacheInputs(nativeContexts.layout.css),
      proofCacheInputs =
        nativeContexts.proof.css === nativeContexts.layout.css
          ? cacheInputs
          : minimapCacheInputs(nativeContexts.proof.css),
      projectPlacement = minimapPlacementProjector(
        nativeContexts.layout.css + "\n" + nativeContexts.proof.css,
      );
    context = {
      styleDependencies,
      boundaryDependencies,
      layoutStyles,
      proofDependency,
      dependency,
      cacheInputs,
      proofCacheInputs,
      projectPlacement,
      proofInputs: createMinimapProofInputs(styleDependencies, boundaryDependencies),
    };
    styleContexts?.set(contextKey, context);
  }
  const {
    styleDependencies,
    boundaryDependencies,
    layoutStyles,
    proofDependency,
    dependency,
    cacheInputs,
    proofCacheInputs,
    projectPlacement,
    proofInputs,
  } = context;
  const environment = await page.evaluate(() => window.minimapBuild.environment());
  const profile = await page.evaluate(() => window.minimapBuild.profile()),
    mapWidth = await page.evaluate(
      () => document.getElementById("reading-map")?.getBoundingClientRect().width || 128,
    );
  const mapHeight = await page.evaluate(
    () => document.getElementById("reading-map")?.getBoundingClientRect().height || innerHeight,
  );
  const count = logicalProgram
    ? await page.evaluate(() => window.minimapLogicalBuild.snapshot().groups)
    : await page.evaluate(() => window.minimapBuild.count);
  if (!logicalProgram) await page.evaluate(() => window.minimapBuild.begin());
  // Ordinary fragment waves have finished source setup. The logical reader
  // still owns whole-source font discovery, measurement and capture after
  // this return; its initial small window cannot retire the setup allowance.
  if (!logicalProgram) await page.minimapBrowserPhase?.({ prepared: true });
  return {
    page,
    profile,
    environment,
    mapWidth,
    mapHeight,
    count,
    nativeContexts,
    styleDependencies,
    boundaryDependencies,
    layoutStyles,
    proofDependency,
    dependency,
    cacheInputs,
    proofCacheInputs,
    projectPlacement,
    proofInputs,
  };
}

/** Canonical immutable block storage; the current placement is returned separately. */
export async function prepareNativeMinimapBlock({
  session,
  pending,
  profile,
  environment,
  cacheInputs,
  proofCacheInputs,
  proofInputs,
  proofDependency,
  dependency,
  measure,
  waitForShared,
  signal,
  verifyDescription = false,
  state: initialState,
}) {
  const { i, id } = pending.row;
  let state = initialState ?? (await pending.load()),
    computed = 0,
    reused = 0,
    proofTreesRetained = 0,
    proofTreesReused = 0;
  for (;;)
    try {
      if (verifyDescription) {
        // A new compiled-root block must establish its mapping with the real
        // descriptor producer, including on an ordinary font/layout cache hit.
        await state.measurement();
        if (state.replacement) state = await state.replacement();
      }
      const measurement = async () => {
        const input = await state.measurement();
        // Block metadata can span several transport waves whose browser maps
        // were already released. Explicit resources retain the old bounded DOM.
        return verifyDescription ? { ...input, resource: await state.resource() } : input;
      };
      const { metadata, placement } = state,
        resourceKey = metadata.resourceKey,
        input = cacheInputs.fromFacts(metadata.css, profile, environment),
        proofInput = proofCacheInputs.fromFacts(metadata.css, profile, environment);
      const proofIdentity = proofInputs
        ? proofInputs({ resource: await state.resource?.(), ...proofInput })
        : { profile: minimapBlockFontProfile(proofInput.profile, 0), environment: proofInput.environment };
      let proofTicket;
      const proof = await session.node(
        "minimap-native-font-dependencies",
        3,
        { resource: resourceKey, ...proofIdentity },
        [proofDependency],
        async () => {
          const { ticket, ...value } = await measure({
            kind: "proof",
            i,
            profile,
            retainLayout: true,
            ...(await measurement()),
          });
          // Browser tree ownership is command-local, never a persisted proof fact.
          proofTicket = ticket;
          if (ticket !== undefined) proofTreesRetained++;
          return value;
        },
        { signal, waitForShared },
      );
      const blockProfile = minimapBlockFontProfile(profile, proof.value.fonts),
        cacheProfile = minimapBlockFontProfile(input.profile, proof.value.fonts);
      const cached = await session.node(
        "minimap-native-layout",
        2,
        { resource: resourceKey, profile: cacheProfile, environment: input.environment },
        [dependency],
        async () => {
          const measuredInput = await measurement();
          computed++;
          const { proofTreeReused, ...result } = await measure({
            kind: "layout",
            i,
            profile: blockProfile,
            proofTicket,
            ...measuredInput,
          });
          if (proofTreeReused) proofTreesReused++;
          const plain = Buffer.from(JSON.stringify(result)),
            bytes = wrapPayload(await compress(plain, { level: 6 }));
          return {
            body: await session.store.put(bytes),
            paint: keyOf(result.markup, result.height, result.origin),
            fontDependencies: result.fontDependencies,
            height: result.height,
            box: result.box,
            shards: result.shards,
            components: result.components,
            origin: result.origin,
            headings: result.headings,
            subflows: result.subflows,
            paintBytes: plain.length,
          };
        },
        {
          signal,
          waitForShared,
          restore: async (value) => await session.store.has(value.body),
          onCache: (row) => {
            if (row.status === "reused") reused++;
          },
        },
      );
      const value = cached.value;
      const unboundRow = {
        content: metadata.content,
        fontDependencies: value.fontDependencies,
        boundaryDependencies: proof.value.boundary,
        digest: value.body,
        paint: keyOf(value.paint, cacheProfile, input.environment),
        file: "reading-map/" + value.body + ".bin",
        height: value.height,
        box: value.box,
        shards: value.shards,
        components: value.components,
        origin: value.origin,
        headings: value.headings,
        subflows: value.subflows,
        paintBytes: value.paintBytes,
      };
      return {
        computed,
        reused,
        proofTreesRetained,
        proofTreesReused,
        unboundRow,
        metadata,
        placement,
        state,
        row: {
          i,
          id,
          ...unboundRow,
          shards: bindMinimapShards(value.shards, placement),
          ...(placement ? { placement } : {}),
        },
      };
    } catch (error) {
      if (!state.changed || error !== state.changed) throw error;
      state = await state.replacement();
    }
}
