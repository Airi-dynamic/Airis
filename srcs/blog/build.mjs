import { spawn } from "node:child_process";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import sharp from "sharp";
import { build as bundle } from "esbuild";
import { mediaPayload } from "../plugins/markdown/media-fence.mjs";
import { acquireBuildLock } from "../platform/build-lock.mjs";
import { mapBoundedIO } from "../compiler/execution/resources/bounded-io.mjs";
import { digest } from "../compiler/storage/content-identity.mjs";
import { liveReaderStyleScript, rawReaderCssTag } from "../compiler/renderer/assets/shared-resources.mjs";
import { ContentStore } from "../compiler/storage/store.mjs";
import { acquireReader } from "../compiler/storage/cache/disk-lifecycle.mjs";
import { outputPath } from "../compiler/output/output-path.mjs";
import { outputReceiptPath } from "../compiler/output/output-receipt.mjs";
import { readReceipt } from "../compiler/output/transaction.mjs";
import { readVersionState, writeVersionStamp } from "../scripts/config-runtime.mjs";
import { composeBlog } from "./compose.mjs";
import { stageArticlePages } from "./article-pages.mjs";
import { partitionBlogFonts } from "./font-delivery.mjs";
import { loadBlogConfig } from "./config.mjs";
import { blogContentRoot } from "./content-root.mjs";
import { categoryIcons } from "./category-icons.mjs";
import { BlogPrivacyError, publicPostCheck } from "./privacy.mjs";
import { pagesDestination, publishBlog } from "./publish.mjs";
import { deliveryDestination, publishDelivery } from "./publish-delivery.mjs";
import { publicationTarget } from "./author-input.mjs";
import { inspectImage, inspectionAsset } from "../compiler/media/image-inspection.mjs";
import { escapeHtml } from "../src/shared/escape-html.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({
  options: {
    drafts: { type: "boolean" },
    publish: { type: "boolean" },
    target: { type: "string" },
    "use-default-target": { type: "boolean" },
    "check-public": { type: "boolean" },
    "pages-repo": { type: "string" },
  },
});
const config = await loadBlogConfig(root, { pagesRepository: values["pages-repo"] });
const blogSite = config.site;
const drafts = Boolean(values.drafts);
const checkOnly = Boolean(values["check-public"]);
const publishing = values.publish || values["pages-repo"] !== undefined;
const publicCheck = publishing || checkOnly ? await publicPostCheck(path.join(root, "docs")) : null;
if (publicCheck) {
  publicCheck.checkPublicText(
    "site",
    JSON.stringify({ ...blogSite, avatar: Boolean(blogSite.avatar), urls: config.urls }),
  );
}
if (drafts && publicCheck) throw Error("草稿预览和公开发布使用各自的构建入口");
const output = path.join(root, drafts ? ".cache/site/blog-preview" : ".cache/site/blog-public");
const workspace = path.join(root, drafts ? ".cache/site/blog-preview-work" : ".cache/site/blog-work");
const articleName = `00-${blogSite.title}.md`;
const readerPage = "blog.html";
const cliPage = "cli.html";
const framework = [
  "blog",
  "compiler",
  "languages",
  "ops",
  "platform",
  "plugins",
  "render",
  "scripts",
  "src",
  "package.json",
  "package-lock.json",
  "shiki-config.mjs",
  "tsconfig.json",
];
const frameworkConfig = [
  "public/reader.yaml",
  "public/appearance.yaml",
  "public/atlas.json",
  "public/orbits.json",
  "public/blog-profile.json",
  "publication-wheels.json",
  "python-runtime.json",
  "website-origin-wheels.json",
];
const project = {
  site: {
    base: "/",
    themeStorageKey: "airi-blog-theme",
    showCredit: blogSite.showCredit,
    portal: {
      brand: blogSite.title,
      output: cliPage,
      intro: { source: articleName, output: readerPage, title: blogSite.title },
    },
  },
  s3: { endpoint: "https://example.invalid", bucket: "blog" },
};

const exists = (file) =>
  lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
