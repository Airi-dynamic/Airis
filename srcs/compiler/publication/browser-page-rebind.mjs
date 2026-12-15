import path from "node:path";
import { pageApplicationIdentity } from "../document/page/page-application.mjs";
import { documentDeliveryKey } from "../document/document-task-identity.mjs";
import { preparePageDeliveryRebind } from "../navigation/records/navigation-record-page.mjs";
import { preloadReaderEntry } from "../../render/reader/preload-reader-entry.mjs";
import { readerCompanions } from "../../scripts/page/browser/reader-companions.mjs";
import {
  attachNativeMinimapRequest,
  nativeMinimapRequest,
} from "../minimap/delivery/minimap-native-request.mjs";
import { digest } from "../storage/content-identity.mjs";

const address = "[a-f0-9]{64}";
const navigationFile = (hash) => `symbol-assets/${hash}.js`;
const readerBindings = {
  css: new RegExp(`<link rel="stylesheet" href="([^"]*_assets/(${address})\\.css)">`, "u"),
  clientJS: new RegExp(`<script src="([^"]*_assets/(${address})\\.js)"[^>]*></script>`, "u"),
  ...Object.fromEntries(
    Object.entries(readerCompanions).map(([name, { attribute }]) => [
      name,
      new RegExp(`${attribute}="([^"]*_assets/(${address})\\.js)"`, "u"),
    ]),
  ),
  diagramJS: new RegExp(`data-runtime-src="([^"]*_assets/(${address})\\.js)"`, "u"),
};
const navigationBinding = new RegExp(
  `<script\\b(?=[^>]*\\bdata-symbol-base=)[^>]*\\bsrc="([^"]*symbol-assets/(${address})\\.js)"[^>]*>`,
  "u",
);
export const unavailable = (reason) =>
  Object.assign(Error(reason), { code: "BROWSER_PUBLICATION_BASE_UNAVAILABLE" });
export function browserPublicationBaseUnavailable(error) {
  if (error instanceof AggregateError)
    return error.errors.length > 0 && error.errors.every(browserPublicationBaseUnavailable);
  return (
    error?.code === "BROWSER_PUBLICATION_BASE_UNAVAILABLE" ||
    error?.code === "PAGE_DELIVERY_OBJECT_UNAVAILABLE"
  );
}
export async function bytes(store, hash, label) {
  const result = hash && (await store.get(hash));
  if (!result) throw unavailable("缺少前端增量发布基线资源 " + label);
  return result;
}

async function recoverPublishedHtml(store, document, relative) {
  const expected = document.outputs[relative];
  const version = document.search?.version;
  const snapshot = path.posix.join(path.posix.dirname(relative), `content-shards/${version}.bin`);
  if (!expected || !/^[a-f0-9]{64}$/u.test(version ?? "") || document.outputs[snapshot] !== version)
    throw unavailable("缺少页面恢复快照 " + relative);
  const body = (await bytes(store, version, snapshot)).toString("utf8");
  const html = body.replace(' data-page-version=""', ` data-page-version="${version}"`);
  // The independently issued HTML digest also authenticates the stamp and
  // prevents a snapshot from a different page or generation from repairing it.
  if (digest(html) !== expected) throw unavailable("页面恢复快照与已提交 HTML 不一致 " + relative);
  await store.put(html);
  return html;
}

