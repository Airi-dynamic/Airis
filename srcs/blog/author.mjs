import { createHash, randomUUID } from "node:crypto";
import { copyFile, link, lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { acquireBuildLock } from "../platform/build-lock.mjs";
import {
  blogFrontmatter,
  blogNow,
  blogPostName,
  postIdFromName,
  publishedPosts,
  readBlogPost,
} from "./compose.mjs";
import { blogOptionalFields, normalizeBlogDate } from "./post.mjs";
import { draftInput, readyInput, withdrawInput } from "./author-input.mjs";
import { blogContentRoot } from "./content-root.mjs";
import { loadBlogConfig } from "./config.mjs";

const [command, value = "", option = ""] = process.argv.slice(2);
const workspace = fileURLToPath(new URL("../../", import.meta.url));
const { contentDir } = await loadBlogConfig(workspace);
const root = await blogContentRoot(workspace, contentDir, { create: command === "new" });
const drafts = path.join(root, "drafts");
const posts = path.join(root, "posts");
const archive = path.join(root, "archive");

const exists = (file) =>
  lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

function checkName(name) {
  if (!blogPostName.test(name)) throw Error("POST 应为文字、数字和连字符组成的短名");
}

async function startDraft(title, requestedId) {
  const defaults = Object.fromEntries(blogOptionalFields.map((name) => [name, null]));
  const answers = !title && !requestedId && process.stdin.isTTY ? await draftInput() : null;
  title = answers?.title ?? title;
  requestedId = answers?.name ?? requestedId;
  const date = answers?.date ?? blogNow();
  const cover = answers?.cover;
  title = title.trim();
  if (/[\r\n]/u.test(title)) throw Error("TITLE 应为一行文字");
  const words = title.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [];
  const shortTitle = Array.from(words.join("-")).slice(0, 36).join("").replace(/-$/u, "");
  const name = (requestedId || shortTitle || `post-${randomUUID().slice(0, 8)}`).normalize("NFC");
  checkName(name);
  if (
    (await exists(path.join(drafts, name + ".md"))) ||
    (await publishedPosts(root)).some((post) => post.id === postIdFromName(name))
  )
    throw Error(`文章短名 ${name} 已使用，请用 POST 指定另一个短名`);
  await mkdir(drafts, { recursive: true });
  const folder = path.join(drafts, name);
  try {
    await mkdir(folder);
  } catch (cause) {
    if (cause.code === "EEXIST") throw Error(`${folder} 已有草稿`, { cause });
    throw cause;
  }
  const file = path.join(folder, "index.md");
  const optional = answers ? { ...defaults, ...answers.fields } : defaults;
  if (optional.summary === undefined) delete optional.summary;
  if (cover) optional.cover = "./" + cover.name;
  const fields = stringify({ date, ...optional }, { nullStr: "" });
  try {
    if (cover) await copyFile(cover.source, path.join(folder, cover.name));
    await writeFile(file, `---\n${fields}---\n\n# ${title || "未命名草稿"}\n\n`, { flag: "wx" });
  } catch (error) {
    if (cover) await unlink(path.join(folder, cover.name)).catch(() => {});
    await rmdir(folder).catch(() => {});
    throw error;
  }
  console.log(`草稿 ${file}\n写完运行 make blog-ready，选择 ${name}。`);
}

async function replacePublicationDate(source, date) {
  const { fields, body } = blogFrontmatter(await readFile(source, "utf8"));
  fields.date = date;
  const temp = path.join(path.dirname(source), "." + randomUUID() + ".md");
  await writeFile(temp, `---\n${stringify(fields, { nullStr: "" })}---\n\n${body}`, {
    flag: "wx",
    mode: 0o600,
  });
  try {
    await rename(temp, source);
  } finally {
    await unlink(temp).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function markReady(name, requestedDate) {
  if (!name && process.stdin.isTTY)
    ({ name, date: requestedDate } = await readyInput(drafts, name, requestedDate));
  checkName(name);
  const override = requestedDate && normalizeBlogDate(requestedDate);
  if (requestedDate && !override) throw Error("DATE 应为北京时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss");
  const id = postIdFromName(name);
  const folder = path.join(drafts, name);
  const directory = await exists(folder);
  const source = directory?.isDirectory() ? path.join(folder, "index.md") : folder + ".md";
  const draft = await exists(source);
  if (!draft?.isFile()) throw Error(`找不到草稿 ${source}`);
  const existing = (await publishedPosts(root)).find((post) => post.id === id);
  if (directory?.isDirectory()) {
    if (existing || (await exists(path.join(posts, name)))) throw Error(`文章短名 ${name} 已在正式稿中使用`);
    await readBlogPost(source, { id, folder, overrideDate: override });
    if (override) await replacePublicationDate(source, override);
    const destination = path.join(posts, name);
    await mkdir(posts, { recursive: true });
    await rename(folder, destination);
    console.log(`正式稿 ${path.join(destination, "index.md")}`);
    return;
  }
  const { date } = await readBlogPost(source, { id, date: blogNow(), overrideDate: override });
  const destination = path.join(posts, `${date.replaceAll(":", "")}-${name}.md`);
  if (existing) {
    const previous = await lstat(existing.file);
    if (previous.dev !== draft.dev || previous.ino !== draft.ino)
      throw Error(`文章短名 ${name} 已在 ${existing.file} 使用`);
  } else {
    await mkdir(posts, { recursive: true });
    if (override) await replacePublicationDate(source, override);
    await link(source, destination);
  }
  await unlink(source);
  console.log(`正式稿 ${existing?.file ?? destination}`);
}

function flatDraftSource(post, source) {
  if (path.dirname(post.file) === root) {
    // A standalone blog block predates dated Markdown files. Lower its
    // metadata to the editable format while retaining the body and asset URLs.
    const match = /^:::[\t ]+blog[\t ]*\r?\n([\s\S]+?)\r?\n[\t ]*\r?\n([\s\S]+)\r?\n:::[\t ]*$/u.exec(
      source.trim(),
    );
    if (!match) throw Error(`无法转换正式稿 ${post.file}`);
    const fields = parse(match[1]);
    const { title } = fields;
    delete fields.id;
    delete fields.title;
    delete fields["asset-prefix"];
    const heading = title.replace(/\s+/gu, " ").replace(/[\\`*_[\]<>~&#]/gu, "\\$&");
    if (!Object.hasOwn(fields, "summary")) fields.summary = null;
    return `---\n${stringify(fields, { nullStr: "" })}---\n\n# ${heading}\n\n${match[2]}\n`;
  }
  const { fields } = blogFrontmatter(source);
  if (fields.date) return source;
  const date = stringify({ date: post.date });
  const frontmatter = /^---[\t ]*\r?\n/u.exec(source);
  return frontmatter
    ? frontmatter[0] + date + source.slice(frontmatter[0].length)
    : `---\n${date}---\n\n${source}`;
}

async function withdrawPost(name) {
  const published = await publishedPosts(root);
  if (!name && process.stdin.isTTY) name = await withdrawInput(published);
  checkName(name);
  const matches = published.filter((post) => post.name === name || post.id === postIdFromName(name));
  if (matches.length > 1) throw Error(`文章短名 ${name} 对应多篇正式稿`);
  const post = matches[0];
  const folder = path.join(drafts, post?.name ?? name);
  const flat = folder + ".md";
  const folderInfo = await exists(folder);
  const flatInfo = await exists(flat);
  if (!post) {
    if (folderInfo?.isDirectory() || flatInfo?.isFile()) {
      console.log(`已是草稿 ${folderInfo?.isDirectory() ? path.join(folder, "index.md") : flat}`);
      return;
    }
    throw Error(`找不到正式稿 ${name}`);
  }
  if (folderInfo || flatInfo) throw Error(`已有同名草稿 ${post.name}`);
  await mkdir(drafts, { recursive: true });
  if (post.folder) {
    await rename(post.folder, folder);
    console.log(`草稿 ${path.join(folder, "index.md")}`);
    return;
  }
  const text = await readFile(post.file, "utf8");
  const updated = flatDraftSource(post, text);
  if (updated === text) await link(post.file, flat);
  else await writeFile(flat, updated, { flag: "wx", mode: 0o600 });
  try {
    await unlink(post.file);
  } catch (error) {
    await unlink(flat);
    throw error;
  }
  console.log(`草稿 ${flat}`);
}

async function removePost(name) {
  checkName(name);
  const folder = path.join(drafts, name);
  const flatDraft = folder + ".md";
  const readyFolder = path.join(posts, name);
  let source = (await exists(folder))?.isDirectory()
    ? folder
    : (await exists(flatDraft))?.isFile()
      ? flatDraft
      : (await exists(readyFolder))?.isDirectory()
        ? readyFolder
        : null;
  if (!source) source = (await publishedPosts(root)).find((post) => post.id === postIdFromName(name))?.file;
  if (!source) throw Error(`找不到文章 ${name}`);
  const destination = path.join(archive, path.basename(source));
  if (await exists(destination)) throw Error(`${destination} 已有存档`);
  await mkdir(archive, { recursive: true });
  await rename(source, destination);
  console.log(`已移至 ${destination}`);
}

const contentKey = createHash("sha256").update(root).digest("hex");
const release = await acquireBuildLock(
  path.join(homedir(), ".cache/airi-docs/blog-author", `${contentKey}.lock`),
);
try {
  if (command === "new") await startDraft(value, option);
  else if (command === "ready") await markReady(value, option);
  else if (command === "withdraw") await withdrawPost(value);
  else if (command === "remove") await removePost(value);
  else throw Error("请使用 make blog-new、make blog-ready、make blog-withdraw 或 make blog ACTION=archive");
} finally {
  await release();
}