const copyTree = (source, destination) =>
  cp(source, destination, {
    recursive: true,
    filter: async (file) => {
      if (path.basename(file).startsWith(".")) return false;
      const info = await lstat(file);
      return info.isDirectory() || info.isFile();
    },
  });

async function finishWrites(writes) {
  for (const result of await Promise.allSettled(writes))
    if (result.status === "rejected") throw result.reason;
}

async function installBlogFonts(site) {
  const authoredFonts = path.join(site, "blog/fonts");
  const readerFonts = path.join(site, "src/styles/fonts");
  const manifest = path.join(readerFonts, "manifest.json");
  const [shared, extra] = await Promise.all([
    readFile(manifest, "utf8").then(JSON.parse),
    readFile(path.join(authoredFonts, "manifest.json"), "utf8").then(JSON.parse),
  ]);
  shared.assets.push(...extra.assets);
  await finishWrites([
    ...extra.assets.map(({ file }) => copyFile(path.join(authoredFonts, file), path.join(readerFonts, file))),
    writeFile(manifest, JSON.stringify(shared)),
  ]);
}

async function installCategoryIcons(site) {
  const folder = path.join(site, "blog/blog-assets/category");
  const rules = await Promise.all(
    categoryIcons.map(async (name) => {
      const svg = await readFile(path.join(folder, name + ".svg"));
      return `.docs-blog-category-icon--${name} { --blog-icon-mask: url("data:image/svg+xml;base64,${svg.toString("base64")}"); }`;
    }),
  );
  const sheet = path.join(site, "blog/reader.css");
  await writeFile(sheet, (await readFile(sheet, "utf8")) + "\n" + rules.join("\n") + "\n");
}

async function stageCover(bytes, name, covers) {
  if (!/\.(?:png|jpe?g|webp)$/iu.test(name)) return;
  const image = sharp(bytes);
  const { format, pages } = await image.metadata();
  if (!["png", "jpeg", "webp"].includes(format) || pages > 1) return;
  // libvips can expose only the first frame of an APNG.
  if (format === "png" && bytes.includes("acTL")) return;
  const optimized = await image
    .autoOrient()
    .resize({ width: 1920, height: 1440, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 84 })
    .toBuffer();
  const file = digest(optimized) + ".webp";
  await writeFile(path.join(covers, file), optimized);
  return "./blog-assets/covers/" + file;
}

async function stageCoverInspection(image, bytes, imageHash, covers) {
  // Pair offline results with the exact source image. Replacing a cover
  // naturally drops its old annotations until fresh results are available.
  const file = image + ".inspection.json";
  let text;
  if ((await exists(file))?.isFile()) {
    if ((await realpath(file)) !== file)
      throw new BlogPrivacyError("博客封面识别数据必须是实际文件，且路径不能经过符号链接");
    const review = await readFile(file, "utf8");
    try {
      const { version, imageSha256 } = JSON.parse(review);
      if (version === 1 && imageSha256 === imageHash) text = review;
    } catch {
      // Re-run inference if the companion file cannot describe this cover.
    }
  }
  const asset = inspectionAsset(text ?? (await inspectImage(bytes, imageHash)), {
    reviewed: text !== undefined,
  });
  if (!asset) return;
  if (publicCheck) publicCheck.checkPublicText(path.relative(root, file), asset.bytes.toString("utf8"));
  await writeFile(path.join(covers, asset.name), asset.bytes);
  return "./blog-assets/covers/" + asset.name;
}

