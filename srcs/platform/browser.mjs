/** Browser discovery shared by native layout and raster producers. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import puppeteer, { executablePath as puppeteerExecutablePath } from "puppeteer";
import { acquireBuildLock } from "./build-lock.mjs";
import { runCommand } from "./process.mjs";

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/run/host/opt/google/chrome/chrome",
];

/** Supply optional user-installed NSS/NSPR libraries when Chrome is launched. */
function useLocalBrowserLib() {
  const directory = path.join(os.homedir(), ".local/lib/docs-browser/usr/lib/x86_64-linux-gnu");
  const current = process.env.LD_LIBRARY_PATH;
  if (!fs.existsSync(path.join(directory, "libnss3.so"))) return;
  const parts = current ? current.split(path.delimiter) : [];
  if (parts.includes(directory)) return;
  process.env.LD_LIBRARY_PATH = [directory, ...parts].join(path.delimiter);
}

export function findChrome(environment = process.env) {
  // Apply loader settings only when locating the current process browser.
  if (environment === process.env) useLocalBrowserLib();
  const candidates = [
    environment.CHROME_PATH,
    ...CHROME_CANDIDATES,
    ...(environment.PATH ?? "")
      .split(path.delimiter)
      .filter(Boolean)
      .flatMap((directory) =>
        ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map((name) =>
          path.join(directory, name),
        ),
      ),
  ];
  try {
    candidates.push(puppeteerExecutablePath());
  } catch {
    /* Optional downloaded browser may be absent. */
  }
  const executable = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!executable)
    throw Object.assign(new Error("未找到 Chrome；可设置 CHROME_PATH"), { code: "CHROME_MISSING" });
  return executable;
}

let preparation;
/** Recover the browser even when npm omitted Puppeteer's optional install step. */
export async function ensureChrome() {
  if (!fs.existsSync(path.join(puppeteer.configuration.cacheDirectory, ".docs-browser-install.lock"))) {
    try {
      return findChrome();
    } catch (error) {
      if (error.code !== "CHROME_MISSING") throw error;
    }
  }
  preparation ??= prepareChrome().finally(() => {
    preparation = undefined;
  });
  return preparation;
}

async function prepareChrome() {
  const cache = puppeteer.configuration.cacheDirectory;
  await mkdir(cache, { recursive: true });
  let release;
  while (!release) {
    try {
      release = await acquireBuildLock(path.join(cache, ".docs-browser-install.lock"));
    } catch (error) {
      if (error.code !== "BUILD_LOCK_HELD") throw error;
      await delay(100);
    }
  }
  try {
    try {
      return findChrome();
    } catch (error) {
      if (error.code !== "CHROME_MISSING") throw error;
    }
    const relative = path.relative(cache, puppeteerExecutablePath());
    if (path.isAbsolute(relative) || relative.startsWith(".."))
      throw Error("配置的浏览器路径不存在；请修正 CHROME_PATH 或 PUPPETEER_EXECUTABLE_PATH");
    const version = relative.split(path.sep).slice(0, 2).join(path.sep),
      staging = await mkdtemp(path.join(cache, ".docs-browser-"));
    try {
      await runCommand(
        process.execPath,
        [fileURLToPath(import.meta.resolve("puppeteer/install.mjs"))],
        {
          PUPPETEER_CHROME_HEADLESS_SHELL_SKIP_DOWNLOAD: "true",
          ...process.env,
          PUPPETEER_CACHE_DIR: staging,
        },
        { forwardSignals: true },
      );
      if (!fs.existsSync(path.join(staging, relative)))
        throw Error("浏览器下载未完成；请检查 Puppeteer 的下载配置与网络连接");
      const destination = path.join(cache, version);
      await mkdir(path.dirname(destination), { recursive: true });
      // Publish an entire extracted browser at once. Interrupted downloads
      // leave no visible partial executable for another compiler worker.
      if (fs.existsSync(destination)) await rename(destination, path.join(staging, "incomplete"));
      await rename(path.join(staging, version), destination);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return findChrome();
  } finally {
    await release();
  }
}
