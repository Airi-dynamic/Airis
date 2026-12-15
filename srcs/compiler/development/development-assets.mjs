import path from "node:path";
import {
  preparePortalResources,
  PORTAL_CLIENT_TARGETS,
  PORTAL_OPTIONAL_TARGETS,
  portalStyleFiles,
} from "../portal/portal-publish.mjs";
import { stampPageVersion } from "../../scripts/page/page-version.mjs";
import { fileURLToPath } from "node:url";
import { InputSnapshot } from "../storage/dependencies/inputs.mjs";
import { CompilerSession, keyOf } from "../storage/store.mjs";
import { captureReaderStyles, compileReaderStyles } from "../reader/reader-styles.mjs";
import { semanticSnapshotClosure, closureKey } from "../storage/dependencies/algorithm-keys.mjs";
import { loadClientArtifacts } from "../../scripts/page/browser/client-artifacts.mjs";
import { readerCompanions } from "../../scripts/page/browser/reader-companions.mjs";
import { clientScripts } from "../../scripts/page/postbuild-page.mjs";
import { preparePageDeliveryRebind } from "../navigation/records/navigation-record-page.mjs";
import { preloadReaderEntry } from "../../render/reader/preload-reader-entry.mjs";
import {
  nativeMinimapRequest,
  nativeMinimapLoaderFile,
  attachNativeMinimapRequest,
} from "../minimap/delivery/minimap-native-request.mjs";
import { saveSharedResources, rawReaderCssTag } from "../renderer/assets/shared-resources.mjs";
import { prepareDevelopmentCoverageGeometry } from "./development-coverage-geometry.mjs";
import { prepareDevelopmentNavigationAssets } from "./development-navigation-assets.mjs";
import { capturePageHtml } from "../reader/reading-capture-html.mjs";

function readerAssetBindings(html) {
  const asset = (pattern, extension) => {
    const match = pattern.exec(html);
    return match ? `_assets/${match[1]}.${extension}` : null;
  };
  return {
    css: asset(/<link rel="stylesheet" href="[^"]*_assets\/([a-f0-9]{64})\.css">/u, "css"),
    clientJS: asset(/<script src="[^"]*_assets\/([a-f0-9]{64})\.js"[^>]*><\/script>/u, "js"),
    ...Object.fromEntries(
      Object.entries(readerCompanions).map(([name, { attribute }]) => [
        name,
        asset(new RegExp(`${attribute}="[^"]*_assets/([a-f0-9]{64})\\.js"`, "u"), "js"),
      ]),
    ),
    diagramJS: asset(/data-runtime-src="[^"]*_assets\/([a-f0-9]{64})\.js"/u, "js"),
  };
}

/** Derive only browser resources and their page bindings from a successfully
 * admitted document generation. Source contributions, navigation capabilities
 * and logical products retain their original identities and resource closure. */