async function stageImages(authored, input, images, covers) {
  const authorRoot = await realpath(authored);
  const coverUrls = {};
  await mkdir(covers);
  for (const { name, folder, relative, cover } of images) {
    if (name.split("/").some((part) => part.startsWith(".")))
      throw new BlogPrivacyError("博客图片不能来自隐藏路径");
    if (folder && (!folder.startsWith(authorRoot + path.sep) || (await realpath(folder)) !== folder))
      throw new BlogPrivacyError("博客文章目录必须位于博客内容目录内，且路径不能经过符号链接");
    const image = outputPath(folder ?? authorRoot, relative);
    if (!(await exists(image))?.isFile() || (await realpath(image)) !== image)
      throw new BlogPrivacyError("博客图片必须是实际文件，且路径不能经过符号链接");
    const bytes = await readFile(image);
    if (publicCheck && /\.svg$/iu.test(name))
      publicCheck.checkPublicText(path.relative(root, image), bytes.toString("utf8"));
    const destination = outputPath(input, name);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
    if (cover) {
      const url = await stageCover(bytes, name, covers);
      const hash = digest(bytes);
      const inspection =
        coverUrls[hash]?.inspection ?? (await stageCoverInspection(image, bytes, hash, covers));
      if (url || inspection) coverUrls[hash] = { url, inspection };
    }
  }
  return coverUrls;
}

async function blogPortalStyles(site) {
  const sheet = await readFile(path.join(site, "blog/portal.css"), "utf8");
  const font = path.join(root, "assets/blog/terminal-cells.woff2");
  if (!(await exists(font))) return sheet;
  const encoded = await readFile(font, "base64");
  return `@font-face {
  font-family: "Airi Terminal Cells";
  src: url("data:font/woff2;base64,${encoded}") format("woff2");
  font-display: block;
}

${sheet}`;
}

async function prepareProject(work, covers) {
  const input = path.join(work, "docs"),
    site = path.join(work, "srcs"),
    settings = path.join(work, "config");
  const assets = path.join(work, "assets");
  await finishWrites([input, site, settings, assets].map((dir) => mkdir(dir, { recursive: true })));
  // The Docs terminal and editor can contain site branding unrelated to the blog.
  await mkdir(path.join(settings, "public"));
  const version = readVersionState(root);
  writeVersionStamp(work, version);
  const authored = await blogContentRoot(root, config.contentDir);
  const { article, archive, images, postIds } = await composeBlog(authored, {
    drafts,
    check: publicCheck?.check,
  });
  await publicCheck?.compare();
  const bootstrap = JSON.parse(await readFile(path.join(root, "config/bootstrap.json"), "utf8"));
  bootstrap.site.srcRoot = "docs";
  const transparent = sharp({ create: { width: 1, height: 1, channels: 4, background: "transparent" } });
  const coverUrls = await stageImages(authored, input, images, covers);
  await finishWrites([
    ...framework.map((entry) => copyTree(path.join(root, "srcs", entry), path.join(site, entry))),
    copyTree(path.join(root, "licenses"), path.join(work, "licenses")),
    writeFile(path.join(input, articleName), article),
    ...frameworkConfig.map((entry) => copyTree(path.join(root, "config", entry), path.join(settings, entry))),
    symlink(path.join(root, "srcs/node_modules"), path.join(site, "node_modules"), "dir"),
    transparent.clone().png().toFile(path.join(assets, "logo.png")),
    transparent.webp().toFile(path.join(assets, "mascot.webp")),
    writeFile(path.join(settings, "public/terminal.json"), "{}\n"),
    writeFile(path.join(settings, "public/info-themes.json"), "{}\n"),
    writeFile(path.join(settings, "bootstrap.json"), JSON.stringify(bootstrap)),
    writeFile(path.join(settings, "version.yaml"), `major: ${version.major}\n`),
    writeFile(path.join(work, "README.md"), `# ${blogSite.title}\n`),
    writeFile(path.join(work, "project.yaml"), JSON.stringify(project)),
    writeFile(path.join(work, "symbols.lock.json"), '{"version":1,"projects":{},"collections":{}}\n'),
  ]);
  const styleEntry = path.join(site, "src/styles/reader.css");
  const styles = await readFile(styleEntry, "utf8");
  const portalSheet = path.join(site, "src/styles/terminal/portal.css");
  const [shellStyles, blogStyles] = await Promise.all([
    readFile(portalSheet, "utf8"),
    blogPortalStyles(site),
  ]);
  await finishWrites([
    writeFile(
      path.join(site, "blog/site-profile.mjs"),
      `export const siteProfile = ${JSON.stringify({ ...blogSite, avatar: Boolean(blogSite.avatar) })};\n`,
    ),
    writeFile(
      path.join(site, "src/components/ReaderSettings.tsx"),
      'export { ReaderSettings } from "../../blog/ReaderSettings";\n',
    ),
    writeFile(
      path.join(site, "src/shared/terminal/portal-commands.ts"),
      'export { siteCommands } from "../../../blog/satcom/command";\nexport { terminalLogin } from "../../../blog/satcom/login";\n',
    ),
    writeFile(portalSheet, shellStyles + "\n" + blogStyles),
    installBlogFonts(site),
    installCategoryIcons(site),
    writeFile(
      path.join(site, "scripts/markdown/reader-extension.mjs"),
      'export { normalizeAuthorTree, remarkExtensions, restrictIntroImages } from "../../blog/document-extension.mjs";\n' +
        'import { blogRehypeExtensions } from "../../blog/document-extension.mjs";\n' +
        "export const externalFencedMedia = true;\n" +
        `export const rehypeExtensions = blogRehypeExtensions(${JSON.stringify(coverUrls)});\n`,
    ),
    writeFile(
      path.join(site, "scripts/portal/portal-profile.mjs"),
      'export { portalProfile } from "../../blog/portal-profile.mjs";\n',
    ),
    writeFile(
      path.join(site, "src/shared/reader/boot-copy.ts"),
      'export { bootCopy } from "../../../blog/boot-copy";\n',
    ),
    writeFile(
      path.join(site, "src/shared/reader/reader-presentation.ts"),
      'export { presentation } from "../../../blog/presentation";\n',
    ),
    // Blog compiles a single Markdown introduction. Dynamic imports are
    // otherwise inlined into the classic reader bundle, even for unused modes.
    writeFile(
      path.join(site, "src/client/logical/composed-reader.ts"),
      "export const composedReader = null;\n",
    ),
    // Blog always opens a live map. Ship its factory with the reader so a
    // late request behind the article fonts cannot strand the map at startup.
    writeFile(
      path.join(site, "src/client/minimap/minimap-runtime-loader.ts"),
      'import { initLiveMinimap } from "./minimap-runtime";\n' +
        "export async function loadMinimapRuntime(signal: AbortSignal) {\n" +
        "  signal.throwIfAborted();\n  return initLiveMinimap;\n}\n",
    ),
    writeFile(
      path.join(site, "src/shared/reader/reader-brand.ts"),
      'export { ReaderBrand } from "../../../blog/Brand";\nexport { ReaderBackdrop } from "../../../blog/ReaderBackdrop";\n',
    ),
    writeFile(styleEntry, `${styles}\n@import "./../../blog/reader.css";\n`),
  ]);
  await partitionBlogFonts(site, workspace, archive, article);
  return postIds;
}

