import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { parseMarkdownSyntax } from "../compiler/document/syntax/markdown-parser.mjs";
import { localImageDependencies } from "../plugins/markdown/remark-local-images.mjs";
import {
  blogOptionalFields,
  blogPostId,
  groupBlogPosts,
  normalizeBlogDate,
  omitBlankBlogFields,
} from "./post.mjs";

export const blogPostName = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:-[\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*$/u;
const dateInShanghai = new Intl.DateTimeFormat("en", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZone: "Asia/Shanghai",
});

export function blogNow() {
  const parts = Object.fromEntries(dateInShanghai.formatToParts().map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

export function postIdFromName(name) {
  if (blogPostId.test(name)) return name;
  return "post-" + createHash("sha256").update(name.normalize("NFC")).digest("hex").slice(0, 16);
}

async function authorEntries(directory) {
  const info = await lstat(directory).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return [];
  if (!info.isDirectory()) throw Error(`${directory} 必须是实际目录`);
  return (await readdir(directory, { withFileTypes: true })).filter((entry) => !entry.name.startsWith("."));
}

export function blogFrontmatter(source) {
  const start = /^---[\t ]*\r?\n/u.exec(source);
  if (!start) return { fields: {}, body: source };
  const rest = source.slice(start[0].length);
  const end = /^---[\t ]*(?:\r?\n|$)/mu.exec(rest);
  if (!end) throw Error("YAML 元数据需要单独一行 --- 结束");
  const fields = parse(rest.slice(0, end.index)) ?? {};
  if (typeof fields !== "object" || Array.isArray(fields)) throw Error("博客元数据必须是 YAML 字段");
  for (const name of Object.keys(fields))
    if (name !== "date" && !blogOptionalFields.includes(name)) throw Error(`未知的字段 ${name}`);
  return { fields, body: rest.slice(end.index + end[0].length).replace(/^(?:[\t ]*\r?\n)+/u, "") };
}

function plainText(node) {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (node.type === "break") return " ";
  return (node.children ?? []).map(plainText).join("");
}

const pictureExtensions = [".webp", ".avif", ".png", ".jpg", ".jpeg", ".gif", ".svg"];

async function findCover(directory) {
  const items = await readdir(directory, { withFileTypes: true });
  for (const extension of pictureExtensions) {
    const hit = items.find((entry) => {
      if (!entry.isFile()) return false;
      const name = path.parse(entry.name);
      return name.name === "banner" && name.ext.toLowerCase() === extension;
    });
    if (hit) return "./" + encodeURIComponent(hit.name);
  }
}

async function lowerMarkdown(source, { id, date: fallbackDate, overrideDate, draft, folder }) {
  const { fields, body } = blogFrontmatter(source);
  const [heading, ...content] = parseMarkdownSyntax(body).children;
  const title = heading?.type === "heading" && heading.depth === 1 ? plainText(heading).trim() : "";
  if (!title) throw Error("先用一级标题写文章名，例如 # 我的第一篇笔记");
  if (!content.length && !draft) throw Error("文章标题之后需要有正文");
  const date = normalizeBlogDate(overrideDate || String(fields.date ?? fallbackDate ?? ""));
  if (!date) throw Error("date 应为北京时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss");
  delete fields.date;
  omitBlankBlogFields(fields);
  if (folder) {
    const cover = fields.cover ?? (await findCover(folder));
    if (cover) fields.cover = cover;
    fields["asset-prefix"] = `post-assets/${id}/`;
  }
  if (draft) fields.category = fields.category ? `草稿 · ${fields.category}` : "草稿";
  const text = body.slice(heading.position.end.offset).replace(/^(?:[\t ]*\r?\n)+/u, "") || "正文还在写。";
  const metadata = stringify({ id, date, title, ...fields }, { blockQuote: false, lineWidth: 0 });
  return `::: blog\n${metadata}\n${text}\n\n:::`;
}

export async function readBlogPost(file, options, check) {
  const facts = await lstat(file);
  if (!facts.isFile()) throw Error(`${file} 必须是普通 Markdown 文件`);
  const input = await readFile(file, "utf8");
  check?.(file, input);
  const authored = input.trim();
  try {
    const source = options ? await lowerMarkdown(authored, options) : authored;
    const { children } = groupBlogPosts(parseMarkdownSyntax(source), source);
    const error = children.find((node) => node.type === "blogPostError");
    if (error)
      throw Error(
        options ? error.data.message : `第 ${error.position.start.line} 行 · ${error.data.message}`,
      );
    if (children.length !== 1 || children[0].type !== "blogPost")
      throw Error("显式写法需要一个完整的顶层 ::: blog 块");
    const post = children[0];
    const { id, date, pinned } = post.data;
    const cover =
      post.children[0]?.type === "blogPostCover"
        ? localImageDependencies(post.children[0], file)[0]
        : undefined;
    const folder = options?.folder;
    const prefix = folder && `post-assets/${id}/`;
    const images = localImageDependencies(post, file).map((name) => {
      if (prefix && name.startsWith(prefix))
        return { name, folder, relative: name.slice(prefix.length), cover: name === cover };
      if (!folder && name.startsWith("assets/")) return { name, relative: name, cover: name === cover };
      throw Error("博客媒体须来自本篇文章目录或博客内容目录的 assets/");
    });
    const archive = [post.data.title, post.data.summary, post.data.category].join(" ");
    return { id, date, pinned, source, file, folder, images, archive };
  } catch (cause) {
    throw Error(`${file}: ${cause.message}`, { cause });
  }
}

export async function publishedPosts(directory, check) {
  const posts = [];
  for (const entry of await authorEntries(directory))
    if (entry.isFile() && entry.name.endsWith(".md")) {
      const post = await readBlogPost(path.join(directory, entry.name), undefined, check);
      posts.push({ ...post, name: post.id });
    }
  const root = path.join(directory, "posts");
  for (const entry of await authorEntries(root)) {
    if (entry.isDirectory()) {
      posts.push({ ...(await readFolder(root, entry.name, false, check)), name: entry.name });
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const file = path.join(root, entry.name);
    const name = path.basename(file, ".md");
    const [, day, hour, minute, second, shortName] =
      /^(\d{4}-\d{2}-\d{2})(?:T(\d{2})(\d{2})(\d{2}))?-(.+)$/u.exec(name) ?? [];
    const date = day && normalizeBlogDate(hour ? `${day}T${hour}:${minute}:${second}` : day);
    if (!date || !blogPostName.test(shortName))
      throw Error(`${file} 的文件名应为 YYYY-MM-DDTHHMMSS-短名.md 或 YYYY-MM-DD-短名.md`);
    posts.push({
      ...(await readBlogPost(file, { id: postIdFromName(shortName), date }, check)),
      name: shortName,
    });
  }
  return posts;
}

async function readFolder(root, name, draft, check) {
  if (!blogPostName.test(name)) throw Error(`${name} 应为文章短名`);
  const folder = path.join(root, name);
  return readBlogPost(path.join(folder, "index.md"), { id: postIdFromName(name), folder, draft }, check);
}

export async function composeBlog(directory, { drafts = false, check } = {}) {
  const posts = await publishedPosts(directory, check);
  if (drafts) {
    const root = path.join(directory, "drafts");
    for (const entry of await authorEntries(root)) {
      if (entry.isDirectory()) {
        posts.push(await readFolder(root, entry.name, true));
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const file = path.join(root, entry.name);
      const shortName = path.basename(file, ".md");
      if (!blogPostName.test(shortName)) throw Error(`${file} 的文件名应为 短名.md`);
      posts.push(
        await readBlogPost(file, {
          id: postIdFromName(shortName),
          date: blogNow().slice(0, 10),
          draft: true,
        }),
      );
    }
  }
  const ids = new Map();
  for (const { id, file } of posts) {
    if (ids.has(id)) throw Error(`${file} 和 ${ids.get(id)} 使用了同一个 blog id ${id}`);
    ids.set(id, file);
  }
  posts.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  const images = new Map();
  for (const { images: references } of posts) {
    for (const image of references) {
      if (image.cover || !images.has(image.name)) images.set(image.name, image);
    }
  }
  return {
    archive: posts.map(({ archive }) => archive).join(" "),
    article: posts.map(({ source }) => source).join("\n\n") + "\n",
    images: [...images.values()],
    postIds: posts.map(({ id }) => id),
  };
}
