import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { parse, parseFragment, serialize } from "parse5";
import { digest } from "../compiler/storage/content-identity.mjs";
import { unwrapPayload } from "../scripts/page/payload-script.mjs";
import { airisAuthor, airisRepository } from "../src/shared/reader/credit.mjs";
import { escapeHtml } from "../src/shared/escape-html.mjs";
import { decodeInlinePayload, expandArticleShell } from "../src/shared/wire/inline-payload.mjs";
import { placeShardContent } from "../src/shared/wire/shard-placement.mjs";

const attr = (node, name) => node.attrs?.find((item) => item.name === name)?.value;
const hasClass = (node, name) => attr(node, "class")?.split(/\s+/u).includes(name);
const children = (node) => node.childNodes ?? [];
const text = (node) => (node.nodeName === "#text" ? node.value : children(node).map(text).join(""));

function* elements(root) {
  for (const child of children(root)) {
    if (child.tagName) yield child;
    yield* elements(child);
  }
}

const inflate = (bytes) => gunzipSync(bytes, { maxOutputLength: 64 * 1024 ** 2 });

// Read the same logical bodies as the reader. Packed delivery URLs are a
// transport detail. The compiler store already owns each original body.
async function expandShards(root, readShard) {
  const inline = new Map();
  for (const node of elements(root)) {
    const owner = attr(node, "data-window-content");
    if (owner) inline.set(owner, node);
  }
  async function expand(parent) {
    const siblings = children(parent);
    for (const [index, node] of siblings.entries()) {
      if (attr(node, "data-shard") === undefined) {
        await expand(node);
        continue;
      }
      const next = siblings.slice(index + 1).find((sibling) => sibling.tagName);
      const script =
        inline.get(attr(node, "id")) ?? (attr(next ?? {}, "data-window-content") === "" ? next : undefined);
      const body = script
        ? decodeInlinePayload(JSON.parse(text(script)), inflate)
        : await readShard(attr(node, "data-shard-digest"));
      const fragment = parseFragment(node, placeShardContent(body, attr(node, "data-shard-placement")));
      await expandShards(fragment, readShard);
      node.tagName = node.nodeName = "div";
      node.attrs = [];
      node.childNodes = fragment.childNodes;
      for (const child of node.childNodes) child.parentNode = node;
    }
  }
  await expand(root);
}

const omittedTags = new Set([
  "button",
  "canvas",
  "embed",
  "form",
  "iframe",
  "input",
  "link",
  "meta",
  "object",
  "output",
  "script",
  "select",
  "style",
  "svg",
  "template",
  "textarea",
]);
const omittedClasses = [
  "section-number",
  "reader-media-tools",
  "reader-media-feedback",
  "reader-media-controls",
  "reader-media-mark",
];
const articleAttributes = new Set([
  "alt",
  "cite",
  "colspan",
  "datetime",
  "height",
  "href",
  "id",
  "label",
  "lang",
  "open",
  "poster",
  "reversed",
  "rowspan",
  "scope",
  "src",
  "srclang",
  "start",
  "title",
  "type",
  "value",
  "width",
]);