async function refreshInputs(staging) {
  const inputs = path.join(staging, "inputs");
  const current = await exists(workspace);
  if (current && !current.isDirectory()) throw Error("博客编译工作区必须是实际目录");
  const postIds = await prepareProject(inputs, path.join(staging, "covers"));
  await mkdir(workspace, { recursive: true });
  // Keep the compiler's own dist and cache under a stable project root. Only the
  // authored and framework inputs are exchanged when another generation begins.
  for (const name of [
    "docs",
    "srcs",
    "licenses",
    "config",
    "assets",
    "README.md",
    "project.yaml",
    "symbols.lock.json",
  ]) {
    const destination = path.join(workspace, name);
    await rm(destination, { recursive: true, force: true });
    await rename(path.join(inputs, name), destination);
  }
  return postIds;
}

function compile(work) {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(AIRI_(COMMAND|COMPILER|PUBLICATION)_|AIRI_DOC_)/u.test(name),
    ),
  );
  return new Promise((resolve, reject) => {
    // The blog inputs are isolated. Ordinary code snippets use the compiler's
    // permissive authoring policy while retaining their normal reader rendering.
    const child = spawn(
      process.execPath,
      ["srcs/compiler/build.mjs", "--all", "--symbols", "off", "--allow-missing-context", "--preview"],
      { cwd: work, env: environment, stdio: "inherit" },
    );
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(Error(`博客编译失败（${signal ?? code}）`));
    });
  });
}

