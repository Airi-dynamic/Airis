import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { digest } from "../../compiler/storage/content-identity.mjs";
import { createDslBuildError } from "../sections/custom-block-validation.mjs";
import {
  mediaFences,
  mediaType,
  mediaTypes,
  parseImageMarks,
  parseMediaFence,
  remoteMediaSource,
} from "./media-fence.mjs";
import {
  visitSyntaxNodes,
  syntaxMayContain,
  SKIP,
} from "../../compiler/document/syntax/syntax-observation.mjs";
import { fileStamp } from "../../compiler/storage/dependencies/file-stamp-identity.mjs";
import { inspectImage, inspectionAsset } from "../../compiler/media/image-inspection.mjs";
import { detailsFence } from "../sections/custom-block-fences.mjs";
import { parseDetailsBody } from "./details-markdown.mjs";

const shardMediaMaxBytes = 128 * 1024;
const readerImageMaxEdge = 4096;

async function readerImagePreview(image, bytes, { format, pages, autoOrient }) {
  if (!["jpeg", "png", "webp", "avif"].includes(format) || pages > 1) return;
  if (format === "png" && bytes.includes("acTL")) return;
  if (Math.max(autoOrient?.width ?? 0, autoOrient?.height ?? 0) <= readerImageMaxEdge) return;
  const preview = await image
    .autoOrient()
    .resize({
      width: readerImageMaxEdge,
      height: readerImageMaxEdge,
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({ quality: 85 })
    .toBuffer()
    .catch(() => undefined);
  if (preview && preview.length < bytes.length) return preview;
}

const esc = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
// Shared with document dependency evidence: observed assets use this same
// canonical source directory even when author input lives in a snapshot.
export function imageSource(sourcePath, { snapshotRoot, canonicalRoot } = {}) {
  let source = path.resolve(sourcePath);
  if (snapshotRoot && canonicalRoot) {
    const relative = path.relative(path.resolve(snapshotRoot), source);
    if (!relative.startsWith("..") && !path.isAbsolute(relative))
      source = path.resolve(canonicalRoot, relative);
  }
  return source;
}

function localImage(source, url) {
  if (!url || /^(?:[a-z][\w+.-]*:|\/\/|#|\/)/i.test(url)) return null;
  const asset = path.resolve(path.dirname(source), decodeURIComponent(url));
  const type = mediaType("image", path.extname(asset).slice(1).toLowerCase());
  if (!type) throw new Error(`${source}: unsupported local image: ${url}`);
  return { asset, type };
}

function visitImageInputs(tree, callback) {
  const references = new Set();
  visitSyntaxNodes(tree, "imageReference", (node) => references.add(node.identifier));
  visitSyntaxNodes(tree, ["image", "definition"], (node) => {
    if (node.type === "image" || (node.type === "definition" && references.has(node.identifier)))
      callback(node);
  });
}

function visitMediaInputs(tree, callback) {
  visitSyntaxNodes(tree, "code", (node, index, parent) => {
    if (mediaFences.includes(node.lang)) callback(node, index, parent);
  });
}

function mediaInputTree(tree) {
  const roots = [tree];
  for (const root of roots)
    visitSyntaxNodes(root, "code", (node) => {
      if (node.lang === detailsFence) roots.push(parseDetailsBody(node.value));
    });
  return roots.length === 1 ? tree : { type: "root", children: roots };
}

function mediaInput(source, node) {
  try {
    const model = parseMediaFence(node.value, node.lang);
    if (remoteMediaSource(model.src) || model.src.startsWith("/")) return model;
    const asset = path.resolve(path.dirname(source), decodeURIComponent(model.src));
    const extension = path.extname(asset).slice(1).toLowerCase();
    const type = mediaType(node.lang, extension);
    if (!type) throw Error(`不支持的本地媒体格式：${model.src}`);
    return { ...model, asset, extension, type };
  } catch (error) {
    throw createDslBuildError(node, { path: source }, node.lang, error);
  }
}

/** Relative names remain stable when the frozen workspace is relocated. */
export function localImageDependencies(tree, sourcePath) {
  const source = path.resolve(sourcePath),
    names = new Set();
  const add = (input) => {
    if (input?.asset) names.add(path.relative(path.dirname(source), input.asset).split(path.sep).join("/"));
  };
  const inputs = mediaInputTree(tree);
  visitImageInputs(inputs, (node) => add(localImage(source, node.url)));
  visitMediaInputs(inputs, (node) => add(mediaInput(source, node)));
  return [...names].sort();
}

/** The compiler captures its actual image dependencies before its first await.
 * This uses the existing assetBytes whitelist consumed by this plugin; it does
 * not create another filesystem snapshot/cache or invoke observer callbacks. */
export function captureLocalImageInputs(tree, sourcePath, options = {}) {
  if (options.assetBytes) return options;
  const source = imageSource(sourcePath, options);
  const assetBytes = Object.create(null);
  const capture = (input, url) => {
    if (!input?.asset || Object.hasOwn(assetBytes, input.asset)) return;
    if (options.assetRoot) {
      const relative = path.relative(options.assetRoot, input.asset);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        throw Error(`${source}: media outside the document asset root: ${url}`);
    }
    let descriptor;
    try {
      descriptor = fs.openSync(input.asset, "r");
      const before = fs.fstatSync(descriptor, { bigint: true });
      if (!before.isFile()) throw Error("local image is not a regular file");
      const bytes = fs.readFileSync(descriptor);
      const after = fs.fstatSync(descriptor, { bigint: true });
      if (fileStamp(before) !== fileStamp(after) || BigInt(bytes.length) !== after.size)
        throw Object.assign(Error("image changed while capturing input"), {
          code: "COMPILER_IMAGE_INPUT_CHANGED",
        });
      assetBytes[input.asset] = bytes.toString("base64");
    } catch (cause) {
      throw new Error(`${source}: cannot read local media: ${url}`, { cause });
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  };
  const inputs = mediaInputTree(tree);
  visitImageInputs(inputs, (node) => capture(localImage(source, node.url), node.url));
  visitMediaInputs(inputs, (node) => {
    const input = mediaInput(source, node);
    capture(input, input.src);
  });
  return { ...options, assetBytes };
}

function mediaIcon(path, variant) {
  const state = variant ? ` data-media-icon="${variant}"` : "";
  return `<svg viewBox="0 0 20 20" aria-hidden="true"${state}><path d="${path}"/></svg>`;
}

function renderMedia({ lang, meta }, input, url, aspect, inspection, original) {
  const image = lang === "image";
  const kind = image ? "图片" : "视频";
  const label = esc((meta ?? "").trim() || kind);
  const style = [];
  if (input.position === "manual") style.push(`--media-left:${input.left}`, `--media-right:${input.right}`);
  if (aspect) style.push(`--media-image-aspect:${aspect}`);
  const layout = style.length ? ` style="${style.join(";")}"` : "";
  const media = image
    ? `<img alt="${label}" decoding="async" draggable="false"${inspection ? ` data-image-inspection="${esc(inspection)}"` : ""}>`
    : `<video controls playsinline preload="metadata" aria-label="${label}"></video>`;
  const marks = input.marks
    .map(
      ({ id, x, y }) =>
        `<span class="reader-media-mark" aria-label="标记 ${id}" style="left:${x}%;top:${y}%">${id}</span>`,
    )
    .join("");
  const originalLink = original
    ? `<a class="tb-btn" href="${esc(original)}" target="_blank" rel="noopener" aria-label="在新标签页打开原图">原图</a>`
    : "";
  const tools =
    '<div class="reader-media-tools" role="group" aria-label="媒体视图" data-search-ignore>' +
    '<button class="tb-btn" type="button" data-media-zoom="out" aria-label="缩小" title="缩小" disabled>' +
    mediaIcon("M4 10h12") +
    '</button><output data-media-scale aria-label="当前缩放比例">100%</output>' +
    '<button class="tb-btn" type="button" data-media-zoom="in" aria-label="放大" title="放大" disabled>' +
    mediaIcon("M4 10h12m-6-6v12") +
    '</button><button class="tb-btn" type="button" data-media-zoom="reset" aria-label="恢复原位" title="恢复原位" disabled>' +
    mediaIcon("M4 8a6 6 0 1 1 .5 5M4 4v4h4") +
    '</button><button class="tb-btn" type="button" data-media-fullscreen aria-label="全屏" title="全屏" hidden>' +
    mediaIcon("M8 4H4v4m8-4h4v4m0 4v4h-4m-4 0H4v-4", "expand") +
    mediaIcon("M4 8h4V4m4 0v4h4m0 4h-4v4m-4 0v-4H4", "shrink") +
    "</button>" +
    originalLink +
    "</div>";
  const controls = image
    ? ""
    : '<div class="reader-media-controls" data-search-ignore>' +
      '<button type="button" data-media-play aria-label="播放" title="播放" disabled>' +
      mediaIcon("M7 4l9 6-9 6z", "play") +
      mediaIcon("M7 4v12m6-12v12", "pause") +
      '</button><input type="range" min="0" max="1000" value="0" aria-label="播放进度" disabled>' +
      '<span class="reader-media-time">0:00 / 0:00</span>' +
      '<button type="button" data-media-mute aria-label="静音" title="静音" aria-pressed="false">' +
      mediaIcon("M3 8h3l4-4v12l-4-4H3zM13 7a4 4 0 0 1 0 6m2.5-8a7 7 0 0 1 0 10", "sound") +
      mediaIcon("M3 8h3l4-4v12l-4-4H3zM13 8l4 4m0-4-4 4", "mute") +
      "</button></div>";
  return (
    `<figure class="custom-block reader-media" data-media-position="${input.position}" data-media-src="${esc(url)}"${original ? " data-media-has-original" : ""}${layout}>` +
    `<figcaption class="reader-media-title"><span class="cb-head-title">${label}</span></figcaption>${tools}` +
    '<div class="reader-media-stage">' +
    `<div class="reader-media-viewport" tabindex="0" role="region" aria-label="${kind}查看区">` +
    `<div class="reader-media-surface">${media}${marks}</div></div>` +
    '<div class="reader-media-feedback" data-search-ignore>' +
    '<span class="reader-media-receive-mark">' +
    mediaIcon("M10 2v10m-4-4 4 4 4-4M3 13v4h14v-4") +
    '</span><span class="reader-media-signal" aria-hidden="true"></span>' +
    '<span class="reader-media-status" role="status"></span>' +
    '<button class="reader-media-retry" type="button" aria-label="重试" title="重试" hidden>' +
    mediaIcon("M4 7a6.5 6.5 0 1 1 0 6M4 3v4.5h4.5") +
    "</button>" +
    `</div></div>${controls}</figure>`
  );
}

// Run after raw-tag cleanup. Standalone local Markdown images from older
// documents share the media view; inline images keep their text flow.
export default function remarkLocalImages({
  snapshotRoot,
  canonicalRoot,
  assetBytes,
  onRead,
  onMedia,
  externalFencedMedia = false,
} = {}) {
  return async (tree, file) => {
    const source = imageSource(file.path, { snapshotRoot, canonicalRoot });
    const media = [];
    const analyze = async (bytes) => {
      const asset = inspectionAsset(await inspectImage(bytes));
      if (!asset) return;
      const data = asset.bytes.toString("base64");
      if (!onMedia) return "data:application/json;base64," + data;
      const name = "media-assets/" + asset.name;
      onMedia(name, data);
      return name;
    };
    const replace = (node, index, parent, input, url, encoded, fence = node) => {
      const output = { type: "html", position: node.position, value: "" };
      parent.children[index] = output;
      if (fence.lang !== "image" || !encoded) {
        output.value = renderMedia(fence, input, url);
        return;
      }
      // Reserve the image's own proportions before the reader downloads it.
      // Formats the build host cannot probe still use browser-decoded geometry.
      const bytes = Buffer.from(encoded, "base64");
      const image = sharp(bytes);
      const metadata = image.metadata().catch(() => undefined);
      media.push(
        Promise.all([metadata, analyze(bytes)]).then(async ([facts, inspection]) => {
          const { width, height } = facts?.autoOrient ?? {};
          let previewUrl;
          if (facts && externalFencedMedia && onMedia && url.startsWith("media-assets/")) {
            const preview = await readerImagePreview(image, bytes, facts);
            if (preview) {
              previewUrl = `media-assets/${digest(preview)}.webp`;
              onMedia(previewUrl, preview.toString("base64"));
            }
          }
          output.value = renderMedia(
            fence,
            input,
            previewUrl ?? url,
            width && height ? width / height : undefined,
            inspection,
            previewUrl ? url : undefined,
          );
        }),
      );
    };
    const readAsset = (asset) => {
      if (assetBytes && !Object.hasOwn(assetBytes, asset))
        throw new Error(`undeclared local media input: ${asset}`);
      const encoded = assetBytes ? assetBytes[asset] : fs.readFileSync(asset).toString("base64");
      onRead?.(asset, encoded);
      return encoded;
    };
    const inline = (url) => {
      const input = localImage(source, url);
      if (!input) return url;
      const { asset } = input;
      let { type } = input;
      try {
        if (assetBytes && !Object.hasOwn(assetBytes, asset))
          throw new Error(`undeclared image dependency: ${asset}`);
        const bytes = assetBytes ? Buffer.from(assetBytes[asset], "base64") : fs.readFileSync(asset);
        onRead?.(asset, bytes);
        if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) type = "image/jpeg";
        return `data:${type};base64,${bytes.toString("base64")}`;
      } catch (cause) {
        throw new Error(`${source}: cannot read local image: ${url}`, { cause });
      }
    };
    visitImageInputs(tree, (node) => {
      node.url = inline(node.url);
    });
    visitMediaInputs(tree, (node, index, parent) => {
      const input = mediaInput(source, node);
      let url = input.src;
      let encoded;
      if (input.asset) {
        try {
          encoded = readAsset(input.asset);
          const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
          const size = (encoded.length / 4) * 3 - padding;
          if ((!externalFencedMedia && size <= shardMediaMaxBytes) || !onMedia) {
            url = `data:${input.type};base64,${encoded}`;
          } else {
            url = `media-assets/${digest(Buffer.from(encoded, "base64"))}.${input.extension}`;
            onMedia(url, encoded);
          }
        } catch (error) {
          throw createDslBuildError(node, file, node.lang, error);
        }
      }
      replace(node, index, parent, input, url, encoded);
    });
    visitSyntaxNodes(tree, "paragraph", (node, index, parent) => {
      if (!syntaxMayContain(node, ["image"])) return SKIP;
      if (node.children.length !== 1 || node.children[0].type !== "image") return;
      const img = node.children[0];
      if (!img.url.startsWith("data:image/")) return;
      const marks = img.title?.startsWith("marks:") ? parseImageMarks(img.title.slice(6)) : [];
      replace(
        node,
        index,
        parent,
        { position: "default", marks },
        img.url,
        img.url.slice(img.url.indexOf(",") + 1),
        { lang: "image", meta: img.alt },
      );
    });
    const definitions = new Map();
    visitSyntaxNodes(tree, "definition", (node) => {
      definitions.set(node.identifier, node.url);
    });
    visitSyntaxNodes(tree, ["image", "imageReference"], (node) => {
      if (node.data?.imageInspectionOwned) return;
      const url = node.type === "image" ? node.url : definitions.get(node.identifier);
      if (!url?.startsWith("data:image/")) return;
      const bytes = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
      media.push(
        analyze(bytes).then((inspection) => {
          if (!inspection) return;
          node.data ??= {};
          node.data.hProperties = { ...node.data.hProperties, dataImageInspection: inspection };
        }),
      );
    });
    await Promise.all(media);
  };
}

/** 源根下的每一个本地图片文件（绝对路径，按名深度优先）。
 *
 *  **只此一处枚举**：构建输入摘要（localImageAssetInputs）与渲染沙箱的内容白名单
 *  （render-sandbox.mjs）都从这里取。于是「指纹算进去了、沙箱却没放行」这种两边各说各话
 *  不可能发生 —— 而它一旦发生，表现是每一轮渲染都被沙箱挡下。
 */
export function isLocalImageAssetFile(file) {
  return Object.hasOwn(mediaTypes, path.extname(file).slice(1).toLowerCase());
}

export function localImageAssetFiles(root, { capturedFiles } = {}) {
  if (capturedFiles)
    return capturedFiles
      .filter((file) => {
        const relative = path.relative(root, file);
        return (
          relative &&
          !path.isAbsolute(relative) &&
          relative.split(path.sep).every((part) => part && !part.startsWith(".")) &&
          isLocalImageAssetFile(file)
        );
      })
      .sort((a, b) => a.localeCompare(b));
  const found = [];
  const walk = (directory) => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.isFile() && isLocalImageAssetFile(entry.name)) found.push(target);
    }
  };
  walk(root);
  return found;
}

// Include image bytes in the build input so replacing an image invalidates cache.
export function localImageAssetInputs(root) {
  const parts = [];
  for (const target of localImageAssetFiles(root))
    parts.push(path.relative(root, target), fs.readFileSync(target));
  return parts;
}
