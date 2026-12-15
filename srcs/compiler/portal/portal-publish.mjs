import { build } from "esbuild";
import { portalTreeAsset } from "./portal-tree.mjs";
import path from "node:path";
import { portalProfile } from "../../scripts/portal/portal-profile.mjs";
export const PORTAL_OPTIONAL_TARGETS = {
  ...(portalProfile.editor ? { info: "portalInfoJS" } : {}),
  ...(portalProfile.experiments ? { toy: "portalToyJS", wargames: "portalWargamesJS" } : {}),
};
export const PORTAL_CLIENT_TARGETS = ["portalJS", ...Object.values(PORTAL_OPTIONAL_TARGETS)];
export const portalStyleFiles = (site) =>
  [
    "controls.css",
    "scrollbars.css",
    "terminal/terminal.css",
    "terminal/portal.css",
    "terminal/terminal-themes.css",
  ].map((name) => path.join(site, "src/styles", name));
/** Browser-only producer shared with continuous development publication. */
export async function preparePortalResources({ site, store, artifacts }) {
  const css = (
    await build({
      stdin: {
        contents: portalStyleFiles(site)
          .map(
            (file) =>
              `@import ${JSON.stringify("./" + path.relative(site, file).split(path.sep).join("/"))};`,
          )
          .join("\n"),
        resolveDir: site,
        loader: "css",
      },
      bundle: true,
      minify: true,
      write: false,
    })
  ).outputFiles[0].text;
  const outputs = {};
  const storeScript = async (target) => {
    if (typeof artifacts[target] !== "string") throw Error(`missing portal artifact: ${target}`);
    const hash = await store.put(artifacts[target]);
    const file = `_assets/${hash}.js`;
    outputs[file] = hash;
    return file;
  };
  const [js, ...optional] = await Promise.all(PORTAL_CLIENT_TARGETS.map(storeScript));
  return {
    css,
    js,
    optional: Object.fromEntries(Object.keys(PORTAL_OPTIONAL_TARGETS).map((kind, i) => [kind, optional[i]])),
    outputs,
  };
}
/** Shared publication path: full builds and the cheap preview consume identical resources. */
export async function publishPortal({
  site,
  store,
  artifacts,
  renderPortal,
  systems,
  intro,
  version,
  output,
  treeProjection,
  preview = false,
}) {
  const { css, js, optional, outputs } = await preparePortalResources({ site, store, artifacts });
  if (portalProfile.catalog) {
    if (!treeProjection) throw Error("missing portal tree projection");
    const hash = await store.put(portalTreeAsset(treeProjection));
    optional.tree = `_assets/${hash}.js`;
    outputs[optional.tree] = hash;
  }
  outputs[output] = await store.put(
    renderPortal({
      systems,
      intro,
      version,
      css,
      js,
      optional,
      preview,
    }),
  );
  return outputs;
}