const deliveryEntrypoints = new Set([
  cliPage,
  readerPage,
  `${readerPage}.current.json`,
  "full-text-index.json",
  "full-text-index.json.js",
  "version.json",
]);
const deliveryAsset =
  /^(?:_assets\/[a-f0-9]{64}\.(?:bin|css|js|txt|woff2)|(?:content-shards|toc-ranges)\/[a-f0-9]{64}\.bin)$/u;
const privateBookkeeping = new Set([
  ".publication.json",
  "intro.html.current.json",
  "index.html.current.json",
  `${cliPage}.current.json`,
  // Incremental receipts can retain the earlier standalone area pointers.
  "areas/00-置顶文章.html.current.json",
  "areas/01-关于我.html.current.json",
  "areas/02-网站框架介绍.html.current.json",
]);

async function stageBlogEntry(source, destination) {
  const links = [
    [config.urls.delivery, "主站"],
    [config.urls.pages, config.urls.delivery ? "GitHub Pages 回退" : "GitHub Pages"],
  ].filter(([url]) => url);
  if (!links.length) links.push(["./blog.html", "博客首页"]);
  const template = await readFile(source, "utf8");
  await writeFile(
    destination,
    template
      .replaceAll("{{BLOG_TITLE}}", () => escapeHtml(blogSite.title))
      .replaceAll("{{BLOG_LINKS}}", () =>
        links.map(([url, label]) => `<a href="${escapeHtml(url)}">${label}</a>`).join(" · "),
      ),
  );
}

// The live map needs original CSS, including declarations lost in CSSOM.
// Use the reader's existing shared style element when the map and page
// consume the same sheet. Leave the compiler's standalone reader intact.
async function landingReader(site, html, work) {
  const link = /<link rel="stylesheet" href="(_assets\/[a-f0-9]{64}\.css)">/u.exec(html);
  if (!link) return html;
  const css = await readFile(path.join(site, link[1]), "utf8");
  const marker = rawReaderCssTag(css + "\n");
  if (!html.includes(marker)) return html;
  const script = liveReaderStyleScript(css);
  const entry = "_assets/" + digest(script) + ".js";
  await writeFile(path.join(site, entry), script);
  // The terminal is in the first HTML response. Paint it while the full
  // sheet and client are in flight. Use the same terminal rules, in the
  // same order, and remove the temporary sheet before measuring the reader.
  const terminal = await bundle({
    stdin: {
      contents: '@import "./terminal/terminal.css"; @import "./app/app-tokens.css";',
      resolveDir: path.join(work, "srcs/src/styles"),
      loader: "css",
    },
    bundle: true,
    minify: true,
    write: false,
  });
  // The reader waits on this promise before doing any layout. The standalone
  // page still has its ordinary CSS link and cannot enter a redirect loop.
  // Fetch both scripts early, but defer installing the sheet until the
  // parser has received the client. Otherwise fonts and hidden article
  // covers can consume most of the bandwidth while the terminal is open.
  const shared = `<style>${terminal.outputFiles[0].text}</style><script defer fetchpriority="high" src="${entry}"></script><script>
    window.airiReaderStyleReady = new Promise((resolve) => {
      const sheet = document.currentScript.previousElementSibling;
      const temporary = sheet.previousElementSibling;
      const fallback = () => location.replace('${readerPage}'+location.search+location.hash);
      sheet.onerror = fallback;
      sheet.onload = () => {
        if (sheet.isConnected) return fallback();
        temporary.remove();
        resolve(true);
      };
    });
  </script><noscript>${link[0]}</noscript>`;
  return html.replace(marker, "").replace(link[0], shared);
}

