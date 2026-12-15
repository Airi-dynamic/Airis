import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import profile from "../../config/public/blog-profile.json" with { type: "json" };

const targets = ["pages", "delivery", "all"];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function configPath(value, base, field) {
  if (typeof value !== "string" || !value.trim()) throw Error(`${field} 应为目录或文件路径`);
  return path.resolve(base, value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value);
}

function publicUrl(value, field) {
  if (typeof value !== "string" || !URL.canParse(value)) throw Error(`${field} 应为 HTTP 或 HTTPS 地址`);
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw Error(`${field} 应为不含凭据的 HTTP 或 HTTPS 地址`);
  return url.href;
}

async function readConfig(file, required = false) {
  const text = await readFile(file, "utf8").catch((error) => {
    if (error.code !== "ENOENT" || required) throw error;
    return null;
  });
  if (text === null) return null;
  try {
    const config = JSON.parse(text);
    if (!isObject(config)) throw Error("配置应为 JSON 对象");
    if (typeof config.pages === "string") config.pages = { repository: config.pages };
    for (const field of ["pages", "delivery", "site"])
      if (config[field] != null && !isObject(config[field])) throw Error(`${field} 应为 JSON 对象`);
    if (config.site?.social != null && !isObject(config.site.social))
      throw Error("site.social 应为 JSON 对象");
    const base = path.dirname(file);
    if (config.contentDir !== undefined)
      config.contentDir = configPath(config.contentDir, base, "contentDir");
    if (config.delivery?.directory !== undefined)
      config.delivery.directory = configPath(config.delivery.directory, base, "delivery.directory");
    if (config.site?.avatar != null) config.site.avatar = configPath(config.site.avatar, base, "site.avatar");
    return config;
  } catch (cause) {
    throw Error(`${file} · ${cause.message}`, { cause });
  }
}

function mergePages(base, override) {
  if (override === undefined) return base;
  if (override === null) return null;
  const sameRepository = override.repository === undefined || override.repository === base?.repository;
  return { ...(sameRepository ? base : { branch: base?.branch }), ...override };
}

function mergeDelivery(base, override) {
  if (override === undefined) return base;
  if (!base || !override || (override.backend && override.backend !== base.backend)) return override;
  const merged = { ...base, ...override };
  if (
    override.url === undefined &&
    ["project", "bucket", "directory"].some(
      (key) => override[key] !== undefined && override[key] !== base[key],
    )
  )
    delete merged.url;
  return merged;
}

function mergeConfig(base, override) {
  return {
    ...base,
    ...override,
    site: { ...base.site, ...override.site },
    pages: mergePages(base.pages, override.pages),
    delivery: mergeDelivery(base.delivery, override.delivery),
  };
}

function pagesUrl(pages) {
  if (pages?.url) return publicUrl(pages.url, "pages.url");
  const match = /^([\w-]+)\/([\w.-]+)$/u.exec(pages?.repository ?? "");
  if (!match) return null;
  const [, owner, repository] = match;
  return `https://${owner.toLowerCase()}.github.io/${
    repository.toLowerCase() === `${owner.toLowerCase()}.github.io`
      ? ""
      : encodeURIComponent(repository) + "/"
  }`;
}

export async function loadBlogConfig(workspace, { pagesRepository } = {}) {
  const folder = path.join(workspace, "config");
  const fromFile = (name) => readConfig(path.join(folder, name));
  const caller = process.env.AIRI_DOCS_CALLER_ROOT || process.cwd();
  const selected = process.env.BLOG_CONFIG;
  const base = selected
    ? await readConfig(configPath(selected, caller, "BLOG_CONFIG"), true)
    : ((await fromFile("blog.json")) ?? (await fromFile("blog-publication.json")) ?? {});
  const local = selected
    ? {}
    : ((await fromFile("blog.local.json")) ?? (await fromFile("blog-publication.local.json")) ?? {});
  const config = mergeConfig(base, local);
  const contentDir = process.env.BLOG_CONTENT_DIR
    ? configPath(process.env.BLOG_CONTENT_DIR, caller, "BLOG_CONTENT_DIR")
    : config.contentDir;
  if (!contentDir) throw Error("请在博客配置中设置 contentDir，或指定 BLOG_CONTENT_DIR");
  const pages = mergePages(
    config.pages,
    pagesRepository === undefined ? undefined : { repository: pagesRepository },
  );
  const { delivery, site } = config;
  if (site.showCredit !== undefined && typeof site.showCredit !== "boolean")
    throw Error("site.showCredit 必须是布尔值");
  const title = site.title ?? "博客";
  const name = site.name ?? null;
  if (
    typeof title !== "string" ||
    !title.trim() ||
    /[\p{Cc}/\\]/u.test(title) ||
    (name !== null && (typeof name !== "string" || /[\p{Cc}]/u.test(name)))
  )
    throw Error("site.title 和 site.name 应为单行文字，标题不能含路径分隔符");
  const social = Object.fromEntries(
    ["github", "x", ...Object.keys(profile.socialIcons)].flatMap((key) => {
      const url = site.social?.[key];
      return url ? [[key, publicUrl(url, `site.social.${key}`)]] : [];
    }),
  );
  const defaultTarget = config.defaultTarget ?? (delivery ? "delivery" : "pages");
  if (!targets.includes(defaultTarget)) throw Error("defaultTarget 应为 pages、delivery 或 all");
  return {
    contentDir,
    defaultTarget,
    pages,
    delivery,
    site: {
      title: title.trim(),
      name: name?.trim() ?? null,
      avatar: site.avatar ?? null,
      social,
      showCredit: site.showCredit ?? true,
    },
    urls: {
      pages: pagesUrl(pages),
      delivery: delivery?.url
        ? publicUrl(delivery.url, "delivery.url")
        : delivery?.backend === "cloudflare-pages" && /^[a-z\d-]+$/u.test(delivery.project ?? "")
          ? `https://${delivery.project}.pages.dev/`
          : null,
    },
  };
}
