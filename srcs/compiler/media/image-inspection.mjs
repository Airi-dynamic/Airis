import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { acquireBuildLock } from "../../platform/build-lock.mjs";
import { atomicWrite } from "../storage/store.mjs";
import { frameworkPath, projectRootPath } from "../../scripts/project-location.mjs";
import { digest } from "../storage/content-identity.mjs";

const program = path.join(frameworkPath(projectRootPath), "compiler/media/inspect-image.py");
const cacheRoot = path.join(
  process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"),
  "airi-docs",
  "image-inspection",
);
const pending = new Map();
let recipe;
let unavailable = false;

async function cached(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function infer(png) {
  const installed = path.join(cacheRoot, "runtime", "bin", "python");
  const python =
    process.env.AIRI_IMAGE_PYTHON ||
    (await access(installed).then(
      () => installed,
      () => null,
    ));
  return new Promise((resolve, reject) => {
    const child = spawn(python || "uv", python ? [program] : ["run", "--script", program], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.once("error", reject);
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.once("close", (code) => {
      if (code !== 0) {
        reject(Error(`Image analysis exited (${code})`));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(png);
  });
}

async function prepare(bytes, hash) {
  const signature = await (recipe ??= readFile(program).then(digest));
  const output = path.join(cacheRoot, signature, hash + ".json");
  const hit = await cached(output);
  if (hit !== undefined) return hit;
  const image = sharp(bytes);
  const { format, pages, width, height } = await image.metadata();
  if (!["png", "jpeg", "webp", "avif", "gif", "tiff", "heif", "svg"].includes(format)) return;
  if (pages > 1 || width < 48 || height < 48 || (format === "png" && bytes.includes("acTL"))) return;
  const png = await image
    .autoOrient()
    .resize({ width: 1120, height: 1120, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .png()
    .toBuffer();

  // Recheck the content cache under the lease. Several render workers can
  // encounter the same image, but only one high-memory model process runs.
  let release;
  while (!release) {
    try {
      release = await acquireBuildLock(path.join(cacheRoot, "inference.lock"));
    } catch (error) {
      if (error.code !== "BUILD_LOCK_HELD") throw error;
      await delay(250);
      const reused = await cached(output);
      if (reused !== undefined) return reused;
    }
  }
  try {
    const reused = await cached(output);
    if (reused !== undefined) return reused;
    const result = await infer(png);
    const text = JSON.stringify({ ...result, imageSha256: hash });
    await atomicWrite(output, text);
    return text;
  } finally {
    await release();
  }
}

export function inspectImage(bytes, hash = digest(bytes)) {
  if (unavailable) return Promise.resolve();
  let task = pending.get(hash);
  if (!task) {
    task = prepare(bytes, hash)
      .catch((error) => {
        if (error.code === "ENOENT") unavailable = true;
        console.warn(`[image inspection] ${hash.slice(0, 10)}: ${error.message}`);
      })
      .finally(() => pending.delete(hash));
    pending.set(hash, task);
  }
  return task;
}

function inspectionRegions(regions) {
  return regions.map((region) => {
    const [x1, y1, x2, y2] = region.box;
    const { mask, maskBox, ...box } = region;
    if (!maskBox) return box;
    const [left, top, right, bottom] = maskBox;
    const covered =
      Math.max(0, Math.min(x2, right) - Math.max(x1, left)) *
      Math.max(0, Math.min(y2, bottom) - Math.max(y1, top));
    // A prompt can lead SAM to a surrounding object. Keep the detector's box
    // when its mask mostly falls outside the box.
    return mask && covered >= (right - left) * (bottom - top) * 0.62 ? region : box;
  });
}

export function inspectionAsset(text, { reviewed = false } = {}) {
  if (!text) return;
  const result = JSON.parse(text);
  if (!reviewed) result.regions = inspectionRegions(result.regions);
  if (!result.regions.length) return;
  const bytes = Buffer.from(reviewed ? text : JSON.stringify(result));
  return { name: digest(bytes) + ".inspection.json", bytes };
}