function articleUrl(value, localIds, attribute) {
  if (value.startsWith("#")) {
    let id;
    try {
      id = decodeURIComponent(value.slice(1));
    } catch {
      id = value.slice(1);
    }
    return localIds.has(id) || !id ? value : "../blog.html" + value;
  }
  if (/^(?:https?:|mailto:|tel:)/iu.test(value)) return value;
  if (attribute !== "href" && /^data:image\/(?:avif|gif|jpeg|png|svg\+xml|webp);base64,/iu.test(value))
    return value;
  if (/^(?:[a-z][\w+.-]*:|[\\/]{2})/iu.test(value)) return null;
  if (value.startsWith("/")) return value;
  return "../" + value.replace(/^\.\//u, "");
}

function projectArticle(root, article, insideMedia) {
  if (!root.childNodes) return;
  root.childNodes = root.childNodes.filter((node) => {
    if (node.nodeName === "#text") return true;
    if (!node.tagName || omittedTags.has(node.tagName)) return false;
    if (omittedClasses.some((name) => hasClass(node, name))) return false;
    if (attr(node, "aria-hidden") === "true") return false;
    const media = attr(node, "data-media-src") ?? insideMedia;
    const original = hasClass(node, "reader-media")
      ? [...elements(node)].find((element) => attr(element, "aria-label") === "在新标签页打开原图")
      : null;
    const originalUrl = original && attr(original, "href");
    if (originalUrl) {
      const caption = children(node).find((child) => child.tagName === "figcaption");
      if (caption)
        caption.childNodes.push(
          ...parseFragment(` · <a href="${escapeHtml(originalUrl)}">原图</a>`).childNodes,
        );
    }
    if (attr(node, "data-diagram") !== undefined || hasClass(node, "inline-app")) {
      const parts = [...elements(node)];
      const caption = parts.find((element) =>
        ["dg-caption", "inline-app-title"].some((name) => hasClass(element, name)),
      );
      const relations = parts.find((element) => hasClass(element, "dg-relations"));
      const target = encodeURIComponent(attr(node, "id") ?? article.id);
      node.childNodes = [
        ...parseFragment(
          `<figcaption>${escapeHtml(caption ? text(caption).trim() : "交互内容")}</figcaption>`,
        ).childNodes,
        ...(relations ? [relations] : []),
        ...parseFragment(`<p><a href="blog.html#${target}">在交互版中查看</a></p>`).childNodes,
      ];
      node.tagName = node.nodeName = "figure";
    }
    if (/^h[2-6]$/u.test(node.tagName)) {
      const depth = Number(node.tagName[1]) - article.firstHeading + 2;
      node.tagName = node.nodeName = "h" + depth;
    }
    node.attrs = node.attrs.filter(({ name }) => articleAttributes.has(name));
    if (media && ["img", "video", "audio"].includes(node.tagName) && attr(node, "src") === undefined)
      node.attrs.push({ name: "src", value: media });
    if (node.tagName === "details" && attr(node, "open") === undefined)
      node.attrs.push({ name: "open", value: "" });
    if (node.tagName === "img") node.attrs.push({ name: "loading", value: "lazy" });
    if (["video", "audio"].includes(node.tagName))
      node.attrs.push({ name: "controls", value: "" }, { name: "preload", value: "metadata" });
    for (const attribute of node.attrs)
      if (["cite", "href", "poster", "src"].includes(attribute.name))
        attribute.value = articleUrl(attribute.value.trim(), article.ids, attribute.name);
    node.attrs = node.attrs.filter(({ value }) => value !== null);
    projectArticle(node, article, media);
    return true;
  });
}

const articleStyle = `
  :root { color-scheme: light dark; }
  body {
    margin: 0 auto; max-width: 44rem; padding: 1.5rem 1rem 4rem;
    font: 1rem/1.75 system-ui, sans-serif; overflow-wrap: anywhere;
  }
  nav, footer { font-size: .9rem; }
  nav { display: flex; flex-wrap: wrap; gap: .4rem 1rem; }
  header { margin: 1.5rem 0; }
  h1, h2, h3, h4, h5, h6 { line-height: 1.4; }
  :target { outline: 1px dashed currentColor; outline-offset: .2em; }
  img, video { display: block; max-width: 100%; height: auto; }
  figure { margin: 1.5rem 0; }
  figcaption, time { font-size: .9em; }
  pre, blockquote { padding: .7rem 1rem; background: color-mix(in srgb, CanvasText 6%, Canvas); }
  pre { overflow: auto; }
  table { display: block; max-width: 100%; overflow: auto; border-collapse: collapse; }
  td, th { padding: .35rem .6rem; border: 1px solid GrayText; }
  footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 1em; margin-top: 2rem; padding-top: 1rem; border-top: 1px solid GrayText; }
`;

export async function stageArticlePages({ site, title, postIds, reader, store, showCredit = true }) {
  if (!postIds.length) return;
  const credit = showCredit
    ? `<span><a href="${airisRepository}" rel="noreferrer">Airis</a> by <a href="${airisAuthor}" rel="noreferrer">Airi</a></span>`
    : "";
  const tree = parse(expandArticleShell(reader, inflate));
  const posts = new Map();
  for (const node of elements(tree)) {
    if (!hasClass(node, "docs-blog-post")) continue;
    const heading = [...elements(node)].find((child) => hasClass(child, "docs-blog-post-title"));
    if (heading) posts.set(attr(heading, "id"), { node, heading });
  }
  const directory = path.join(site, "read");
  const escapedTitle = escapeHtml(title);
  await mkdir(directory, { recursive: true });
  const shardBodies = new Map();
  function readShard(hash) {
    if (!/^[a-f0-9]{64}$/u.test(hash ?? "")) throw Error("文章永久页缺少正文分片标识");
    if (!shardBodies.has(hash))
      shardBodies.set(
        hash,
        store.get(hash).then((bytes) => {
          if (!bytes || digest(bytes) !== hash) throw Error(`无法读取文章永久页正文分片 · ${hash}`);
          return inflate(unwrapPayload(bytes)).toString("utf8");
        }),
      );
    return shardBodies.get(hash);
  }
  for (const id of postIds) {
    const post = posts.get(id);
    const body = post && children(post.node).find((child) => hasClass(child, "docs-blog-post-body"));
    if (!body) throw Error(`文章永久页缺少已编译正文 · ${id}`);
    const meta = [...elements(children(post.node)[0])];
    const cover = meta.find((child) => hasClass(child, "docs-blog-post-cover"));
    const date = meta.find((child) => child.tagName === "time");
    const postTitle = escapeHtml(text(post.heading).trim());
    const dateValue = attr(date ?? {}, "datetime");
    await expandShards(body, readShard);
    const article = { id, ids: new Set([id, id + "--disclosure"]), firstHeading: 6 };
    for (const node of elements(body)) {
      if (attr(node, "id")) article.ids.add(attr(node, "id"));
      if (/^h[2-6]$/u.test(node.tagName))
        article.firstHeading = Math.min(article.firstHeading, Number(node.tagName[1]));
    }
    projectArticle(body, article);
    if (cover) projectArticle(cover, article);
    await writeFile(
      path.join(directory, id + ".html"),
      `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${postTitle} · ${escapedTitle}</title>
<script>
  if (location.protocol === "https:" || location.protocol === "http:") {
    location.replace("../blog.html" + (location.hash || "#${encodeURIComponent(id)}"));
  }
</script>
<style>${articleStyle}</style>
<nav aria-label="博客导航"><a href="../">${escapedTitle}</a> <a href="../blog.html#${id}">打开交互版</a></nav>
<main id="${id}--disclosure"><article>
<header><h1 id="${id}">${postTitle}</h1>
${dateValue ? `<time datetime="${escapeHtml(dateValue)}">${escapeHtml(dateValue.slice(0, 10))}</time>` : ""}
</header>
${cover ? `<figure>${serialize(cover)}</figure>` : ""}
${serialize(body)}
</article></main>
<footer><a href="../blog.html">全部文章</a>${credit}</footer>
</html>
`,
    );
  }
}