export async function buildDevelopmentAssets({ root, baseline, entry, javascript, selectionKeys = [] }) {
  const session = new CompilerSession(baseline.artifactRoot),
    store = session.store;
  const bytes = await store.get(baseline.outputs[entry]);
  if (!bytes) throw Error("开发基线入口资源已失效");
  const html = bytes.toString("utf8");
  const previous = readerAssetBindings(html);
  if (!previous.css || !previous.clientJS) throw Error("开发基线缺少阅读器样式或启动资源");
  const snapshot = new InputSnapshot({}, { ioConcurrency: 8 });
  const stylesInput = await captureReaderStyles(snapshot);
  const closure = await semanticSnapshotClosure(root, snapshot, [
    fileURLToPath(new URL("../reader/reader-styles.mjs", import.meta.url)),
  ]);
  const styles = await compileReaderStyles(session, snapshot, stylesInput, closureKey(root, closure));
  const portalPages = [];
  let needsCoverage = false,
    hasNavigation = false;
  for (const [relative, hash] of Object.entries(baseline.outputs)) {
    if (!relative.endsWith(".html")) continue;
    const page = (await store.get(hash))?.toString("utf8");
    hasNavigation ||= Boolean(page?.includes("data-symbol-base="));
    needsCoverage ||= page?.includes('id="airi-dsl-inspection"') ?? false;
    if (page?.includes('data-page-kind="portal"')) portalPages.push({ relative, page });
    if (!previous.diagramJS) {
      const match = /data-runtime-src="[^"]*_assets\/([a-f0-9]{64})\.js"/u.exec(page ?? "");
      if (match) previous.diagramJS = `_assets/${match[1]}.js`;
    }
  }
  let portal;
  if (portalPages.length) {
    const site = path.join(root, "srcs");
    await snapshot.dependencies.closure(portalStyleFiles(site), {
      client: true,
      inventory: true,
      cached: true,
    });
    const page = portalPages[0].page;
    const optional = JSON.parse(/id="portal-optional-assets">([^<]*)<\/script>/u.exec(page)[1]);
    const targets = Object.entries(PORTAL_OPTIONAL_TARGETS);
    const profileChanged = ["info", "toy", "wargames"].some(
      (kind) => Boolean(optional[kind]) !== Object.hasOwn(PORTAL_OPTIONAL_TARGETS, kind),
    );
    const artifacts =
      javascript || profileChanged
        ? await loadClientArtifacts(undefined, { targets: PORTAL_CLIENT_TARGETS, snapshot })
        : await (async () => {
            const files = [
              ["portalJS", /<script defer src="\.\/([^"]+)">/u.exec(page)[1]],
              ...targets.map(([kind, target]) => [target, optional[kind]]),
            ];
            return Object.fromEntries(
              await Promise.all(
                files.map(async ([target, file]) => [
                  target,
                  (await store.get(baseline.outputs[file])).toString("utf8"),
                ]),
              ),
            );
          })();
    portal = await preparePortalResources({ site, store, artifacts });
  }
  if (!previous.diagramJS) delete previous.diagramJS;
  const companions = Object.keys(readerCompanions);
  for (const name of companions) if (!previous[name]) delete previous[name];
  const names = [...new Set([...Object.keys(previous), ...(javascript ? companions : [])])];
  const scripts = javascript
    ? clientScripts(
        await loadClientArtifacts(undefined, {
          targets: ["appJS", "diagramJS", ...companions],
          snapshot,
        }),
      )
    : null;
  const resources = await saveSharedResources(
    store,
    {
      css: styles.css,
      fontOutputs: styles.fontOutputs,
      clientJS: scripts?.app ?? (await store.get(baseline.outputs[previous.clientJS])).toString("utf8"),
      ...Object.fromEntries(
        await Promise.all(
          companions
            .filter((name) => names.includes(name))
            .map(async (name) => [
              name,
              scripts?.companions[name] ??
                (await store.get(baseline.outputs[previous[name]])).toString("utf8"),
            ]),
        ),
      ),
      ...(previous.diagramJS
        ? {
            diagramJS:
              scripts?.diagram ?? (await store.get(baseline.outputs[previous.diagramJS])).toString("utf8"),
          }
        : {}),
    },
    names,
  );
  await styles.ensureOutputs(resources.outputs);
  const files = { ...previous, ...resources.files };
  const navigation =
    javascript && hasNavigation
      ? await prepareDevelopmentNavigationAssets({ root, baseline, snapshot })
      : null;
  const navigationResources = navigation
    ? { runtime: navigation.runtime, monaco: navigation.monaco }
    : baseline.navigationResources;
  const coverageImplementation = needsCoverage
    ? closureKey(
        root,
        await semanticSnapshotClosure(root, snapshot, [
          fileURLToPath(
            new URL("../source/composition/source-coverage-geometry-product.mjs", import.meta.url),
          ),
        ]),
      )
    : undefined;
  const outlineImplementation = needsCoverage
    ? closureKey(
        root,
        await semanticSnapshotClosure(root, snapshot, [
          fileURLToPath(new URL("../source/composition/source-outline-visibility.mjs", import.meta.url)),
        ]),
      )
    : undefined;

  // Re-capture the actual dependency bytes after resource production. A watch
  // event is not proof that the rest of a concurrent edit stayed unchanged.
  const final = new InputSnapshot({}, { full: true, ioConcurrency: 8 });
  for (const [file, record] of Object.entries(snapshot.records))
    if ((await final.hash(file)) !== record.hash) throw Error("前端输入在准备期间改变：" + file);
  let outputs = {
    ...baseline.outputs,
    ...resources.outputs,
    ...portal?.outputs,
    ...navigation?.outputs,
  };
  const retired = new Set(
    Object.keys(previous).flatMap((name) => (previous[name] === files[name] ? [] : [previous[name]])),
  );
  if (navigation && baseline.navigationResources)
    for (const name of ["runtime", "monaco"])
      if (baseline.navigationResources[name] !== navigationResources[name])
        retired.add("symbol-assets/" + baseline.navigationResources[name] + ".js");
  if (portal)
    for (const { relative, page } of portalPages) {
      const oldOptional = JSON.parse(/id="portal-optional-assets">([^<]*)<\/script>/u.exec(page)[1]);
      const oldMain = /<script defer src="\.\/([^"]+)">/u.exec(page)[1];
      if (oldMain !== portal.js) retired.add(oldMain);
      for (const kind of ["toy", "info", "wargames"])
        if (oldOptional[kind] && oldOptional[kind] !== portal.optional[kind]) retired.add(oldOptional[kind]);
      const updated = page
        .replace(/<style>[\s\S]*?<\/style>/u, () => `<style>${portal.css}</style>`)
        .replace(/(<script defer src=")[^"]+/u, (_match, prefix) => prefix + "./" + portal.js)
        .replace(/(id="portal-optional-assets">)([^<]*)/u, (_match, prefix, raw) => {
          const { v, tree } = JSON.parse(raw);
          return prefix + JSON.stringify({ v, tree, ...portal.optional });
        });
      outputs[relative] = await store.put(stampPageVersion(updated));
    }
  for (const [relative, body] of Object.entries(baseline.outputs)) {
    if (!relative.endsWith(".html")) continue;
    const original = await store.get(body);
    if (!original) throw Error("开发基线页面资源已失效：" + relative);
    let page = original.toString("utf8");
    // Sources can retain different frozen browser generations. Rebind each
    // page from its own declared assets, not from the inspection entry's.
    const previous = readerAssetBindings(page);
    let previousNavigation;
    if (navigation)
      page = page.replace(
        /<script\b(?=[^>]*\bdata-symbol-base=)([^>]*\bsrc=")([^"]*symbol-assets\/([a-f0-9]{64})\.js)("[^>]*>)/gu,
        (_match, before, oldUrl, oldHash, after) => {
          previousNavigation = oldUrl;
          if (oldHash !== navigation.runtime) retired.add("symbol-assets/" + oldHash + ".js");
          return (
            "<script" +
            before +
            path.posix.relative(path.posix.dirname(relative), "symbol-assets/" + navigation.runtime + ".js") +
            after
          );
        },
      );
    for (const name of names) {
      if (!previous[name]) continue;
      if (previous[name] !== files[name]) retired.add(previous[name]);
      const oldUrl = path.posix.relative(path.posix.dirname(relative), previous[name]);
      const newUrl = path.posix.relative(path.posix.dirname(relative), files[name]);
      page = page.replaceAll('"' + oldUrl + '"', '"' + newUrl + '"');
    }
    if (previous.clientJS)
      page = preloadReaderEntry(page, path.posix.relative(path.posix.dirname(relative), files.clientJS));
    for (const [name, { attribute }] of Object.entries(readerCompanions))
      if (files[name] && !previous[name]) {
        const appUrl = path.posix.relative(path.posix.dirname(relative), files.clientJS);
        const runtimeUrl = path.posix.relative(path.posix.dirname(relative), files[name]);
        page = page.replace(
          `<script src="${appUrl}"`,
          `<script src="${appUrl}" ${attribute}="${runtimeUrl}"`,
        );
      }
    if (files.css !== previous.css)
      page = page.replace(
        /<script type="application\/json" id="reading-live-css">[^<]*<\/script>/u,
        rawReaderCssTag(styles.css + "\n"),
      );
    const coverage = await prepareDevelopmentCoverageGeometry({
      session,
      implementation: coverageImplementation,
      outlineImplementation,
      selectionKeys,
      outputs,
      relative,
      html: page,
    });
    page = coverage.html;
    const demand = nativeMinimapRequest(page);
    const missingMap = demand?.loader && !baseline.outputs[nativeMinimapLoaderFile(demand)];
    if (page === original.toString("utf8") && !missingMap) continue;
    // Search/map delivery can change without changing the native source,
    // stylesheet or either executable that lays out its components. Keep
    // that completed map; runtime profile matching still checks its real
    // publication/style/viewport dependencies before showing any pixels.
    const retainMap =
      !missingMap &&
      files.css === previous.css &&
      files.clientJS === previous.clientJS &&
      files.diagramJS === previous.diagramJS &&
      capturePageHtml(page) === capturePageHtml(original.toString("utf8"));
    const runtime = keyOf("development-presentation/1", files, navigationResources ?? null);
    page = page.replace(/data-page-runtime="[^"]*"/u, 'data-page-runtime="' + runtime + '"');
    if (demand && !retainMap) {
      // Old frozen pixels cannot certify a changed browser presentation. The
      // reader's live native map renders the current window until a new formal
      // map product exists; do not load the previous geometry/pixel sidecar.
      page = page
        .replace(/<script\b(?=[^>]*\bid="reading-native-demand")[^>]*>[^<]*<\/script>/u, "")
        .replace(/<script\b(?=[^>]*data-native-minimap-product=)[^>]*>[\s\S]*?<\/script>/gu, "");
      page = attachNativeMinimapRequest({
        ...demand,
        html: page,
        css: styles.css + "\n",
        external: false,
      }).html;
    }
    const resourceUpdates = { ...coverage.resourceUpdates };
    if (previousNavigation) {
      resourceUpdates[previousNavigation] = null;
      for (const hash of [navigation.runtime, navigation.monaco])
        resourceUpdates[path.posix.relative(path.posix.dirname(relative), "symbol-assets/" + hash + ".js")] =
          hash;
      if (baseline.navigationResources?.monaco !== navigation.monaco && baseline.navigationResources?.monaco)
        resourceUpdates[
          path.posix.relative(
            path.posix.dirname(relative),
            "symbol-assets/" + baseline.navigationResources.monaco + ".js",
          )
        ] = null;
    }
    for (const name of names) {
      if (previous[name])
        resourceUpdates[path.posix.relative(path.posix.dirname(relative), previous[name])] = null;
      resourceUpdates[path.posix.relative(path.posix.dirname(relative), files[name])] = path.posix
        .basename(files[name])
        .split(".")[0];
    }
    const fonts = files.fonts
      ? {
          file: path.posix.relative(path.posix.dirname(relative), files.fonts),
          digest: path.posix.basename(files.fonts).split(".")[0],
        }
      : undefined;
    const rebound = await preparePageDeliveryRebind({
      store,
      relative,
      outputs,
      original: original.toString("utf8"),
      html: page,
      runtime,
      resourceUpdates,
      fonts,
    });
    for (const name of rebound.removed) delete outputs[name];
    Object.assign(outputs, rebound.outputs);
  }
  // Prior immutable generation manifests retain their own resource closure.
  // The current manifest need not accumulate every historical CSS/JS bundle.
  for (const file of retired) if (!resources.outputs[file] && !portal?.outputs[file]) delete outputs[file];
  if (
    Object.keys(outputs).length === Object.keys(baseline.outputs).length &&
    Object.entries(outputs).every(([file, hash]) => baseline.outputs[file] === hash)
  )
    return baseline;
  return {
    ...baseline,
    outputs,
    generation: keyOf(
      "development-browser-generation/1",
      baseline.generation,
      files,
      navigationResources ?? null,
      outputs[entry],
      portalPages.map(({ relative }) => outputs[relative]),
    ),
    sourceGeneration: baseline.sourceGeneration ?? baseline.generation,
    ...(navigationResources ? { navigationResources } : {}),
    watchFiles: [...new Set([...baseline.watchFiles, ...Object.keys(snapshot.records)])],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.once("message", async (request) => {
    try {
      const result = await buildDevelopmentAssets(request);
      process.send({ type: "playground-assets-built", result }, () => process.disconnect());
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
      process.disconnect();
    }
  });
}
