import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { acquireBuildLock } from "../platform/build-lock.mjs";

const run = promisify(execFile);
const immutable = ["_assets", "content-shards", "toc-ranges", "blog-assets/covers"];
const optional = (error) => {
  if (error.code !== "ENOENT") throw error;
};

export function deliveryDestination(config) {
  if (config?.backend === "local") {
    if (typeof config.directory !== "string" || !/^(?:\/|~\/).+/u.test(config.directory))
      throw Error("本机直连需要配置绝对目录，例如 ~/.local/state/airi-blog-direct");
    const directory = path.resolve(
      config.directory.startsWith("~/") ? path.join(homedir(), config.directory.slice(2)) : config.directory,
    );
    return { backend: "local", directory, replacePagesMirror: config.replacePagesMirror === true };
  }
  if (config?.backend === "oss") {
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(config.bucket ?? ""))
      throw Error("OSS 直连需要配置专用 Bucket 名");
    const profile = config.profile ?? "blog";
    if (typeof profile !== "string" || !profile.trim() || /[\p{Cc}]/u.test(profile))
      throw Error("OSS profile 应为 ossutil 中已有的配置名");
    return { backend: "oss", bucket: config.bucket, profile };
  }
  if (config?.backend === "cloudflare-pages") {
    if (typeof config.project !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(config.project))
      throw Error("Cloudflare Pages 需要配置项目名");
    const branch = config.branch ?? "main";
    if (typeof branch !== "string" || !/^[a-z0-9][a-z0-9_/-]*$/iu.test(branch))
      throw Error("Cloudflare Pages 需要配置生产分支名");
    return { backend: "cloudflare-pages", project: config.project, branch };
  }
  throw Error("发布后端应为 local、oss 或 cloudflare-pages");
}

async function publishLocal(site, { directory, replacePagesMirror }) {
  const releases = path.join(directory, "releases");
  await mkdir(releases, { recursive: true, mode: 0o700 });
  const releaseRoot = await realpath(releases);
  const unlock = await acquireBuildLock(path.join(releaseRoot, ".blog-delivery.lock"));
  try {
    await switchLocalSite(site, releaseRoot, path.join(directory, "current"), replacePagesMirror);
  } finally {
    await unlock();
  }
}

// Only this publisher owns the new namespace. Leave older deployments and
// externally managed archives alone. The previous release is for rollback
// outside the web root, never a source of extra public files.
const managedRelease = /^blog-live-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const interruptedStage = /^\.blog-incoming-[a-zA-Z0-9]{6}$/u;

async function switchLocalSite(site, releaseRoot, current, replacePagesMirror) {
  const previous = await realpath(current).catch(optional);
  if (previous && (!(await lstat(current)).isSymbolicLink() || path.dirname(previous) !== releaseRoot))
    throw Error("本机直连的 current 必须指向 releases 下的一版博客产物");
  const stage = await mkdtemp(path.join(releaseRoot, ".blog-incoming-"));
  const release = path.join(releaseRoot, "blog-live-" + randomUUID());
  const next = path.join(stage, "current");
  try {
    const payload = path.join(stage, "site");
    await cp(site, payload, { recursive: true, mode: constants.COPYFILE_FICLONE });
    if (replacePagesMirror && (!previous || !path.basename(previous).startsWith("blog-"))) {
      // Stop the old writer before changing the origin pointer. A subsequent
      // Pages-only publication must never overwrite the local release.
      await run("systemctl", ["--user", "disable", "--now", "airi-blog-direct-sync.timer"]);
      await run("systemctl", ["--user", "stop", "airi-blog-direct-sync.service"]);
    }
    await rename(payload, release);
    await symlink(release, next);
    await rename(next, current);
    console.log(`本机直连已切换到 ${release}`);
    try {
      for (const entry of await readdir(releaseRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !(managedRelease.test(entry.name) || interruptedStage.test(entry.name)))
          continue;
        const old = path.join(releaseRoot, entry.name);
        if (old !== release && old !== previous && old !== stage)
          await rm(old, { recursive: true, force: true });
      }
    } catch (error) {
      console.warn(`本机直连已生效，旧版清理将在下次发布重试：${error.message}`);
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function ossCopy(profile, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn("ossutil", ["--profile", profile, "cp", ...args], { stdio: "inherit" });
    child.once("error", (cause) => reject(Error("无法启动 ossutil，请核对安装与凭据配置", { cause })));
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(Error(`OSS 上传失败（${signal ?? code}）`));
    });
  });
}

async function publishOss(site, { bucket, profile }) {
  const destination = `oss://${bucket}/`;
  const entries = await readdir(site, { withFileTypes: true });
  // A reader can hold the previous HTML while loading its hash-named objects.
  // Upload asset trees first and retain keys referenced by earlier releases.
  for (const entry of entries)
    if (entry.isDirectory()) {
      const mode = immutable.includes(entry.name) ? "--ignore-existing" : "-f";
      await ossCopy(profile, "-r", mode, path.join(site, entry.name), destination + entry.name + "/");
    }
  for (const entry of entries)
    if (entry.isFile() && !entry.name.startsWith(".") && entry.name !== "index.html")
      await ossCopy(profile, "-f", path.join(site, entry.name), destination + entry.name);
  await ossCopy(profile, "-f", path.join(site, "index.html"), destination + "index.html");
  console.log(`OSS 直连已更新 ${destination}`);
}

function publishCloudflarePages(site, { project, branch }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "npx",
      ["--yes", "wrangler@4.172.1", "pages", "deploy", site, "--project-name", project, "--branch", branch],
      { cwd: path.dirname(site), stdio: "inherit" },
    );
    child.once("error", (cause) => reject(Error("无法启动 Wrangler，请检查 Node.js 和 npx", { cause })));
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(Error(`Cloudflare Pages 上传失败（${signal ?? code}）`));
    });
  });
}

export function publishDelivery(site, destination) {
  if (destination.backend === "local") return publishLocal(site, destination);
  if (destination.backend === "oss") return publishOss(site, destination);
  return publishCloudflarePages(site, destination);
}