export async function rebindDocument({
  store,
  id,
  document,
  collection,
  reader,
  navigation,
  stylesheets,
  before,
  after,
}) {
  const relative = `${collection}/${id}.html`;
  const hash = document.outputs[relative];
  // A clock-only release retains the privately admitted page and its recovery
  // envelope. Check the content address without materializing HTML to rebind.
  if (
    !reader &&
    !navigation &&
    before &&
    document.taskInput &&
    document.pageTemplate?.usedAssets &&
    document.key === documentDeliveryKey(document.taskInput, before)
  ) {
    if (!hash || !(await store.has(hash))) await recoverPublishedHtml(store, document, relative);
    return { key: document.key, retired: [] };
  }
  const stored = hash && (await store.get(hash));
  const original = stored ? stored.toString("utf8") : await recoverPublishedHtml(store, document, relative);
  const directory = path.posix.dirname(relative);
  let html = original;
  const resourceUpdates = {},
    retired = new Set();
  const replace = (binding, next, css = false) => {
    const oldPath = path.posix.normalize(path.posix.join(directory, binding[1]));
    if (oldPath === next) return;
    const url = path.posix.relative(directory, next);
    html = html.replace(binding[0], (tag) => tag.replace('"' + binding[1] + '"', '"' + url + '"'));
    resourceUpdates[binding[1]] = null;
    resourceUpdates[url] = path.posix.basename(next).split(".")[0];
    retired.add(oldPath);
    if (css)
      html = html.replace(
        /<script type="application\/json" id="reading-live-css">[^<]*<\/script>/u,
        () => reader.liveCss,
      );
  };
  if (reader && original.includes('id="airi-dsl-inspection"'))
    throw unavailable("源码检视页面需要重新计算前端几何");
  for (const [name, next] of Object.entries(reader?.files ?? {})) {
    const binding = readerBindings[name]?.exec(original);
    const companion = readerCompanions[name];
    const slot = companion ? "clientJS" : name;
    if (
      companion &&
      !binding &&
      before &&
      !before.files[name] &&
      document.pageTemplate?.usedAssets?.includes(slot)
    ) {
      const app = after.files.clientJS;
      const relativeApp = path.posix.relative(directory, app);
      const relativeCompanion = path.posix.relative(directory, next);
      const tag = `<script src="${relativeApp}"`;
      if (!html.includes(tag)) throw unavailable("页面缺少阅读器脚本 " + relative);
      html = html.replace(tag, `${tag} ${companion.attribute}="${relativeCompanion}"`);
      resourceUpdates[relativeCompanion] = path.posix.basename(next, ".js");
      continue;
    }
    if (before && document.pageTemplate?.usedAssets?.includes(slot) && !binding)
      throw unavailable("页面缺少已提交的浏览器资源引用 " + relative);
    if (binding) {
      if (before && path.posix.join(directory, binding[1]) !== before.files[name])
        throw unavailable("页面浏览器资源与集合回执不一致 " + relative);
      replace(binding, next, name === "css");
      if (name === "clientJS") html = preloadReaderEntry(html, path.posix.relative(directory, next));
    }
  }
  if (navigation && navigation.runtime !== navigation.previous) {
    const binding = navigationBinding.exec(original);
    if (!binding || binding[2] !== navigation.previous)
      throw unavailable("源码阅读入口与集合回执不一致 " + relative);
    replace(binding, navigationFile(navigation.runtime));
  }
  if (!before || !after) {
    if (html === original) return { key: document.key, retired: [...retired] };
    throw unavailable("页面缺少已提交的浏览器绑定 " + relative);
  }
  const usedAssets = document.pageTemplate?.usedAssets;
  if (!document.taskInput || !usedAssets || document.key !== documentDeliveryKey(document.taskInput, before))
    throw unavailable("页面缺少已提交的交付输入 " + relative);
  const application = (bindings) =>
    pageApplicationIdentity(
      bindings.shell,
      bindings.files,
      usedAssets,
      bindings.files.fonts,
      bindings.navigation,
      bindings.navigationStyles,
    );
  const previousRuntime = application(before);
  if (previousRuntime !== /data-page-runtime="([^"]+)"/u.exec(original)?.[1])
    throw unavailable("页面应用身份与集合回执不一致 " + relative);
  const runtime = application(after);
  const key = documentDeliveryKey(document.taskInput, after);
  if (html === original && runtime === previousRuntime) return { key, retired: [...retired] };
  html = html.replace(/data-page-runtime="[^"]*"/u, 'data-page-runtime="' + runtime + '"');
  const demand = nativeMinimapRequest(original);
  if (demand) {
    if (demand.loader) throw unavailable("页面包含预建地图资源 " + relative);
    const cssHash = reader?.files.css
      ? path.posix.basename(reader.files.css, ".css")
      : readerBindings.css.exec(original)?.[2];
    if (!stylesheets.has(cssHash))
      stylesheets.set(
        cssHash,
        bytes(store, cssHash, "阅读器样式").then((value) => value.toString("utf8") + "\n"),
      );
    html = attachNativeMinimapRequest({
      ...demand,
      html: html.replace(/<script type="application\/json" id="reading-native-demand">[^<]*<\/script>/u, ""),
      css: await stylesheets.get(cssHash),
      external: false,
    }).html;
  }
  const rebound = await preparePageDeliveryRebind({
    store,
    relative,
    outputs: document.outputs,
    original,
    html,
    runtime,
    resourceUpdates,
  });
  return {
    key,
    retired: [...retired],
    outputs: rebound.outputs,
    removed: rebound.removed,
    version: rebound.version,
  };
}