async function stageDelivery(work, staging, postIds) {
  const compiled = path.join(work, "dist");
  const site = path.join(staging, "site");
  if (!(await exists(compiled))?.isDirectory()) throw Error("博客编译产物必须是实际目录");
  const receipt = await readReceipt(outputReceiptPath(compiled), { ownershipOnly: true });
  if (
    !receipt?.root.outputs[cliPage] ||
    !receipt.root.outputs[readerPage] ||
    Object.keys(receipt.collections ?? {}).length
  )
    throw Error("博客构建回执不对应独立博客");
  const files = Object.entries(receipt.root.outputs).filter(([name]) => !privateBookkeeping.has(name));
  for (const [name] of files)
    if (!deliveryEntrypoints.has(name) && !deliveryAsset.test(name) && !mediaPayload.test(name))
      throw new BlogPrivacyError("构建清单包含博客产物范围之外的文件");
  // Preview builds keep shared resources in the artifact store. Export only
  // the files named by this isolated build's receipt.
  const artifactRoot = await realpath(receipt.artifactRoot);
  if (!artifactRoot.startsWith((await realpath(work)) + path.sep))
    throw new BlogPrivacyError("博客资源必须来自独立博客编译工作区");
  const store = new ContentStore(artifactRoot);
  const releaseArtifacts = await acquireReader(artifactRoot, { purpose: "blog-delivery" });
  try {
    await mapBoundedIO(files, 16, async ([name, hash]) => {
      const bytes = await store.get(hash);
      if (!bytes || digest(bytes) !== hash) throw Error(`博客资源与构建回执不一致 · ${name}`);
      const target = outputPath(site, name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes);
    });
    await stageArticlePages({
      site,
      title: blogSite.title,
      showCredit: blogSite.showCredit,
      postIds,
      reader: await readFile(path.join(site, readerPage), "utf8"),
      store,
    });
  } finally {
    await releaseArtifacts();
  }
  // Serve the same CLI and reader at the root. Only the optional presentation
  // uses the satellite catalog and its map renderer.
  const [reader, startup, sheet] = await Promise.all([
    readFile(path.join(site, readerPage), "utf8"),
    bundle({
      entryPoints: [path.join(work, "srcs/blog/satcom/reader-startup.ts")],
      bundle: true,
      minify: true,
      format: "esm",
      target: "es2022",
      write: false,
    }),
    blogPortalStyles(path.join(work, "srcs")),
  ]);
  const script = startup.outputFiles[0].contents;
  const css = Buffer.from(sheet);
  const jsPath = "_assets/" + digest(script) + ".js",
    cssPath = "_assets/" + digest(css) + ".css";
  const startupBytes = gzipSync(script).byteLength + gzipSync(css).byteLength;
  const landing = (await landingReader(site, reader, work)).replace(
    "<html ",
    `<html data-blog-startup="./${jsPath}" data-blog-startup-style="./${cssPath}" data-blog-startup-bytes="${startupBytes}" `,
  );
  await finishWrites([
    writeFile(path.join(site, jsPath), script),
    writeFile(path.join(site, cssPath), css),
    writeFile(path.join(site, "index.html"), landing),
    writeFile(path.join(site, "start.html"), landing),
  ]);
  const media = path.join(site, "blog-assets");
  const authoredMedia = path.join(work, "srcs/blog/blog-assets");
  const siteMedia = path.join(root, "assets/blog");
  const wallpapers = (await exists(path.join(siteMedia, "wallpapers")))
    ? path.join(siteMedia, "wallpapers")
    : path.join(authoredMedia, "wallpapers");
  const defaultAvatar = path.join(siteMedia, "avatar.webp");
  await mkdir(media);
  await finishWrites([
    ...(blogSite.avatar
      ? [
          sharp(blogSite.avatar)
            .autoOrient()
            .resize({ width: 720, height: 720, fit: "inside", withoutEnlargement: true })
            .webp()
            .toFile(path.join(media, "avatar.webp")),
        ]
      : (await exists(defaultAvatar))
        ? [copyFile(defaultAvatar, path.join(media, "avatar.webp"))]
        : []),
    ...["direct.html", "404.html"].map((name) =>
      stageBlogEntry(path.join(authoredMedia, name), path.join(site, name)),
    ),
    ...((await exists(wallpapers)) ? [copyTree(wallpapers, path.join(media, "wallpapers"))] : []),
    rename(path.join(staging, "covers"), path.join(media, "covers")),
  ]);
  // Only versioned paths receive long browser caching. Entry pages and version
  // pointers retain the host's default revalidation policy.
  await finishWrites([
    writeFile(path.join(site, ".nojekyll"), ""),
    writeFile(
      path.join(site, "_headers"),
      ["/_assets/*", "/content-shards/*", "/toc-ranges/*", "/media-assets/*", "/blog-assets/covers/*"]
        .map((pattern) => pattern + "\n  Cache-Control: public, max-age=604800, immutable\n")
        .join("\n"),
    ),
  ]);
  return site;
}

async function deliver(site, staging) {
  const previous = path.join(staging, "previous");
  const hasPrevious = await exists(output);
  if (hasPrevious) await rename(output, previous);
  try {
    await rename(site, output);
  } catch (error) {
    if (hasPrevious) await rename(previous, output);
    throw error;
  }
}

async function publicationJobs() {
  if (!publicCheck) return [];
  const available = ["pages", "delivery"].filter((name) => config[name]);
  if (!available.length) throw Error("请在博客配置中设置 pages 或 delivery");
  const choices = [...available, "all"];
  let target = values.target ?? (values["pages-repo"] !== undefined ? "pages" : config.defaultTarget);
  if (!choices.includes(target))
    throw Error(`发布目标 ${target} 未配置。当前可用目标为 ${choices.join("、")}`);
  if (
    values.target === undefined &&
    values["pages-repo"] === undefined &&
    !values["use-default-target"] &&
    !checkOnly &&
    process.stdin.isTTY &&
    available.length > 1
  )
    target = await publicationTarget(target, choices);

  const selected = target === "all" ? available : [target];
  const jobs = await Promise.all(
    selected.map(async (name) => {
      if (name === "pages") {
        const destination = await pagesDestination(root, config.pages);
        return {
          name: "GitHub Pages",
          address: `${destination.repository}（分支 ${destination.branch}）`,
          publish: (site, staging) => publishBlog(site, path.join(staging, "checkout"), destination),
        };
      }
      const destination = deliveryDestination(config.delivery);
      const details = {
        "cloudflare-pages": [
          "Cloudflare Pages",
          `${config.urls.delivery}（项目 ${destination.project}，分支 ${destination.branch}）`,
        ],
        oss: ["OSS", `oss://${destination.bucket}/`],
        local: ["本机目录", destination.directory],
      }[destination.backend];
      return {
        name: details[0],
        address: details[1],
        publish: (site) => publishDelivery(site, destination),
      };
    }),
  );
  const mirrorDirectory = process.env.AIRI_DOCS_BLOG_LOCAL_MIRROR;
  if (mirrorDirectory && selected.includes("delivery") && config.delivery.backend === "cloudflare-pages") {
    const mirror = deliveryDestination({ backend: "local", directory: mirrorDirectory });
    jobs.push({
      name: "国内直连",
      address: mirror.directory,
      publish: (site) => publishDelivery(site, mirror),
    });
  }
  return jobs;
}

async function build() {
  const jobs = await publicationJobs();
  const release = await acquireBuildLock(`${output}.lock`);
  let staging;
  try {
    staging = await mkdtemp(path.join(path.dirname(output), ".blog-public-"));
    const postIds = await refreshInputs(staging);
    await compile(workspace);
    const site = await stageDelivery(workspace, staging, postIds);
    const results = checkOnly
      ? []
      : await Promise.allSettled(jobs.map(async (job) => job.publish(site, staging)));
    await deliver(site, staging);
    console.log(`博客静态产物 ${output}`);
    if (checkOnly) {
      for (const job of jobs) console.log(`${job.name} · ${job.address}`);
      console.log("博客公开发布检查通过。");
    }
    for (const [index, result] of results.entries())
      if (result.status === "rejected") {
        console.error(`${jobs[index].name}发布失败 · ${result.reason.message}`);
        process.exitCode = 1;
      }
  } finally {
    try {
      if (staging) await rm(staging, { recursive: true, force: true });
    } finally {
      await release();
    }
  }
}

try {
  await build();
} catch (error) {
  if (!(error instanceof BlogPrivacyError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
